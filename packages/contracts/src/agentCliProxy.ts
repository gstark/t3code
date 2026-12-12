import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { TrimmedString } from "./baseSchemas.ts";
import { ProviderInstanceId } from "./providerInstance.ts";
import { SettingsSecretValue } from "./settingsSecretValue.ts";

export const AgentCliProxyMode = Schema.Literals(["off", "auto", "manual"]);
export type AgentCliProxyMode = typeof AgentCliProxyMode.Type;

export const AgentCliProxySettings = Schema.Struct({
  mode: AgentCliProxyMode.pipe(Schema.withDecodingDefault(Effect.succeed("off" as const))),
  url: TrimmedString.pipe(Schema.withDecodingDefault(Effect.succeed(""))),
  token: SettingsSecretValue.pipe(
    Schema.annotateKey({ settingsSecret: true }),
    Schema.withDecodingDefault(Effect.succeed("")),
  ),
  /** Per-instance broker provider override; empty string disables proxy for that instance. */
  instanceBindings: Schema.Record(ProviderInstanceId, Schema.String).pipe(
    Schema.withDecodingDefault(Effect.succeed({})),
  ),
});
export type AgentCliProxySettings = typeof AgentCliProxySettings.Type;

export const AgentCliProxySettingsPatch = Schema.Struct({
  mode: Schema.optionalKey(AgentCliProxyMode),
  url: Schema.optionalKey(TrimmedString),
  token: Schema.optionalKey(SettingsSecretValue),
  instanceBindings: Schema.optionalKey(
    Schema.Record(ProviderInstanceId, Schema.NullOr(Schema.String)),
  ),
});
export type AgentCliProxySettingsPatch = typeof AgentCliProxySettingsPatch.Type;

export const DEFAULT_AGENT_CLI_PROXY_SETTINGS: AgentCliProxySettings = Schema.decodeSync(
  AgentCliProxySettings,
)({});

export const AgentCliProxyConfigSource = Schema.Literals(["settings", "env", "client_json"]);
export type AgentCliProxyConfigSource = typeof AgentCliProxyConfigSource.Type;

export const AgentCliProxyProviderStatus = Schema.Struct({
  provider: Schema.String,
  type: Schema.String,
  mode: Schema.String,
  healthy: Schema.Boolean,
  expiresAt: Schema.optionalKey(Schema.NullOr(Schema.String)),
  error: Schema.optionalKey(Schema.String),
  authMethod: Schema.optionalKey(Schema.String),
  accountEmail: Schema.optionalKey(Schema.String),
  planType: Schema.optionalKey(Schema.String),
  statusReason: Schema.optionalKey(Schema.String),
});
export type AgentCliProxyProviderStatus = typeof AgentCliProxyProviderStatus.Type;

export const AgentCliProxyStatusResult = Schema.Struct({
  state: Schema.Literals(["disabled", "unconfigured", "connected", "error"]),
  source: Schema.optionalKey(AgentCliProxyConfigSource),
  origin: Schema.optionalKey(Schema.String),
  checkedAt: Schema.String,
  providers: Schema.Array(AgentCliProxyProviderStatus),
  error: Schema.optionalKey(Schema.String),
});
export type AgentCliProxyStatusResult = typeof AgentCliProxyStatusResult.Type;
