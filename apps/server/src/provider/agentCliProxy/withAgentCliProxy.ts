import {
  type AntigravityAuthMethod,
  type AntigravitySettings,
  type CodexSettings,
  ProviderInstanceEnvironmentVariableName,
  type ResolvedProviderInstanceEnvironment,
  type ServerProvider,
} from "@t3tools/contracts";
import type { ProviderDriver, ProviderInstance } from "@t3tools/provider-core/server/driver";
import type { ManagedServerProvider } from "@t3tools/provider-core/server/snapshot";
import * as Clock from "effect/Clock";
import * as Digest from "effect/crypto/Digest";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import * as ServerConfig from "../../config.ts";
import { resolveAntigravityInstanceDirectories } from "../antigravityAuthSupport.ts";
import { ProviderDriverError } from "../Errors.ts";
import * as AgentCliProxy from "./AgentCliProxy.ts";
import { AGENT_CLI_PROXY_ENV_KEYS } from "./AgentCliProxyConfig.ts";
import { materializeLeaseFiles } from "./AgentCliProxyFiles.ts";
import type { BrokerLeaseResponse } from "./AgentCliProxySchema.ts";

export const AGENT_CLI_PROXY_INSTANCE_MARKER_ENV = "T3_AGENT_CLI_PROXY_INSTANCE_ID";

const MIN_RENEW_INTERVAL_MS = 30_000;
const MAX_RENEW_INTERVAL_MS = 10 * 60_000;
const RENEW_SKEW_MS = 2 * 60_000;
const decodeEnvVarName = Schema.decodeUnknownOption(ProviderInstanceEnvironmentVariableName);

function toEnvEntries(
  base: ResolvedProviderInstanceEnvironment,
  lease: BrokerLeaseResponse,
  filePaths: ReadonlyMap<string, string>,
  extraEntries: ReadonlyArray<readonly [string, string | undefined]> = [],
): ResolvedProviderInstanceEnvironment {
  const entries = [...base];
  const append = (rawName: string, value: string | undefined) => {
    const decoded = decodeEnvVarName(rawName);
    if (Option.isNone(decoded)) return;
    entries.push(
      value === undefined
        ? { name: decoded.value, value: "", unset: true, sensitive: true }
        : { name: decoded.value, value, sensitive: true },
    );
  };
  for (const blocked of AGENT_CLI_PROXY_ENV_KEYS) {
    append(blocked, undefined);
  }
  for (const unset of lease.unset_env ?? []) {
    append(unset, undefined);
  }
  for (const [key, rawValue] of Object.entries(lease.env ?? {})) {
    let value = rawValue;
    for (const [fileName, filePath] of filePaths) {
      value = value.replaceAll(`{{file:${fileName}}}`, filePath);
    }
    append(key, value);
  }
  for (const [key, value] of extraEntries) {
    append(key, value);
  }
  return entries;
}

function stampProxySnapshot(
  snapshot: ServerProvider,
  origin: string,
  lease?: BrokerLeaseResponse,
): ServerProvider {
  const label = lease?.account_email
    ? `Agent CLI Proxy (${lease.account_email})`
    : "Agent CLI Proxy";
  return {
    ...snapshot,
    auth: {
      ...snapshot.auth,
      type: AgentCliProxy.AGENT_CLI_PROXY_AUTH_TYPE,
      label,
      endpoint: origin,
      canLogout: false,
    },
    ...(snapshot.setup
      ? {
          setup: {
            ...snapshot.setup,
            canAuthenticate: false,
          },
        }
      : {}),
  };
}

function wrapManagedSnapshot(
  managed: ManagedServerProvider,
  origin: string,
  lease?: BrokerLeaseResponse,
): ManagedServerProvider {
  const stamp = (snapshot: ServerProvider) => stampProxySnapshot(snapshot, origin, lease);
  return {
    ...managed,
    getSnapshot: managed.getSnapshot.pipe(Effect.map(stamp)),
    refresh: managed.refresh.pipe(Effect.map(stamp)),
    streamChanges: managed.streamChanges.pipe(Stream.map(stamp)),
  };
}

function nextRenewalDelayMs(nowMs: number, lease: BrokerLeaseResponse): number {
  if (!lease.expires_at) return MAX_RENEW_INTERVAL_MS;
  const expiresAtMs = Date.parse(lease.expires_at);
  if (!Number.isFinite(expiresAtMs)) return MAX_RENEW_INTERVAL_MS;
  const delay = expiresAtMs - nowMs - RENEW_SKEW_MS;
  return Math.max(MIN_RENEW_INTERVAL_MS, Math.min(MAX_RENEW_INTERVAL_MS, delay));
}

function resolveAntigravityAuthMethod(
  lease: BrokerLeaseResponse,
  fallback: AntigravityAuthMethod,
): AntigravityAuthMethod {
  switch (lease.auth_method) {
    case "oauth-personal":
    case "oauth-business":
    case "gemini-api-key":
    case "agent-platform":
      return lease.auth_method;
    default:
      if (lease.env?.GEMINI_API_KEY) return "gemini-api-key";
      if (lease.env?.GOOGLE_API_KEY) return "agent-platform";
      return fallback;
  }
}

export function withAgentCliProxy<Config, R, UsageR>(
  driver: ProviderDriver<Config, R, UsageR>,
): ProviderDriver<Config, R, UsageR> {
  return {
    ...driver,
    create: Effect.fn(`AgentCliProxy.wrap(${driver.driverKind})`)(function* (input) {
      const proxyOption = yield* Effect.serviceOption(AgentCliProxy.AgentCliProxy);
      if (Option.isNone(proxyOption)) {
        return yield* driver.create(input);
      }
      const proxy = proxyOption.value;

      if (
        driver.driverKind === "codex" &&
        (input.config as Partial<CodexSettings>).setupMode === "managed"
      ) {
        return yield* driver.create(input);
      }

      const binding = yield* proxy.resolveBinding(input.instanceId, driver.driverKind).pipe(
        Effect.mapError(
          (error) =>
            new ProviderDriverError({
              driver: driver.driverKind,
              instanceId: input.instanceId,
              detail: error.message,
              cause: error,
            }),
        ),
      );
      if (binding === undefined) {
        return yield* driver.create(input);
      }

      const lease = yield* proxy.acquireLease(binding.brokerProvider).pipe(
        Effect.mapError(
          (error) =>
            new ProviderDriverError({
              driver: driver.driverKind,
              instanceId: input.instanceId,
              detail: error.message,
              cause: error,
            }),
        ),
      );

      const fsOption = yield* Effect.serviceOption(FileSystem.FileSystem);
      const pathOption = yield* Effect.serviceOption(Path.Path);
      const serverConfigOption = yield* Effect.serviceOption(ServerConfig.ServerConfig);
      const digestOption = yield* Effect.serviceOption(Digest.Digest);

      let nextConfig = input.config;
      let codexShadowHomePath: string | undefined;
      let antigravityAcpDir: string | undefined;
      let materializedFiles: ReadonlyMap<string, string> = new Map();

      if (
        Option.isSome(fsOption) &&
        Option.isSome(pathOption) &&
        Option.isSome(serverConfigOption)
      ) {
        const fs = fsOption.value;
        const path = pathOption.value;
        const { stateDir } = serverConfigOption.value;
        const ephemeralDir = path.join(stateDir, "agent-cli-proxy", input.instanceId);

        if (driver.driverKind === "codex") {
          const codexConfig = input.config as unknown as CodexSettings;
          codexShadowHomePath =
            codexConfig.shadowHomePath.trim() ||
            path.join(stateDir, "providers", "codex", input.instanceId, "proxy-shadow");
          nextConfig = {
            ...codexConfig,
            shadowHomePath: codexShadowHomePath,
          } as unknown as Config;

          const hasCodexAuthFile = (lease.files ?? []).some((file) => file.target === "codex_auth");
          if (!hasCodexAuthFile) {
            yield* fs
              .remove(path.join(codexShadowHomePath, "auth.json"), { force: true })
              .pipe(Effect.ignore);
          }
        } else if (driver.driverKind === "antigravity") {
          const agyConfig = input.config as unknown as AntigravitySettings;
          const authMethod = resolveAntigravityAuthMethod(lease, agyConfig.authMethod);
          const apiKey =
            authMethod === "gemini-api-key"
              ? (lease.env?.GEMINI_API_KEY ?? "")
              : authMethod === "agent-platform"
                ? (lease.env?.GOOGLE_API_KEY ?? "")
                : "";
          nextConfig = {
            ...agyConfig,
            authMethod,
            apiKey,
            gcpProject: lease.env?.GOOGLE_CLOUD_PROJECT ?? agyConfig.gcpProject,
            gcpLocation: lease.env?.GOOGLE_CLOUD_LOCATION ?? agyConfig.gcpLocation,
          } as unknown as Config;

          if (Option.isSome(digestOption)) {
            const directories = yield* resolveAntigravityInstanceDirectories(
              stateDir,
              input.instanceId,
            ).pipe(
              Effect.provideService(Digest.Digest, digestOption.value),
              Effect.provideService(Path.Path, path),
              Effect.mapError(
                (cause) =>
                  new ProviderDriverError({
                    driver: driver.driverKind,
                    instanceId: input.instanceId,
                    detail: "Could not resolve the Antigravity profile directory.",
                    cause,
                  }),
              ),
            );
            antigravityAcpDir = path.join(directories.profile, "antigravity-acp");
          }
        }

        materializedFiles = yield* materializeLeaseFiles({
          lease,
          ...(codexShadowHomePath ? { codexHomePath: codexShadowHomePath } : {}),
          ...(antigravityAcpDir ? { antigravityAcpDir } : {}),
          ephemeralDir,
          origin: binding.origin,
        }).pipe(
          Effect.provideService(FileSystem.FileSystem, fs),
          Effect.provideService(Path.Path, path),
          Effect.mapError(
            (error) =>
              new ProviderDriverError({
                driver: driver.driverKind,
                instanceId: input.instanceId,
                detail: error.message,
                cause: error,
              }),
          ),
        );

        if (
          (driver.driverKind === "codex" && codexShadowHomePath) ||
          (driver.driverKind === "antigravity" && antigravityAcpDir)
        ) {
          const shadowHome = codexShadowHomePath;
          const acpDir = antigravityAcpDir;
          yield* Effect.gen(function* () {
            let currentLease = lease;
            while (true) {
              const nowMs = yield* Clock.currentTimeMillis;
              yield* Effect.sleep(Duration.millis(nextRenewalDelayMs(nowMs, currentLease)));
              const renewed = yield* proxy.acquireLease(binding.brokerProvider).pipe(Effect.result);
              if (renewed._tag === "Failure") {
                yield* Effect.logWarning("Agent CLI Proxy lease renewal failed", {
                  instanceId: input.instanceId,
                  brokerProvider: binding.brokerProvider,
                  reason: renewed.failure.reason,
                });
                continue;
              }
              currentLease = renewed.success;
              yield* materializeLeaseFiles({
                lease: currentLease,
                ...(shadowHome ? { codexHomePath: shadowHome } : {}),
                ...(acpDir ? { antigravityAcpDir: acpDir } : {}),
                ephemeralDir,
                origin: binding.origin,
              }).pipe(
                Effect.provideService(FileSystem.FileSystem, fs),
                Effect.provideService(Path.Path, path),
                Effect.ignoreCause({ log: true }),
              );
            }
          }).pipe(Effect.forkScoped);
        }
      }

      yield* proxy.registerActiveBinding(input.instanceId, {
        brokerProvider: binding.brokerProvider,
        origin: binding.origin,
        ...(codexShadowHomePath ? { codexShadowHomePath } : {}),
      });
      yield* Effect.addFinalizer(() => proxy.unregisterActiveBinding(input.instanceId));

      const extraMarkers: ReadonlyArray<readonly [string, string | undefined]> =
        driver.driverKind === "claudeAgent"
          ? [[AGENT_CLI_PROXY_INSTANCE_MARKER_ENV, input.instanceId]]
          : [];

      const wrappedInput = {
        ...input,
        config: nextConfig,
        environment: toEnvEntries(input.environment, lease, materializedFiles, extraMarkers),
        // Suppress local Keychain reset-credit reads when Claude is proxy-backed.
        ...(driver.driverKind === "claudeAgent" ? { usageAccess: Effect.succeed(false) } : {}),
      };

      const instance: ProviderInstance = yield* driver.create(wrappedInput);
      const { auth: _omittedAuth, ...withoutAuth } = instance;
      return {
        ...withoutAuth,
        snapshot: wrapManagedSnapshot(instance.snapshot, binding.origin, lease),
      };
    }),
  };
}
