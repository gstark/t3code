import { type VcsStatusResult } from "@t3tools/contracts";
import { resolveAutoFeatureBranchName } from "@t3tools/shared/git";
import { assert, describe, it } from "vite-plus/test";
import {
  buildMenuItems,
  requiresDefaultBranchConfirmation,
  resolveLiveThreadBranchUpdate,
  resolveQuickAction,
  getMenuActionDisabledReason,
} from "./GitActionsControl.logic";

function status(overrides: Partial<VcsStatusResult> = {}): VcsStatusResult {
  return {
    isRepo: true,
    hasPrimaryRemote: true,
    isDefaultRef: false,
    refName: "feature/test",
    hasWorkingTreeChanges: false,
    workingTree: {
      files: [],
      insertions: 0,
      deletions: 0,
    },
    hasUpstream: true,
    aheadCount: 0,
    behindCount: 0,
    pr: null,
    ...overrides,
  };
}

function pushDisabledReason(gitStatus: VcsStatusResult): string | null {
  const item = buildMenuItems(gitStatus, false).find((menuItem) => menuItem.id === "push");
  assert.isDefined(item);
  return getMenuActionDisabledReason({ item, gitStatus, isBusy: false, hasPrimaryRemote: true });
}

describe("when: ref is clean, ahead, and has an open PR", () => {
  it("resolveQuickAction prefers push", () => {
    const quick = resolveQuickAction(
      status({
        aheadCount: 3,
        pr: {
          number: 13,
          title: "Open PR",
          url: "https://example.com/pr/13",
          baseRef: "main",
          headRef: "feature/test",
          state: "open",
        },
      }),
      false,
    );
    assert.deepInclude(quick, { kind: "run_action", action: "push", label: "Push" });
  });
});

describe("when: ref is clean, up to date, and has no open PR", () => {
  it("enables create PR when synced with upstream but ahead of default, even with local changes", () => {
    const syncedFeature = status({
      aheadCount: 0,
      behindCount: 0,
      aheadOfDefaultCount: 1,
      pr: null,
    });

    const quick = resolveQuickAction(syncedFeature, false);
    assert.deepInclude(quick, {
      label: "Create PR",
      disabled: false,
      kind: "run_action",
      action: "create_pr",
    });

    const items = buildMenuItems(syncedFeature, false);
    assert.equal(items.find((item) => item.id === "pr")?.disabled, false);

    const dirtyFeature = { ...syncedFeature, hasWorkingTreeChanges: true };
    assert.equal(
      buildMenuItems(dirtyFeature, false).find((item) => item.id === "pr")?.disabled,
      false,
    );
    assert.equal(pushDisabledReason(dirtyFeature), "No local commits to push.");
  });
});

describe("when: on default ref without open PR", () => {
  it("resolveQuickAction returns commit and push when local changes exist", () => {
    const quick = resolveQuickAction(
      status({ refName: "main", hasWorkingTreeChanges: true }),
      false,
      true,
    );
    assert.deepInclude(quick, {
      kind: "run_action",
      action: "commit_push",
      label: "Commit & push",
      disabled: false,
    });
  });
});

describe("when: local changes are behind upstream", () => {
  it("keeps the commit action available without pushing, with or without an open PR", () => {
    const behind = status({ hasWorkingTreeChanges: true, behindCount: 2 });
    const commit = {
      label: "Commit",
      disabled: false,
      kind: "run_action",
      action: "commit",
    } as const;
    assert.deepEqual(resolveQuickAction(behind, false), commit);
    assert.equal(
      pushDisabledReason({ ...behind, aheadCount: 1 }),
      "Branch is behind upstream. Pull/rebase before pushing.",
    );
    assert.deepEqual(
      resolveQuickAction(
        {
          ...behind,
          pr: {
            number: 13,
            title: "Open PR",
            url: "https://example.com/pr/13",
            baseRef: "main",
            headRef: "feature/test",
            state: "open",
          },
        },
        false,
      ),
      commit,
    );
  });
});

describe("when: ref has no upstream configured", () => {
  it("resolveQuickAction runs push and create PR when no upstream and commits are ahead", () => {
    const quick = resolveQuickAction(
      status({
        hasUpstream: false,
        aheadCount: 2,
        pr: null,
      }),
      false,
    );
    assert.deepInclude(quick, {
      kind: "run_action",
      action: "create_pr",
      label: "Push & create PR",
      disabled: false,
    });
  });

  it("resolveQuickAction publishes when no origin remote exists", () => {
    const quick = resolveQuickAction(
      status({
        hasUpstream: false,
        aheadCount: 2,
        pr: null,
      }),
      false,
      false,
      false,
    );
    assert.deepEqual(quick, {
      kind: "open_publish",
      label: "Publish repository",
      disabled: false,
    });
  });
});

describe("requiresDefaultBranchConfirmation", () => {
  it("requires confirmation for push actions on default ref", () => {
    assert.isFalse(requiresDefaultBranchConfirmation("commit", true));
    assert.isTrue(requiresDefaultBranchConfirmation("push", true));
    assert.isTrue(requiresDefaultBranchConfirmation("create_pr", true));
    assert.isTrue(requiresDefaultBranchConfirmation("commit_push", true));
    assert.isTrue(requiresDefaultBranchConfirmation("commit_push_pr", true));
    assert.isFalse(requiresDefaultBranchConfirmation("commit_push", false));
    assert.isFalse(requiresDefaultBranchConfirmation("push", false));
  });
});

describe("resolveLiveThreadBranchUpdate", () => {
  it("returns a branch update when live git status differs from stored thread metadata", () => {
    const update = resolveLiveThreadBranchUpdate({
      threadBranch: "feature/old-ref",
      gitStatus: status({ refName: "effect-atom" }),
    });

    assert.deepEqual(update, {
      branch: "effect-atom",
    });
  });
});

describe("resolveAutoFeatureBranchName", () => {
  it("increments suffix when the preferred ref name already exists", () => {
    const ref = resolveAutoFeatureBranchName(
      ["main", "feature/fix-toast-copy", "feature/fix-toast-copy-2"],
      "fix toast copy",
    );
    assert.equal(ref, "feature/fix-toast-copy-3");
  });
});

describe("when: ref has diverged from upstream", () => {
  it("resolveQuickAction rebases and pushes", () => {
    const quick = resolveQuickAction(status({ aheadCount: 2, behindCount: 1 }), false);
    assert.deepEqual(quick, {
      label: "Rebase & push",
      disabled: false,
      kind: "run_action",
      action: "push",
    });
  });
});

describe("when: the project prefers commit & push without a PR", () => {
  it("resolveQuickAction commits and pushes local changes", () => {
    const quick = resolveQuickAction(
      status({ hasWorkingTreeChanges: true }),
      false,
      false,
      true,
      "commit_push",
    );
    assert.deepInclude(quick, {
      kind: "run_action",
      action: "commit_push",
      label: "Commit & push",
    });
  });

  it("resolveQuickAction pushes ahead commits without creating a PR", () => {
    const quick = resolveQuickAction(status({ aheadCount: 2 }), false, false, true, "commit_push");
    assert.deepInclude(quick, { kind: "run_action", action: "push", label: "Push" });
  });

  it("resolveQuickAction does not suggest a PR for a synced branch", () => {
    const quick = resolveQuickAction(
      status({ aheadOfDefaultCount: 2 }),
      false,
      false,
      true,
      "commit_push",
    );
    assert.deepInclude(quick, { kind: "show_hint", disabled: true });
  });

  it("buildMenuItems offers commit, push & PR to switch back", () => {
    const items = buildMenuItems(
      status({ hasWorkingTreeChanges: true }),
      false,
      true,
      false,
      "commit_push",
    );
    assert.deepEqual(
      items.map((item) => item.id),
      ["commit", "commit_push_pr", "push", "pr"],
    );
    assert.deepInclude(items[1], {
      label: "Commit, push & PR",
      dialogAction: "commit_push_pr",
      disabled: false,
    });
  });

  it("buildMenuItems offers commit & push when no preference is set", () => {
    const items = buildMenuItems(status({ hasWorkingTreeChanges: true }), false);
    assert.deepInclude(items[1], {
      id: "commit_push",
      label: "Commit & push",
      dialogAction: "commit_push",
      disabled: false,
    });
  });

  it("buildMenuItems omits the commit & push item on the default ref", () => {
    const items = buildMenuItems(
      status({ hasWorkingTreeChanges: true, isDefaultRef: true }),
      false,
      true,
      true,
    );
    assert.notInclude(
      items.map((item) => item.id),
      "commit_push",
    );
  });
});

describe("when: the project prefers commit only", () => {
  it("resolveQuickAction commits local changes without pushing", () => {
    const quick = resolveQuickAction(
      status({ hasWorkingTreeChanges: true }),
      false,
      false,
      true,
      "commit",
    );
    assert.deepInclude(quick, { kind: "run_action", action: "commit", label: "Commit" });
  });

  it("resolveQuickAction commits on the default ref", () => {
    const quick = resolveQuickAction(
      status({ hasWorkingTreeChanges: true, isDefaultRef: true }),
      false,
      true,
      true,
      "commit",
    );
    assert.deepInclude(quick, { kind: "run_action", action: "commit", label: "Commit" });
  });

  it("resolveQuickAction pushes ahead commits without creating a PR", () => {
    const quick = resolveQuickAction(status({ aheadCount: 2 }), false, false, true, "commit");
    assert.deepInclude(quick, { kind: "run_action", action: "push", label: "Push" });
  });

  it("buildMenuItems offers both push paths to switch away", () => {
    const items = buildMenuItems(
      status({ hasWorkingTreeChanges: true }),
      false,
      true,
      false,
      "commit",
    );
    assert.deepEqual(
      items.map((item) => item.id),
      ["commit", "commit_push", "commit_push_pr", "push", "pr"],
    );
  });

  it("buildMenuItems offers only commit & push on the default ref", () => {
    const items = buildMenuItems(
      status({ hasWorkingTreeChanges: true, isDefaultRef: true }),
      false,
      true,
      true,
      "commit",
    );
    assert.deepEqual(
      items.map((item) => item.id),
      ["commit", "commit_push", "push", "pr"],
    );
  });
});

describe("when: the thread is in a worktree", () => {
  it("resolveQuickAction lands local changes by default", () => {
    const quick = resolveQuickAction(
      status({ hasWorkingTreeChanges: true }),
      false,
      false,
      true,
      null,
      true,
    );
    assert.deepInclude(quick, { kind: "run_action", action: "land", label: "Land worktree" });
  });

  it("resolveQuickAction lands already-committed work", () => {
    const quick = resolveQuickAction(status({ aheadCount: 2 }), false, false, true, null, true);
    assert.deepInclude(quick, { kind: "run_action", action: "land" });
  });

  it("resolveQuickAction offers cleanup when there is nothing to land", () => {
    const quick = resolveQuickAction(
      status({ aheadCount: 0, aheadOfDefaultCount: 0 }),
      false,
      false,
      true,
      null,
      true,
    );
    assert.deepInclude(quick, { kind: "run_action", action: "land", label: "Cleanup worktree" });
  });

  it("buildMenuItems offers an enabled cleanup when there is nothing to land", () => {
    const items = buildMenuItems(
      status({ aheadCount: 0, aheadOfDefaultCount: 0 }),
      false,
      true,
      false,
      "commit_push",
      true,
    );
    assert.deepInclude(
      items.find((item) => item.id === "land"),
      { label: "Cleanup worktree", disabled: false },
    );
  });

  it("resolveQuickAction follows a chosen PR path instead of landing", () => {
    const quick = resolveQuickAction(
      status({ hasWorkingTreeChanges: true }),
      false,
      false,
      true,
      "commit_push_pr",
      true,
    );
    assert.deepInclude(quick, { kind: "run_action", action: "commit_push_pr" });
  });

  it("buildMenuItems offers landing when another path is preferred", () => {
    const items = buildMenuItems(
      status({ hasWorkingTreeChanges: true }),
      false,
      true,
      false,
      "commit_push",
      true,
    );
    assert.deepEqual(
      items.map((item) => item.id),
      ["commit", "commit_push_pr", "land", "push", "pr"],
    );
  });

  it("buildMenuItems offers both push paths while landing is the default", () => {
    const items = buildMenuItems(
      status({ hasWorkingTreeChanges: true }),
      false,
      true,
      false,
      null,
      true,
    );
    assert.deepEqual(
      items.map((item) => item.id),
      ["commit", "commit_push", "commit_push_pr", "push", "pr"],
    );
  });
});
