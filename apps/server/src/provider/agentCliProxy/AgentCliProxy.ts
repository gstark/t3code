import {
  type AgentCliProxyProviderStatus,
  type AgentCliProxyStatusResult,
  defaultInstanceIdForDriver,
  type ProviderDriverKind,
  type ProviderInstanceId,
} from "@t3tools/contracts";
import * as SecretResolver from "@t3tools/secret-provider-core/server/SecretResolver";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Redacted from "effect/Redacted";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import { HttpClient, HttpClientRequest } from "effect/http";

import * as Settings from "../../serverSettings.ts";
import {
  resolveAgentCliProxyConnection,
  type ResolvedAgentCliProxyConnection,
} from "./AgentCliProxyConfig.ts";
import {
  AgentCliProxyError,
  BrokerLeaseResponse,
  BrokerStatusResponse,
  type BrokerProviderStatusResponse,
} from "./AgentCliProxySchema.ts";

const STATUS_TIMEOUT_MS = 5_000;
const LEASE_TIMEOUT_MS = 15_000;
const STATUS_CACHE_TTL_MS = 15_000;
const DEFAULT_MAX_LEASE_CACHE_MS = 10 * 60_000;
const LEASE_REFRESH_SKEW_MS = 60_000;

const decodeBrokerStatus = Schema.decodeUnknownEffect(BrokerStatusResponse);
const decodeBrokerLease = Schema.decodeUnknownEffect(BrokerLeaseResponse);

export const AGENT_CLI_PROXY_AUTH_TYPE = "agent-cli-proxy";

function defaultBrokerProviderForDriver(driverKind: ProviderDriverKind): string | undefined {
  switch (driverKind) {
    case "claudeAgent":
      return "claude";
    case "codex":
      return "codex";
    case "antigravity":
      return "antigravity";
    default:
      return undefined;
  }
}

export interface ResolvedProxyBinding {
  readonly brokerProvider: string;
  readonly origin: string;
  readonly source: ResolvedAgentCliProxyConnection["source"];
}

export interface ActiveProxyBinding {
  readonly brokerProvider: string;
  readonly origin: string;
  readonly codexShadowHomePath?: string;
}

interface CachedStatus {
  readonly key: string;
  readonly expiresAtMs: number;
  readonly result: AgentCliProxyStatusResult;
}

interface CachedLease {
  readonly key: string;
  readonly expiresAtMs: number;
  readonly lease: BrokerLeaseResponse;
}

function connectionCacheKey(connection: ResolvedAgentCliProxyConnection): string {
  return `${connection.source}:${connection.baseUrl}:${Redacted.value(connection.token)}`;
}

function toProviderStatus(provider: BrokerProviderStatusResponse): AgentCliProxyProviderStatus {
  return {
    provider: provider.provider,
    type: provider.type,
    mode: provider.mode,
    healthy: provider.healthy,
    ...(provider.expires_at !== undefined ? { expiresAt: provider.expires_at } : {}),
    ...(provider.error ? { error: provider.error } : {}),
    ...(provider.auth_method ? { authMethod: provider.auth_method } : {}),
    ...(provider.account_email ? { accountEmail: provider.account_email } : {}),
    ...(provider.plan_type ? { planType: provider.plan_type } : {}),
    ...(provider.status_reason ? { statusReason: provider.status_reason } : {}),
  };
}

function computeLeaseCacheExpiryMs(nowMs: number, lease: BrokerLeaseResponse): number {
  const maxExpiry = nowMs + DEFAULT_MAX_LEASE_CACHE_MS;
  if (!lease.expires_at) return maxExpiry;
  const parsed = Date.parse(lease.expires_at);
  if (!Number.isFinite(parsed)) return maxExpiry;
  const ttl = parsed - nowMs;
  const skew = ttl > 0 ? Math.min(LEASE_REFRESH_SKEW_MS, Math.floor(ttl * 0.1)) : 0;
  return Math.min(maxExpiry, Math.max(nowMs, parsed - skew));
}

export class AgentCliProxy extends Context.Service<
  AgentCliProxy,
  {
    readonly getStatus: (options?: {
      readonly fresh?: boolean;
    }) => Effect.Effect<AgentCliProxyStatusResult>;
    readonly acquireLease: (
      brokerProvider: string,
      options?: { readonly forceRefresh?: boolean },
    ) => Effect.Effect<BrokerLeaseResponse, AgentCliProxyError>;
    readonly resolveBinding: (
      instanceId: ProviderInstanceId,
      driverKind: ProviderDriverKind,
    ) => Effect.Effect<ResolvedProxyBinding | undefined, AgentCliProxyError>;
    readonly registerActiveBinding: (
      instanceId: ProviderInstanceId,
      binding: ActiveProxyBinding,
    ) => Effect.Effect<void>;
    readonly unregisterActiveBinding: (instanceId: ProviderInstanceId) => Effect.Effect<void>;
    readonly getActiveBinding: (
      instanceId: ProviderInstanceId,
    ) => Effect.Effect<ActiveProxyBinding | undefined>;
    readonly clearCaches: Effect.Effect<void>;
  }
>()("t3/provider/agentCliProxy/AgentCliProxy") {}

const make = Effect.gen(function* () {
  const httpClient = yield* HttpClient.HttpClient;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const serverSettings = yield* Settings.ServerSettingsService;
  const secretResolver = yield* SecretResolver.SecretResolver;

  const statusGate = yield* Semaphore.make(1);
  const leaseGate = yield* Semaphore.make(1);
  const statusCache = yield* Ref.make<CachedStatus | undefined>(undefined);
  const leaseCache = yield* Ref.make(new Map<string, CachedLease>());
  const knownBrokerProviders = yield* Ref.make(new Set<string>());
  const activeBindings = yield* Ref.make(new Map<ProviderInstanceId, ActiveProxyBinding>());

  const resolveConnection = Effect.fn("AgentCliProxy.resolveConnection")(function* () {
    const settings = yield* serverSettings.getSettings.pipe(
      Effect.map((current) => current.agentCliProxy),
      Effect.mapError((cause) => new AgentCliProxyError({ reason: "unconfigured", cause })),
    );
    const connection = yield* resolveAgentCliProxyConnection(settings, secretResolver).pipe(
      Effect.provideService(FileSystem.FileSystem, fileSystem),
      Effect.provideService(Path.Path, path),
    );
    return { settings, connection };
  });

  const fetchBrokerStatus = Effect.fn("AgentCliProxy.fetchBrokerStatus")(function* (
    connection: ResolvedAgentCliProxyConnection,
  ) {
    const request = HttpClientRequest.get(`${connection.baseUrl}/v1/status`).pipe(
      HttpClientRequest.setHeader("Accept", "application/json"),
      HttpClientRequest.bearerToken(Redacted.value(connection.token)),
    );
    const response = yield* httpClient.execute(request).pipe(
      Effect.timeout(STATUS_TIMEOUT_MS),
      Effect.mapError(
        (cause) =>
          new AgentCliProxyError({
            reason: "unreachable",
            origin: connection.origin,
            cause,
          }),
      ),
    );
    if (response.status === 401 || response.status === 403) {
      return yield* new AgentCliProxyError({
        reason: "unauthorized",
        origin: connection.origin,
        statusCode: response.status,
      });
    }
    if (response.status < 200 || response.status >= 300) {
      return yield* new AgentCliProxyError({
        reason: "unreachable",
        origin: connection.origin,
        statusCode: response.status,
      });
    }
    const json = yield* response.json.pipe(
      Effect.mapError(
        (cause) =>
          new AgentCliProxyError({
            reason: "invalidResponse",
            origin: connection.origin,
            cause,
          }),
      ),
    );
    return yield* decodeBrokerStatus(json).pipe(
      Effect.mapError(
        (cause) =>
          new AgentCliProxyError({
            reason: "invalidResponse",
            origin: connection.origin,
            cause,
          }),
      ),
    );
  });

  const getStatus = Effect.fn("AgentCliProxy.getStatus")(function* (options?: {
    readonly fresh?: boolean;
  }): Effect.fn.Return<AgentCliProxyStatusResult> {
    const checkedAt = DateTime.formatIso(yield* DateTime.now);
    const resolved = yield* resolveConnection().pipe(Effect.result);
    if (resolved._tag === "Failure") {
      return {
        state: "unconfigured",
        checkedAt,
        providers: [],
        error: resolved.failure.message,
      };
    }
    const { connection } = resolved.success;
    if (connection === undefined) {
      return {
        state: "disabled",
        checkedAt,
        providers: [],
      };
    }
    const key = connectionCacheKey(connection);
    return yield* statusGate.withPermits(1)(
      Effect.gen(function* () {
        const nowMs = yield* Clock.currentTimeMillis;
        const cached = yield* Ref.get(statusCache);
        if (
          !options?.fresh &&
          cached !== undefined &&
          cached.key === key &&
          cached.expiresAtMs > nowMs
        ) {
          return cached.result;
        }
        const fetched = yield* fetchBrokerStatus(connection).pipe(Effect.result);
        const result: AgentCliProxyStatusResult =
          fetched._tag === "Success"
            ? {
                state: "connected",
                source: connection.source,
                origin: connection.origin,
                checkedAt: DateTime.formatIso(yield* DateTime.now),
                providers: fetched.success.providers.map(toProviderStatus),
              }
            : {
                state: "error",
                source: connection.source,
                origin: connection.origin,
                checkedAt: DateTime.formatIso(yield* DateTime.now),
                providers: [],
                error: fetched.failure.message,
              };
        if (fetched._tag === "Success") {
          yield* Ref.set(
            knownBrokerProviders,
            new Set(fetched.success.providers.map((provider) => provider.provider)),
          );
        }
        yield* Ref.set(statusCache, {
          key,
          expiresAtMs: (yield* Clock.currentTimeMillis) + STATUS_CACHE_TTL_MS,
          result,
        });
        return result;
      }),
    );
  });

  const acquireLease = Effect.fn("AgentCliProxy.acquireLease")(function* (
    brokerProvider: string,
    options?: { readonly forceRefresh?: boolean },
  ): Effect.fn.Return<BrokerLeaseResponse, AgentCliProxyError> {
    const { connection } = yield* resolveConnection();
    if (connection === undefined) {
      return yield* new AgentCliProxyError({ reason: "unconfigured", provider: brokerProvider });
    }
    const key = `${connectionCacheKey(connection)}:${brokerProvider}`;
    return yield* leaseGate.withPermits(1)(
      Effect.gen(function* () {
        const nowMs = yield* Clock.currentTimeMillis;
        if (!options?.forceRefresh) {
          const cached = (yield* Ref.get(leaseCache)).get(key);
          if (cached !== undefined && cached.expiresAtMs > nowMs) {
            return cached.lease;
          }
        }
        const endpoint = `${connection.baseUrl}/v1/lease/${encodeURIComponent(brokerProvider)}`;
        const request = HttpClientRequest.post(endpoint).pipe(
          HttpClientRequest.setHeader("Accept", "application/json"),
          HttpClientRequest.bearerToken(Redacted.value(connection.token)),
          HttpClientRequest.bodyJsonUnsafe(options?.forceRefresh ? { force_refresh: true } : {}),
        );
        const response = yield* httpClient.execute(request).pipe(
          Effect.timeout(LEASE_TIMEOUT_MS),
          Effect.mapError(
            (cause) =>
              new AgentCliProxyError({
                reason: "unreachable",
                origin: connection.origin,
                provider: brokerProvider,
                cause,
              }),
          ),
        );
        if (response.status === 401 || response.status === 403) {
          return yield* new AgentCliProxyError({
            reason: "unauthorized",
            origin: connection.origin,
            provider: brokerProvider,
            statusCode: response.status,
          });
        }
        if (response.status < 200 || response.status >= 300) {
          return yield* new AgentCliProxyError({
            reason: "providerUnavailable",
            origin: connection.origin,
            provider: brokerProvider,
            statusCode: response.status,
          });
        }
        const json = yield* response.json.pipe(
          Effect.mapError(
            (cause) =>
              new AgentCliProxyError({
                reason: "invalidResponse",
                origin: connection.origin,
                provider: brokerProvider,
                cause,
              }),
          ),
        );
        const lease = yield* decodeBrokerLease(json).pipe(
          Effect.mapError(
            (cause) =>
              new AgentCliProxyError({
                reason: "invalidResponse",
                origin: connection.origin,
                provider: brokerProvider,
                cause,
              }),
          ),
        );
        const expiresAtMs = computeLeaseCacheExpiryMs(yield* Clock.currentTimeMillis, lease);
        yield* Ref.update(leaseCache, (current) => {
          const next = new Map(current);
          next.set(key, { key, expiresAtMs, lease });
          return next;
        });
        return lease;
      }),
    );
  });

  const resolveBinding = Effect.fn("AgentCliProxy.resolveBinding")(function* (
    instanceId: ProviderInstanceId,
    driverKind: ProviderDriverKind,
  ): Effect.fn.Return<ResolvedProxyBinding | undefined, AgentCliProxyError> {
    const { settings, connection } = yield* resolveConnection();
    if (settings.mode === "off" || connection === undefined) return undefined;

    const explicitBinding = settings.instanceBindings[instanceId];
    if (explicitBinding !== undefined) {
      const trimmed = explicitBinding.trim();
      if (trimmed.length === 0) return undefined;
      return {
        brokerProvider: trimmed,
        origin: connection.origin,
        source: connection.source,
      };
    }

    // Only auto-bind each driver's default instance; extra instances stay local unless explicitly bound.
    if (instanceId !== defaultInstanceIdForDriver(driverKind)) return undefined;
    const defaultBrokerProvider = defaultBrokerProviderForDriver(driverKind);
    if (defaultBrokerProvider === undefined) return undefined;

    const status = yield* getStatus();
    if (status.state === "connected") {
      const advertised = status.providers.some(
        (provider) => provider.provider === defaultBrokerProvider,
      );
      if (!advertised) return undefined;
      return {
        brokerProvider: defaultBrokerProvider,
        origin: connection.origin,
        source: connection.source,
      };
    }

    // Fail closed if the broker is unreachable for a previously known or default-eligible provider.
    const known = yield* Ref.get(knownBrokerProviders);
    if (known.size === 0 || known.has(defaultBrokerProvider)) {
      return {
        brokerProvider: defaultBrokerProvider,
        origin: connection.origin,
        source: connection.source,
      };
    }
    return undefined;
  });

  const registerActiveBinding = Effect.fn("AgentCliProxy.registerActiveBinding")(function* (
    instanceId: ProviderInstanceId,
    binding: ActiveProxyBinding,
  ) {
    yield* Ref.update(activeBindings, (current) => {
      const next = new Map(current);
      next.set(instanceId, binding);
      return next;
    });
  });

  const unregisterActiveBinding = Effect.fn("AgentCliProxy.unregisterActiveBinding")(function* (
    instanceId: ProviderInstanceId,
  ) {
    yield* Ref.update(activeBindings, (current) => {
      if (!current.has(instanceId)) return current;
      const next = new Map(current);
      next.delete(instanceId);
      return next;
    });
  });

  const getActiveBinding = Effect.fn("AgentCliProxy.getActiveBinding")(function* (
    instanceId: ProviderInstanceId,
  ) {
    return (yield* Ref.get(activeBindings)).get(instanceId);
  });

  const clearCaches = Effect.gen(function* () {
    yield* Ref.set(statusCache, undefined);
    yield* Ref.set(leaseCache, new Map());
  });

  return AgentCliProxy.of({
    getStatus,
    acquireLease,
    resolveBinding,
    registerActiveBinding,
    unregisterActiveBinding,
    getActiveBinding,
    clearCaches,
  });
});

export const layer = Layer.effect(AgentCliProxy, make);
