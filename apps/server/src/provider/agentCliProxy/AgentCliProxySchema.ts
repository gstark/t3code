import * as Schema from "effect/Schema";

export const BrokerLeaseFileTarget = Schema.Literals([
  "codex_auth",
  "antigravity_auth",
  "ephemeral",
]);
export type BrokerLeaseFileTarget = typeof BrokerLeaseFileTarget.Type;

export const BrokerLeaseFile = Schema.Struct({
  target: BrokerLeaseFileTarget,
  name: Schema.String,
  content: Schema.String,
});
export type BrokerLeaseFile = typeof BrokerLeaseFile.Type;

export const BrokerLeaseResponse = Schema.Struct({
  provider: Schema.String,
  env: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
  unset_env: Schema.optionalKey(Schema.Array(Schema.String)),
  files: Schema.optionalKey(Schema.Array(BrokerLeaseFile)),
  issued_at: Schema.String,
  expires_at: Schema.optionalKey(Schema.NullOr(Schema.String)),
  source: Schema.optionalKey(Schema.String),
  auth_method: Schema.optionalKey(Schema.String),
  account_email: Schema.optionalKey(Schema.String),
  plan_type: Schema.optionalKey(Schema.String),
});
export type BrokerLeaseResponse = typeof BrokerLeaseResponse.Type;

export const BrokerProviderStatusResponse = Schema.Struct({
  provider: Schema.String,
  type: Schema.String,
  mode: Schema.String,
  healthy: Schema.Boolean,
  expires_at: Schema.optionalKey(Schema.NullOr(Schema.String)),
  error: Schema.optionalKey(Schema.String),
  auth_method: Schema.optionalKey(Schema.String),
  account_email: Schema.optionalKey(Schema.String),
  plan_type: Schema.optionalKey(Schema.String),
  status_reason: Schema.optionalKey(Schema.String),
});
export type BrokerProviderStatusResponse = typeof BrokerProviderStatusResponse.Type;

export const BrokerStatusResponse = Schema.Struct({
  time: Schema.String,
  providers: Schema.Array(BrokerProviderStatusResponse),
});
export type BrokerStatusResponse = typeof BrokerStatusResponse.Type;

export const BrokerErrorBody = Schema.Struct({
  error: Schema.String,
});

export const AgentCliProxyErrorReason = Schema.Literals([
  "unconfigured",
  "unreachable",
  "unauthorized",
  "providerUnavailable",
  "invalidResponse",
  "fileMaterialization",
]);
export type AgentCliProxyErrorReason = typeof AgentCliProxyErrorReason.Type;

export class AgentCliProxyError extends Schema.TaggedError<
  AgentCliProxyError,
  { readonly brand: unique symbol }
>()("AgentCliProxyError", {
  reason: AgentCliProxyErrorReason,
  origin: Schema.optionalKey(Schema.String),
  provider: Schema.optionalKey(Schema.String),
  statusCode: Schema.optionalKey(Schema.Number),
  cause: Schema.optionalKey(Schema.Defect()),
}) {
  override get message(): string {
    const target = this.origin ? ` at ${this.origin}` : "";
    const subject = this.provider ? ` for ${this.provider}` : "";
    switch (this.reason) {
      case "unconfigured":
        return "Agent CLI Proxy is enabled, but no proxy URL and token were found.";
      case "unreachable":
        return `Could not reach Agent CLI Proxy${target}.`;
      case "unauthorized":
        return `Agent CLI Proxy${target} rejected the auth token.`;
      case "providerUnavailable":
        return `Agent CLI Proxy${target} could not lease credentials${subject}. Sign in on the proxy host.`;
      case "invalidResponse":
        return `Agent CLI Proxy${target} returned an invalid response${subject}.`;
      case "fileMaterialization":
        return `Failed to write Agent CLI Proxy credential files${subject}.`;
    }
  }
}
