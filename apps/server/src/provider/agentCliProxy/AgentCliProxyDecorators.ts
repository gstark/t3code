import { ProviderInstanceId } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import * as ServerConfig from "../../config.ts";
import * as ClaudeAdapterV2 from "../../orchestration-v2/Adapters/ClaudeAdapterV2.ts";
import * as CodexAdapterV2 from "../../orchestration-v2/Adapters/CodexAdapterV2.ts";
import * as AgentCliProxy from "./AgentCliProxy.ts";
import { applyLeaseEnvironment, materializeLeaseFiles } from "./AgentCliProxyFiles.ts";
import { AGENT_CLI_PROXY_INSTANCE_MARKER_ENV } from "./withAgentCliProxy.ts";

const decodeInstanceId = Schema.decodeUnknownOption(ProviderInstanceId);

/**
 * Decorates ClaudeAgentSdkQueryRunner so each new SDK query receives a fresh
 * (cached) lease from AgentCliProxy without editing ClaudeAdapterV2.ts.
 */
export const layerDecoratedClaudeQueryRunner = Layer.effect(
  ClaudeAdapterV2.ClaudeAgentSdkQueryRunner,
  Effect.gen(function* () {
    const inner = yield* ClaudeAdapterV2.ClaudeAgentSdkQueryRunner;
    const proxyOption = yield* Effect.serviceOption(AgentCliProxy.AgentCliProxy);
    if (Option.isNone(proxyOption)) return inner;

    const proxy = proxyOption.value;
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const { stateDir } = yield* ServerConfig.ServerConfig;
    const platform = yield* HostProcess.Platform;

    return {
      ...inner,
      open: Effect.fn("AgentCliProxyDecorators.claudeOpen")(function* (input) {
        const baseEnv = input.options.env;
        const marker = baseEnv?.[AGENT_CLI_PROXY_INSTANCE_MARKER_ENV];
        const instanceId = marker ? decodeInstanceId(marker) : Option.none();
        if (Option.isNone(instanceId)) {
          return yield* inner.open(input);
        }

        const binding = yield* proxy.getActiveBinding(instanceId.value);
        if (binding === undefined) {
          return yield* inner.open(input);
        }

        const lease = yield* proxy.acquireLease(binding.brokerProvider).pipe(Effect.result);
        const cleanedEnv: NodeJS.ProcessEnv = { ...baseEnv };
        delete cleanedEnv[AGENT_CLI_PROXY_INSTANCE_MARKER_ENV];

        if (lease._tag === "Failure") {
          yield* Effect.logWarning("Agent CLI Proxy lease refresh failed before Claude launch", {
            instanceId: instanceId.value,
            brokerProvider: binding.brokerProvider,
            reason: lease.failure.reason,
          });
          return yield* inner.open({
            ...input,
            options: { ...input.options, env: cleanedEnv },
          });
        }

        const ephemeralDir = path.join(stateDir, "agent-cli-proxy", instanceId.value);
        const filePaths = yield* materializeLeaseFiles({
          lease: lease.success,
          ephemeralDir,
          origin: binding.origin,
        }).pipe(
          Effect.provideService(FileSystem.FileSystem, fs),
          Effect.provideService(Path.Path, path),
          Effect.orElseSucceed(() => new Map<string, string>()),
        );

        const nextEnv = applyLeaseEnvironment({
          baseEnv: cleanedEnv,
          lease: lease.success,
          filePaths,
          platform,
        });
        return yield* inner.open({
          ...input,
          options: { ...input.options, env: nextEnv },
        });
      }),
    };
  }),
);

/**
 * Decorates CodexAppServerClientFactory so each new app-server process gets a fresh
 * (cached) lease materialized into its proxy shadow home before launch.
 */
export const layerDecoratedCodexAppServerClientFactory = Layer.effect(
  CodexAdapterV2.CodexAppServerClientFactory,
  Effect.gen(function* () {
    const inner = yield* CodexAdapterV2.CodexAppServerClientFactory;
    const proxyOption = yield* Effect.serviceOption(AgentCliProxy.AgentCliProxy);
    if (Option.isNone(proxyOption)) return inner;

    const proxy = proxyOption.value;
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const { stateDir } = yield* ServerConfig.ServerConfig;
    const platform = yield* HostProcess.Platform;

    return {
      ...inner,
      open: Effect.fn("AgentCliProxyDecorators.codexOpen")(function* (input) {
        const binding = yield* proxy.getActiveBinding(input.instanceId);
        if (binding === undefined) {
          return yield* inner.open(input);
        }

        const lease = yield* proxy.acquireLease(binding.brokerProvider).pipe(Effect.result);
        if (lease._tag === "Failure") {
          yield* Effect.logWarning("Agent CLI Proxy lease refresh failed before Codex launch", {
            instanceId: input.instanceId,
            brokerProvider: binding.brokerProvider,
            reason: lease.failure.reason,
          });
          return yield* inner.open(input);
        }

        const ephemeralDir = path.join(stateDir, "agent-cli-proxy", input.instanceId);
        const filePaths = yield* materializeLeaseFiles({
          lease: lease.success,
          ...(binding.codexShadowHomePath ? { codexHomePath: binding.codexShadowHomePath } : {}),
          ephemeralDir,
          origin: binding.origin,
        }).pipe(
          Effect.provideService(FileSystem.FileSystem, fs),
          Effect.provideService(Path.Path, path),
          Effect.orElseSucceed(() => new Map<string, string>()),
        );

        const nextEnv = applyLeaseEnvironment({
          baseEnv: input.environment,
          lease: lease.success,
          filePaths,
          platform,
        });
        return yield* inner.open({
          ...input,
          environment: nextEnv,
        });
      }),
    };
  }),
);
