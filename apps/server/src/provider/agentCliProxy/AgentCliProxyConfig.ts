import type { AgentCliProxyConfigSource, AgentCliProxySettings } from "@t3tools/contracts";
import { expandHomePath } from "@t3tools/provider-core/server/pathExpansion";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import type * as SecretResolver from "@t3tools/secret-provider-core/server/SecretResolver";

import { requireSettingsSecret } from "../../secrets/settingsSecretValue.ts";
import { AgentCliProxyError } from "./AgentCliProxySchema.ts";

const ClientConfigFile = Schema.Struct({
  server_url: Schema.optionalKey(Schema.String),
  auth_token: Schema.optionalKey(Schema.String),
});
const decodeClientConfigFile = Schema.decodeUnknownEffect(Schema.fromJsonString(ClientConfigFile));

export const AGENT_CLI_PROXY_ENV_KEYS = [
  "AGENT_CLI_PROXY_URL",
  "AGENT_CLI_PROXY_TOKEN",
  "AGENT_CLI_PROXY_CONFIG",
  "AGENT_CLI_PROXY_CACHE_DIR",
] as const;

export interface ResolvedAgentCliProxyConnection {
  readonly baseUrl: string;
  readonly origin: string;
  readonly token: Redacted.Redacted<string>;
  readonly source: AgentCliProxyConfigSource;
}

export function normalizeBrokerBaseUrl(raw: string): {
  readonly baseUrl: string;
  readonly origin: string;
} | null {
  const trimmed = raw.trim().replace(/\/+$/, "");
  if (!trimmed) return null;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
  if (parsed.username || parsed.password || parsed.search || parsed.hash) return null;
  const pathname = parsed.pathname.replace(/\/+$/, "");
  return {
    baseUrl: `${parsed.origin}${pathname}`,
    origin: parsed.origin,
  };
}

export function stripAgentCliProxyEnv(
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
): NodeJS.ProcessEnv {
  const next: NodeJS.ProcessEnv = { ...env };
  const blocked = new Set(AGENT_CLI_PROXY_ENV_KEYS.map((key) => key.toUpperCase()));
  for (const key of Object.keys(next)) {
    const normalized = platform === "win32" ? key.toUpperCase() : key;
    if (blocked.has(normalized.toUpperCase())) {
      delete next[key];
    }
  }
  return next;
}

function candidateClientConfigPaths(
  path: Path.Path,
  platform: NodeJS.Platform,
  home: string,
  env: NodeJS.ProcessEnv,
): ReadonlyArray<string> {
  const explicit = env.AGENT_CLI_PROXY_CONFIG?.trim();
  if (explicit) {
    return [path.resolve(expandHomePath(explicit, home))];
  }
  const candidates: Array<string> = [];
  if (platform === "darwin") {
    candidates.push(
      path.join(home, "Library", "Application Support", "agent-cli-proxy", "client.json"),
    );
  } else if (platform === "win32") {
    const appData = env.APPDATA?.trim();
    if (appData) {
      candidates.push(path.join(appData, "agent-cli-proxy", "client.json"));
    }
  } else {
    const xdgConfig = env.XDG_CONFIG_HOME?.trim();
    if (xdgConfig) {
      candidates.push(path.join(xdgConfig, "agent-cli-proxy", "client.json"));
    }
  }
  const dotConfig = path.join(home, ".config", "agent-cli-proxy", "client.json");
  if (!candidates.includes(dotConfig)) {
    candidates.push(dotConfig);
  }
  return candidates;
}

export const resolveAgentCliProxyConnection = Effect.fn("AgentCliProxyConfig.resolve")(function* (
  settings: AgentCliProxySettings,
  secretResolver: SecretResolver.SecretResolver["Service"],
): Effect.fn.Return<
  ResolvedAgentCliProxyConnection | undefined,
  AgentCliProxyError,
  FileSystem.FileSystem | Path.Path
> {
  if (settings.mode === "off") return undefined;

  if (settings.mode === "manual") {
    const normalized = normalizeBrokerBaseUrl(settings.url);
    const token = yield* requireSettingsSecret(secretResolver, settings.token).pipe(
      Effect.map((value) => value.trim()),
      Effect.mapError((cause) => new AgentCliProxyError({ reason: "unconfigured", cause })),
    );
    if (normalized === null || token.length === 0) {
      return yield* new AgentCliProxyError({ reason: "unconfigured" });
    }
    return {
      baseUrl: normalized.baseUrl,
      origin: normalized.origin,
      token: Redacted.make(token),
      source: "settings",
    };
  }

  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const platform = yield* HostProcess.Platform;
  const home = yield* HostProcess.HomeDirectory;
  const env = yield* HostProcess.Environment;

  let fileUrl = "";
  let fileToken = "";
  let foundFile = false;
  for (const candidate of candidateClientConfigPaths(path, platform, home, env)) {
    const content = yield* fs.readFileString(candidate).pipe(Effect.orElseSucceed(() => undefined));
    if (content === undefined) continue;
    const parsed = yield* decodeClientConfigFile(content).pipe(
      Effect.orElseSucceed(() => undefined),
    );
    if (parsed === undefined) continue;
    fileUrl = parsed.server_url?.trim() ?? "";
    fileToken = parsed.auth_token?.trim() ?? "";
    foundFile = true;
    break;
  }

  const envUrl = env.AGENT_CLI_PROXY_URL?.trim() ?? "";
  const envToken = env.AGENT_CLI_PROXY_TOKEN?.trim() ?? "";
  const rawUrl = envUrl || fileUrl;
  const rawToken = envToken || fileToken;
  const normalized = normalizeBrokerBaseUrl(rawUrl);
  if (normalized === null || rawToken.length === 0) {
    return yield* new AgentCliProxyError({ reason: "unconfigured" });
  }
  const source: AgentCliProxyConfigSource =
    envUrl.length > 0 && envToken.length > 0 ? "env" : foundFile ? "client_json" : "env";

  return {
    baseUrl: normalized.baseUrl,
    origin: normalized.origin,
    token: Redacted.make(rawToken),
    source,
  };
});
