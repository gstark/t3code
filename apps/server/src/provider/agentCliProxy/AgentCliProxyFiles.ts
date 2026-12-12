import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import { stripAgentCliProxyEnv } from "./AgentCliProxyConfig.ts";
import {
  AgentCliProxyError,
  type BrokerLeaseFile,
  type BrokerLeaseResponse,
} from "./AgentCliProxySchema.ts";

export function isSafeLeaseFileName(name: string): boolean {
  if (!name || name === "." || name === "..") return false;
  return !name.includes("/") && !name.includes("\\") && !name.includes("\0");
}

/** Writes atomically with 0600 permissions, skipping no-op writes so file watchers stay quiet. */
const writeLeaseFileIfChanged = Effect.fn("AgentCliProxyFiles.writeLeaseFileIfChanged")(
  function* (input: {
    readonly filePath: string;
    readonly content: string;
    readonly provider: string;
    readonly origin?: string;
  }) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const existing = yield* fs
      .readFileString(input.filePath)
      .pipe(Effect.orElseSucceed(() => undefined));
    if (existing === input.content) return false;
    yield* fs.makeDirectory(path.dirname(input.filePath), { recursive: true, mode: 0o700 }).pipe(
      Effect.flatMap(() =>
        writeFileStringAtomically({ filePath: input.filePath, contents: input.content }),
      ),
      Effect.mapError(
        (cause) =>
          new AgentCliProxyError({
            reason: "fileMaterialization",
            provider: input.provider,
            ...(input.origin ? { origin: input.origin } : {}),
            cause,
          }),
      ),
    );
    return true;
  },
);

export const materializeLeaseFiles = Effect.fn("AgentCliProxyFiles.materialize")(function* (input: {
  readonly lease: BrokerLeaseResponse;
  readonly codexHomePath?: string;
  readonly antigravityAcpDir?: string;
  readonly ephemeralDir: string;
  readonly origin?: string;
}): Effect.fn.Return<
  ReadonlyMap<string, string>,
  AgentCliProxyError,
  FileSystem.FileSystem | Path.Path
> {
  const path = yield* Path.Path;
  const materialized = new Map<string, string>();
  const files: ReadonlyArray<BrokerLeaseFile> = input.lease.files ?? [];
  for (const file of files) {
    if (!isSafeLeaseFileName(file.name)) {
      return yield* new AgentCliProxyError({
        reason: "invalidResponse",
        provider: input.lease.provider,
        ...(input.origin ? { origin: input.origin } : {}),
      });
    }
    let destination: string | undefined;
    if (file.target === "codex_auth") {
      if (!input.codexHomePath) continue;
      destination = path.join(input.codexHomePath, file.name);
    } else if (file.target === "antigravity_auth") {
      if (!input.antigravityAcpDir) continue;
      destination = path.join(input.antigravityAcpDir, file.name);
    } else if (file.target === "ephemeral") {
      destination = path.join(input.ephemeralDir, file.name);
    } else {
      continue;
    }
    yield* writeLeaseFileIfChanged({
      filePath: destination,
      content: file.content,
      provider: input.lease.provider,
      ...(input.origin ? { origin: input.origin } : {}),
    });
    materialized.set(file.name, destination);
  }
  return materialized;
});

function expandFilePlaceholders(value: string, filePaths: ReadonlyMap<string, string>): string {
  let result = value;
  for (const [name, absolutePath] of filePaths) {
    result = result.replaceAll(`{{file:${name}}}`, absolutePath);
  }
  return result;
}

export function applyLeaseEnvironment(input: {
  readonly baseEnv: NodeJS.ProcessEnv;
  readonly lease: BrokerLeaseResponse;
  readonly filePaths?: ReadonlyMap<string, string>;
  readonly platform: NodeJS.Platform;
}): NodeJS.ProcessEnv {
  const next = stripAgentCliProxyEnv(input.baseEnv, input.platform);
  const filePaths = input.filePaths ?? new Map<string, string>();
  const unsetNames = new Set(
    (input.lease.unset_env ?? []).map((name) =>
      input.platform === "win32" ? name.toUpperCase() : name,
    ),
  );
  for (const key of Object.keys(next)) {
    const comparable = input.platform === "win32" ? key.toUpperCase() : key;
    if (unsetNames.has(comparable)) {
      delete next[key];
    }
  }
  for (const [rawKey, rawValue] of Object.entries(input.lease.env ?? {})) {
    const key = input.platform === "win32" ? rawKey.toUpperCase() : rawKey;
    if (input.platform === "win32") {
      for (const existing of Object.keys(next)) {
        if (existing.toUpperCase() === key) delete next[existing];
      }
    }
    next[key] = expandFilePlaceholders(rawValue, filePaths);
  }
  return next;
}
