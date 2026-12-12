import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import {
  DEFAULT_AGENT_CLI_PROXY_SETTINGS,
  DEFAULT_SERVER_SETTINGS,
  ProviderDriverKind,
  ProviderInstanceId,
  type ServerSettings,
} from "@t3tools/contracts";
import * as SecretResolver from "@t3tools/secret-provider-core/server/SecretResolver";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import { HttpClient, HttpClientResponse } from "effect/http";

import * as Settings from "../../serverSettings.ts";
import * as AgentCliProxy from "./AgentCliProxy.ts";
import { normalizeBrokerBaseUrl, stripAgentCliProxyEnv } from "./AgentCliProxyConfig.ts";
import {
  applyLeaseEnvironment,
  isSafeLeaseFileName,
  materializeLeaseFiles,
} from "./AgentCliProxyFiles.ts";

const makeTestLayer = (options: {
  readonly settings: ServerSettings;
  readonly onRequest: (request: {
    readonly method: string;
    readonly url: string;
    readonly headers: Record<string, string>;
  }) => { readonly status: number; readonly body: unknown };
}) => {
  const settingsLayer = Layer.effect(
    Settings.ServerSettingsService,
    Effect.gen(function* () {
      const ref = yield* Ref.make(options.settings);
      return {
        getSettings: Ref.get(ref),
        subscribeChanges: Effect.succeed(Stream.empty),
      } as unknown as Settings.ServerSettingsService["Service"];
    }),
  );

  const secretResolverLayer = Layer.succeed(SecretResolver.SecretResolver, {
    read: () => Effect.succeed([]),
    label: (id: string) => Effect.succeed(id),
  } as unknown as SecretResolver.SecretResolver["Service"]);

  const httpLayer = Layer.succeed(
    HttpClient.HttpClient,
    HttpClient.make((request) =>
      Effect.sync(() => {
        const result = options.onRequest({
          method: request.method,
          url: request.url,
          headers: request.headers as Record<string, string>,
        });
        return HttpClientResponse.fromWeb(
          request,
          new Response(JSON.stringify(result.body), {
            status: result.status,
            headers: { "content-type": "application/json" },
          }),
        );
      }),
    ),
  );

  return AgentCliProxy.layer.pipe(
    Layer.provide(
      Layer.mergeAll(settingsLayer, secretResolverLayer, httpLayer, NodeServices.layer),
    ),
  );
};

describe("AgentCliProxy", () => {
  it("normalizes broker URLs and rejects embedded credentials or query strings", () => {
    expect(normalizeBrokerBaseUrl("https://proxy.tailnet.ts.net/")).toEqual({
      baseUrl: "https://proxy.tailnet.ts.net",
      origin: "https://proxy.tailnet.ts.net",
    });
    expect(normalizeBrokerBaseUrl("https://user:pass@proxy.tailnet.ts.net")).toBeNull();
    expect(normalizeBrokerBaseUrl("https://proxy.tailnet.ts.net?foo=bar")).toBeNull();
    expect(normalizeBrokerBaseUrl("ftp://proxy.tailnet.ts.net")).toBeNull();
  });

  it("strips proxy env vars and applies lease env + unset_env + file placeholders", () => {
    const cleaned = stripAgentCliProxyEnv(
      {
        PATH: "/usr/bin",
        AGENT_CLI_PROXY_TOKEN: "secret",
        AGENT_CLI_PROXY_URL: "https://proxy.example",
      },
      "darwin",
    );
    expect(cleaned).toEqual({ PATH: "/usr/bin" });

    const applied = applyLeaseEnvironment({
      baseEnv: {
        PATH: "/usr/bin",
        ANTHROPIC_API_KEY: "sk-ant-ambient",
        AGENT_CLI_PROXY_TOKEN: "secret",
      },
      lease: {
        provider: "claude",
        env: {
          CLAUDE_CODE_OAUTH_TOKEN: "leased-tok",
          GOOGLE_APPLICATION_CREDENTIALS: "{{file:adc.json}}",
        },
        unset_env: ["ANTHROPIC_API_KEY"],
        issued_at: "2026-12-11T00:00:00Z",
      },
      filePaths: new Map([["adc.json", "/tmp/adc.json"]]),
      platform: "darwin",
    });
    expect(applied.CLAUDE_CODE_OAUTH_TOKEN).toBe("leased-tok");
    expect(applied.GOOGLE_APPLICATION_CREDENTIALS).toBe("/tmp/adc.json");
    expect(applied.ANTHROPIC_API_KEY).toBeUndefined();
    expect(applied.AGENT_CLI_PROXY_TOKEN).toBeUndefined();
  });

  it("rejects unsafe lease filenames", () => {
    expect(isSafeLeaseFileName("auth.json")).toBe(true);
    expect(isSafeLeaseFileName("../auth.json")).toBe(false);
    expect(isSafeLeaseFileName("sub/auth.json")).toBe(false);
    expect(isSafeLeaseFileName("..")).toBe(false);
  });

  it.layer(NodeServices.layer)((it) => {
    it.effect("materializes codex_auth atomically and skips unchanged rewrites", () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-proxy-files-" });
        const codexHome = path.join(root, "codex-shadow");
        const ephemeralDir = path.join(root, "ephemeral");

        const lease = {
          provider: "codex",
          files: [
            { target: "codex_auth" as const, name: "auth.json", content: '{"tokens":{}}\n' },
            {
              target: "antigravity_auth" as const,
              name: "antigravity-oauth-token",
              content: "token-body",
            },
          ],
          issued_at: "2026-12-11T00:00:00Z",
        };
        const antigravityAcpDir = path.join(root, "agy-profile", "antigravity-acp");
        const paths = yield* materializeLeaseFiles({
          lease,
          codexHomePath: codexHome,
          antigravityAcpDir,
          ephemeralDir,
        });
        expect(paths.get("auth.json")).toBe(path.join(codexHome, "auth.json"));
        expect(paths.get("antigravity-oauth-token")).toBe(
          path.join(antigravityAcpDir, "antigravity-oauth-token"),
        );
        const content = yield* fs.readFileString(path.join(codexHome, "auth.json"));
        expect(content).toBe('{"tokens":{}}\n');
        const agyContent = yield* fs.readFileString(
          path.join(antigravityAcpDir, "antigravity-oauth-token"),
        );
        expect(agyContent).toBe("token-body");
      }).pipe(Effect.scoped),
    );
  });

  it.effect("resolves partial broker coverage and caches leases", () => {
    let statusCalls = 0;
    let leaseCalls = 0;
    const layer = makeTestLayer({
      settings: {
        ...DEFAULT_SERVER_SETTINGS,
        agentCliProxy: {
          ...DEFAULT_AGENT_CLI_PROXY_SETTINGS,
          mode: "manual",
          url: "https://proxy.tailnet.ts.net",
          token: "bearer-secret",
          instanceBindings: {
            [ProviderInstanceId.make("claude-work")]: "claude-work",
          },
        },
      },
      onRequest: ({ method, url }) => {
        if (method === "GET" && url.endsWith("/v1/status")) {
          statusCalls++;
          return {
            status: 200,
            body: {
              time: "2026-12-11T00:00:00Z",
              providers: [
                { provider: "claude", type: "claude", mode: "setup_token", healthy: true },
              ],
            },
          };
        }
        if (method === "POST" && url.includes("/v1/lease/")) {
          leaseCalls++;
          return {
            status: 200,
            body: {
              provider: "claude",
              env: { CLAUDE_CODE_OAUTH_TOKEN: "tok-1" },
              unset_env: ["ANTHROPIC_API_KEY"],
              issued_at: "2026-12-11T00:00:00Z",
            },
          };
        }
        return { status: 404, body: { error: "not found" } };
      },
    });

    return Effect.gen(function* () {
      const proxy = yield* AgentCliProxy.AgentCliProxy;
      const status = yield* proxy.getStatus();
      expect(status.state).toBe("connected");
      expect(status.providers).toHaveLength(1);

      const claudeBinding = yield* proxy.resolveBinding(
        ProviderInstanceId.make("claudeAgent"),
        ProviderDriverKind.make("claudeAgent"),
      );
      expect(claudeBinding?.brokerProvider).toBe("claude");

      // Broker does not advertise codex, so default codex stays local.
      const codexBinding = yield* proxy.resolveBinding(
        ProviderInstanceId.make("codex"),
        ProviderDriverKind.make("codex"),
      );
      expect(codexBinding).toBeUndefined();

      // Explicit per-instance override routes custom instance.
      const workBinding = yield* proxy.resolveBinding(
        ProviderInstanceId.make("claude-work"),
        ProviderDriverKind.make("claudeAgent"),
      );
      expect(workBinding?.brokerProvider).toBe("claude-work");

      // Lease is cached across calls until forceRefresh.
      const lease1 = yield* proxy.acquireLease("claude");
      const lease2 = yield* proxy.acquireLease("claude");
      expect(lease1.env?.CLAUDE_CODE_OAUTH_TOKEN).toBe("tok-1");
      expect(lease2.env?.CLAUDE_CODE_OAUTH_TOKEN).toBe("tok-1");
      expect(statusCalls).toBe(1);
      expect(leaseCalls).toBe(1);

      yield* proxy.acquireLease("claude", { forceRefresh: true });
      expect(leaseCalls).toBe(2);
    }).pipe(Effect.provide(layer));
  });
});
