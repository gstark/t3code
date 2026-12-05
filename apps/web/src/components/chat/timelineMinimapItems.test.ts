import { describe, expect, it } from "vite-plus/test";
import { EnvironmentId, MessageId, ThreadId } from "@t3tools/contracts";
import { serializeAssistantCitation } from "@t3tools/shared/assistantCitations";
import {
  formatComposerContextReference,
  toComposerContextId,
} from "@t3tools/shared/composerContextReferences";

import { deriveTimelineMinimapItems, resolveTimelineMinimapPreview } from "./timelineMinimapItems";

describe("deriveTimelineMinimapItems", () => {
  it("marks the turn whose rows hold a finished compaction", () => {
    const at = "2026-10-01T00:00:00Z";
    const user = (id: string) =>
      ({
        kind: "message",
        id,
        createdAt: at,
        showAssistantMeta: false,
        showAssistantTimestamp: false,
        showAssistantCopyButton: false,
        assistantCopyStreaming: false,
        message: {
          id: MessageId.make(id),
          role: "user",
          text: id,
          runId: null,
          streaming: false,
          createdAt: at,
          updatedAt: at,
        },
      }) as const;
    const compaction = (id: string, extra: object) =>
      ({
        kind: "context-compaction",
        id,
        createdAt: at,
        label: "Context compacted 120k → 30k tokens",
        tokenCounts: { before: "120k", after: "30k" },
        active: false,
        ...extra,
      }) as const;
    const items = deriveTimelineMinimapItems([
      user("first"),
      compaction("auto", { title: "Auto-compacted" }),
      user("second"),
      compaction("running", { active: true, label: "Compacting context", tokenCounts: null }),
      user("third"),
      compaction("failed", {
        label: "Context compaction failed",
        tokenCounts: null,
        failed: true,
        failure: "quota",
      }),
    ]);
    expect(items.map((item) => item.compaction)).toEqual([
      { label: "Auto-compacted 120k → 30k tokens", failed: false },
      null,
      { label: "Context compaction failed: quota", failed: true },
    ]);
  });
});

describe("resolveTimelineMinimapPreview", () => {
  it("previews a quote, a context chip and a file link in the user's message as their text", () => {
    const quote = serializeAssistantCitation({
      version: 1,
      environmentId: EnvironmentId.make("env-1"),
      threadId: ThreadId.make("thread-1"),
      messageId: MessageId.make("assistant-1"),
      text: "The cache misses on a cold start.",
      start: 0,
      end: 33,
      prefix: "",
      suffix: "",
    });
    const file = formatComposerContextReference({
      kind: "file",
      contextId: toComposerContextId("readme"),
      label: "README.md",
    });
    const preview = resolveTimelineMinimapPreview({
      id: "turn-1",
      rowIndex: 0,
      createdAt: "2026-01-01T00:00:00.000Z",
      runId: null,
      compaction: null,
      userText: `${quote}\nWhere do ${file} and [math.ts](src/math.ts) cover this?`,
      assistantText: null,
    });
    expect(preview?.userText).toBe(
      "The cache misses on a cold start. Where do README.md and math.ts cover this?",
    );
  });
});
