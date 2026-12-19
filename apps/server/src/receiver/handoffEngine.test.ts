// oxlint-disable effecttsgo/node-builtin-import -- temp filesystem fixtures for unit tests
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { afterEach, describe, expect, it } from "@effect/vitest";
import { extractHandoffFromComment, validateAutodevHandoff } from "./handoffContract.ts";
import {
  HandoffStateMachineEngine,
  MAX_REWORK_BEFORE_CIRCUIT_BREAK,
  type HandoffEngineDeps,
} from "./handoffEngine.ts";
import { resolveMaxConcurrency, resolveTodoWatermark } from "./ReceiverService.ts";
import type { LinearIssueWithComments } from "./linearClient.ts";
import { normalizeGitLabWebhook, normalizeLinearWebhook } from "./matcher.ts";

const tmpDirs: Array<string> = [];

const makeTempDir = (): string => {
  const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-handoff-test-"));
  tmpDirs.push(dir);
  return dir;
};

afterEach(() => {
  while (tmpDirs.length > 0) {
    const dir = tmpDirs.pop()!;
    NodeFS.rmSync(dir, { recursive: true, force: true });
  }
});

const makeIssueInfo = (
  overrides?: Partial<LinearIssueWithComments["issue"]>,
  comments: LinearIssueWithComments["comments"] = [],
): LinearIssueWithComments => ({
  issue: {
    id: "issue-uuid-1",
    identifier: "UNITY-101",
    title: "实现商店刷新功能",
    description: "测试工单",
    url: "https://linear.app/team/issue/UNITY-101",
    teamKey: "UNITY",
    teamId: "team-unity",
    stateName: "In Progress",
    stateType: "started",
    labels: ["!game-feature", "!plan"],
    projectId: "proj-1",
    projectMilestoneId: "ms-1",
    priority: 2,
    ...overrides,
  },
  comments,
  stateIds: {
    Backlog: "st-backlog",
    Todo: "st-todo",
    "In Progress": "st-ip",
    Blocked: "st-blocked",
    Done: "st-done",
  },
  labelIds: {},
  archived: false,
});

describe("autodev-handoff v1 contract validation", () => {
  it("rejects direct_implement on parent deliver types (!gameplay / !game-system)", () => {
    const res = validateAutodevHandoff(
      {
        schema_version: "1.0",
        handoff_id: "h-1",
        issue_key: "UNITY-101",
        stage: "!plan",
        session_id: "sess-1",
        outcome: "direct_implement",
        summary: "尝试直接实施",
        payload: {},
      },
      { issueDeliverTypes: ["!game-system", "!plan"], issueKey: "UNITY-101" },
    );
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.errors.some((e) => e.includes("parent deliver type"))).toBe(true);
    }
  });

  it("rejects duplicate stable_key, self/parent dependencies, and DAG cycles in subtasks", () => {
    const res = validateAutodevHandoff(
      {
        schema_version: "1.0",
        handoff_id: "h-2",
        issue_key: "UNITY-101",
        stage: "!plan",
        session_id: "sess-1",
        outcome: "split",
        summary: "拆单成环测试",
        payload: {
          subtasks: [
            {
              stable_key: "task-a",
              title: "子单 A",
              description: "描述 A",
              deliver_type: "!game-feature",
              depends_on: ["task-b"],
            },
            {
              stable_key: "task-b",
              title: "子单 B",
              description: "描述 B",
              deliver_type: "!game-config",
              depends_on: ["task-a", "UNITY-101"],
            },
          ],
        },
      },
      { issueDeliverTypes: ["!game-system", "!plan"], issueKey: "UNITY-101" },
    );
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.errors.some((e) => e.includes("parent issue"))).toBe(true);
      expect(res.errors.some((e) => e.includes("cycle detected"))).toBe(true);
    }
  });

  it("extracts the latest autodev-handoff fenced block from comments", () => {
    const body = [
      "普通说明文本",
      "```autodev-handoff",
      JSON.stringify({ schema_version: "1.0", handoff_id: "old" }),
      "```",
      "更新版：",
      "```autodev-handoff",
      JSON.stringify({ schema_version: "1.0", handoff_id: "latest" }),
      "```",
    ].join("\n");
    const extracted = extractHandoffFromComment(body);
    expect(extracted.found).toBe(true);
    if (extracted.found && extracted.ok) {
      expect((extracted.raw as { handoff_id: string }).handoff_id).toBe("latest");
    }
  });
});

describe("HandoffStateMachineEngine deterministic transitions", () => {
  it("routes !plan direct_implement -> !implement with delegateId and deduplicates handoff_id", async () => {
    const dir = makeTempDir();
    NodeFS.writeFileSync(
      NodePath.join(dir, "delegates.yaml"),
      [
        "agents:",
        "  codex-local: delegate-codex-local",
        "  codex-art: delegate-codex-art",
        "routes:",
        "  - deliver_type: '!game-asset'",
        "    stage: '!implement'",
        "    agent: codex-art",
        "  - stage: '!implement'",
        "    agent: codex-local",
      ].join("\n"),
      "utf8",
    );

    const updates: Array<Record<string, unknown>> = [];
    const comments: Array<string> = [];
    const deps: Partial<HandoffEngineDeps> = {
      fetchIssue: async () => makeIssueInfo({ labels: ["!game-asset", "!plan"] }),
      updateIssue: async (_auth, _id, ops) => {
        updates.push(ops as Record<string, unknown>);
        return true;
      },
      commentIssue: async (_auth, _id, body) => {
        comments.push(body);
        return true;
      },
      nowMs: () => 1_700_000_000_000,
    };

    const engine = new HandoffStateMachineEngine({ automationsDir: dir, deps });
    const handoff = {
      schema_version: "1.0",
      handoff_id: "uuid-plan-1",
      issue_key: "UNITY-101",
      stage: "!plan",
      session_id: "sess-1",
      outcome: "direct_implement",
      summary: "单会话可直接交付资源",
      payload: {},
    };

    const first = await engine.submitHandoff({
      rawHandoff: handoff,
      linearAuth: "lin_test",
      writeComment: true,
    });
    expect(first.ok).toBe(true);
    expect(first.action).toBe("plan_to_implement");
    expect(first.nextStage).toBe("!implement");
    expect(first.delegateId).toBe("delegate-codex-art");
    expect(updates).toHaveLength(1);
    expect(comments).toHaveLength(1);

    // Duplicate handoff_id must be skipped idempotently
    const second = await engine.submitHandoff({
      rawHandoff: handoff,
      linearAuth: "lin_test",
      writeComment: true,
    });
    expect(second.ok).toBe(true);
    expect(second.duplicate).toBe(true);
    expect(updates).toHaveLength(1);
    expect(comments).toHaveLength(1);
  });

  it("holds !plan split at !plan-gate when confirmation required, then materializes subtasks & blocks relations on confirmSplit", async () => {
    const dir = makeTempDir();
    const createdIssues: Array<{ title: string; stateName: string; parentId?: string }> = [];
    const relations: Array<{ issueId: string; relatedIssueId: string; type: string }> = [];
    const dingtalkCalls: Array<string> = [];
    let seq = 0;

    const deps: Partial<HandoffEngineDeps> = {
      fetchIssue: async () => makeIssueInfo({ labels: ["!game-system", "!plan"] }),
      updateIssue: async () => true,
      commentIssue: async () => true,
      createIssue: async (_auth, params) => {
        seq += 1;
        createdIssues.push({
          title: params.title,
          stateName: params.stateName,
          ...(params.parentId ? { parentId: params.parentId } : {}),
        });
        return {
          id: `child-id-${seq}`,
          identifier: `UNITY-${200 + seq}`,
          url: `https://linear.app/team/issue/UNITY-${200 + seq}`,
        };
      },
      createRelation: async (_auth, params) => {
        relations.push(params);
        return true;
      },
      notifyDingTalk: async (_url, title) => {
        dingtalkCalls.push(title);
      },
      nowMs: () => 1_700_000_000_000,
    };

    const engine = new HandoffStateMachineEngine({ automationsDir: dir, deps });
    const res = await engine.submitHandoff({
      rawHandoff: {
        schema_version: "1.0",
        handoff_id: "uuid-split-1",
        issue_key: "UNITY-101",
        stage: "!plan",
        session_id: "sess-1",
        outcome: "split",
        summary: "拆成配表 + 逻辑两单",
        payload: {
          requires_human_confirmation: true,
          subtasks: [
            {
              stable_key: "shop-config",
              title: "商店配表定义",
              description: "新增商店刷新配表",
              deliver_type: "!game-config",
            },
            {
              stable_key: "shop-logic",
              title: "商店刷新逻辑",
              description: "实现刷新按钮与扣费逻辑",
              deliver_type: "!game-feature",
              depends_on: ["shop-config"],
            },
          ],
        },
      },
      linearAuth: "lin_test",
      dingtalkWebhookUrl: "https://oapi.dingtalk.com/test",
      writeComment: true,
    });

    expect(res.ok).toBe(true);
    expect(res.action).toBe("plan_waiting_split_confirmation");
    expect(res.nextStage).toBe("!plan-gate");
    expect(createdIssues).toHaveLength(0);
    expect(dingtalkCalls).toHaveLength(1);

    const confirmed = await engine.confirmSplit({
      issueKey: "UNITY-101",
      linearAuth: "lin_test",
    });
    expect(confirmed.ok).toBe(true);
    expect(confirmed.action).toBe("plan_split_confirmed");
    expect(createdIssues).toHaveLength(2);
    expect(createdIssues[0]?.stateName).toBe("Todo");
    expect(createdIssues[1]?.stateName).toBe("Backlog");
    expect(relations).toEqual([
      { issueId: "child-id-1", relatedIssueId: "child-id-2", type: "blocks" },
    ]);
  });

  it("enforces manual acceptance gate on !implement direct_done even if LLM claims human_acceptance_required=false", async () => {
    const dir = makeTempDir();
    const deps: Partial<HandoffEngineDeps> = {
      fetchIssue: async () => makeIssueInfo({ labels: ["!game-feature", "!implement"] }),
      updateIssue: async () => true,
      commentIssue: async () => true,
      notifyDingTalk: async () => undefined,
    };

    const engine = new HandoffStateMachineEngine({ automationsDir: dir, deps });
    const res = await engine.submitHandoff({
      rawHandoff: {
        schema_version: "1.0",
        handoff_id: "uuid-impl-done-1",
        issue_key: "UNITY-101",
        stage: "!implement",
        session_id: "sess-1",
        outcome: "direct_done",
        summary: "自认为已完成",
        payload: { human_acceptance_required: false },
      },
      linearAuth: "lin_test",
      writeComment: true,
    });

    expect(res.ok).toBe(true);
    expect(res.action).toBe("implement_waiting_manual_acceptance");
    expect(res.nextStage).toBe("!review-gate");
  });

  it("triggers rework circuit breaker after 3 consecutive !review changes_requested", async () => {
    const dir = makeTempDir();
    const dingtalkCalls: Array<string> = [];
    const deps: Partial<HandoffEngineDeps> = {
      fetchIssue: async () => makeIssueInfo({ labels: ["!bug-fix", "!review"] }),
      updateIssue: async () => true,
      commentIssue: async () => true,
      notifyDingTalk: async (_url, title) => {
        dingtalkCalls.push(title);
      },
    };

    const engine = new HandoffStateMachineEngine({ automationsDir: dir, deps });
    for (let i = 1; i <= MAX_REWORK_BEFORE_CIRCUIT_BREAK; i++) {
      const res = await engine.submitHandoff({
        rawHandoff: {
          schema_version: "1.0",
          handoff_id: `uuid-rework-${i}`,
          issue_key: "UNITY-101",
          stage: "!review",
          session_id: `sess-${i}`,
          outcome: "changes_requested",
          summary: `第 ${i} 次评审发现边界问题`,
          payload: { rework_notes: "需要补单测" },
        },
        linearAuth: "lin_test",
        dingtalkWebhookUrl: "https://oapi.dingtalk.com/test",
        writeComment: true,
      });
      if (i < MAX_REWORK_BEFORE_CIRCUIT_BREAK) {
        expect(res.action).toBe("review_changes_requested_to_implement");
        expect(res.nextStage).toBe("!implement");
        expect(res.circuitBroken).toBeUndefined();
      } else {
        expect(res.action).toBe("review_rework_circuit_broken");
        expect(res.nextState).toBe("Blocked");
        expect(res.circuitBroken).toBe(true);
      }
    }
    expect(dingtalkCalls).toHaveLength(1);
  });

  it("merges MR on !review approved, unlocks downstream Todo, and advances parent to !accept", async () => {
    const dir = makeTempDir();
    const updatedCalls: Array<{ id: string; ops: Record<string, unknown> }> = [];
    const deps: Partial<HandoffEngineDeps> = {
      fetchIssue: async () =>
        makeIssueInfo({
          labels: ["!bug-fix", "!review", "!milestone-auto"],
          parentId: "parent-uuid-9",
          parentIdentifier: "UNITY-9",
        }),
      updateIssue: async (_auth, id, ops) => {
        updatedCalls.push({ id, ops: ops as Record<string, unknown> });
        return true;
      },
      commentIssue: async () => true,
      runReviewMerge: async () => ({ ok: true, summary: "Merged MR !12 and moved issue to Done" }),
      moveUnblockedDownstream: async () => ["UNITY-102"],
      checkParentReadyForAcceptance: async () => ({
        ready: true,
        reason: "all_children_terminal",
        parentId: "parent-uuid-9",
        parentIdentifier: "UNITY-9",
        parentTitle: "商店系统父单",
        parentDescription: "",
        parentUrl: "https://linear.app/team/issue/UNITY-9",
        parentStateName: "In Progress",
        parentLabels: ["!game-system"],
      }),
    };

    const engine = new HandoffStateMachineEngine({ automationsDir: dir, deps });
    const res = await engine.submitHandoff({
      rawHandoff: {
        schema_version: "1.0",
        handoff_id: "uuid-approve-1",
        issue_key: "UNITY-101",
        stage: "!review",
        session_id: "sess-rev-1",
        outcome: "approved",
        summary: "评审全部通过",
        payload: {
          mrs: [
            {
              project_path: "autoai/three-wave-td",
              mr_iid: 12,
              head_sha: "a".repeat(40),
            },
          ],
        },
      },
      linearAuth: "lin_test",
      gitlabToken: "glpat-test",
      writeComment: true,
    });

    expect(res.ok).toBe(true);
    expect(res.action).toBe("review_merged_done");
    expect(res.nextState).toBe("Done");
    expect(updatedCalls.some((c) => c.id === "parent-uuid-9")).toBe(true);
    const parentUpdate = updatedCalls.find((c) => c.id === "parent-uuid-9");
    expect(
      (parentUpdate?.ops.addLabels as ReadonlyArray<string> | undefined)?.includes("!accept"),
    ).toBe(true);
  });

  it("recovers missing handoff on run exit fallback by blocking + notifying when no comment handoff exists", async () => {
    const dir = makeTempDir();
    const dingtalkCalls: Array<string> = [];
    const deps: Partial<HandoffEngineDeps> = {
      fetchIssue: async () => makeIssueInfo({ labels: ["!bug-fix", "!implement"] }, []),
      updateIssue: async () => true,
      notifyDingTalk: async (_url, title) => {
        dingtalkCalls.push(title);
      },
    };
    const engine = new HandoffStateMachineEngine({ automationsDir: dir, deps });
    const res = await engine.handleRunExitFallback({
      issueKey: "UNITY-101",
      stage: "!implement",
      sessionId: "thread-99",
      runStartedAtMs: 1_700_000_000_000,
      linearAuth: "lin_test",
      dingtalkWebhookUrl: "https://oapi.dingtalk.com/test",
    });
    expect(res?.action).toBe("missing_handoff_blocked");
    expect(res?.nextState).toBe("Blocked");
    expect(dingtalkCalls).toHaveLength(1);
  });
});

describe("Linear AgentSessionEvent and GitLab review-ready normalization", () => {
  it("normalizes Linear AgentSessionEvent created webhook", () => {
    const events = normalizeLinearWebhook(
      {
        type: "AgentSessionEvent",
        action: "created",
        agentSession: {
          id: "as-123",
          status: "pending",
          appUserId: "delegate-local-1",
          issue: {
            id: "iss-1",
            identifier: "UNITY-55",
            title: "本地执行单",
            labels: [{ name: "!implement" }, { name: "!bug-fix" }],
            state: { name: "Todo", type: "unstarted" },
            team: { key: "UNITY" },
          },
        },
      },
      "deliv-1",
      1000,
    );
    expect(events).toHaveLength(1);
    expect(events[0]?.eventType).toBe("agent_session_created");
    expect(events[0]?.agentSession?.id).toBe("as-123");
    expect(events[0]?.agentSession?.delegateId).toBe("delegate-local-1");
    expect(events[0]?.issue?.identifier).toBe("UNITY-55");
  });

  it("extracts exact 40-char reviewReadySha from GitLab MR note webhook", () => {
    const sha = "0123456789abcdef0123456789abcdef01234567";
    const ev = normalizeGitLabWebhook(
      {
        object_kind: "note",
        project: { path_with_namespace: "autoai/three-wave-td" },
        object_attributes: {
          id: 99,
          note: `review-ready ${sha}`,
        },
        merge_request: {
          iid: 14,
          source_branch: "codex/unity-101-shop",
        },
      },
      "Note Hook",
      1000,
    );
    expect(ev.gitlab?.reviewReadySha).toBe(sha);
    expect(ev.gitlab?.issueKey).toBe("UNITY-101");
  });
});

describe("Concurrency & progression upgrades", () => {
  it("propagates !milestone-auto by default, routes stage by deliver_type, and inherits parent blockers onto leaf tasks", async () => {
    const dir = makeTempDir();
    const createdIssues: Array<{
      readonly title: string;
      readonly stateName: string;
      readonly labelNames: ReadonlyArray<string>;
      readonly delegateId?: string;
    }> = [];
    const relations: Array<{ readonly issueId: string; readonly relatedIssueId: string }> = [];
    const prePlanUnlocked: Array<string> = [];
    const updatedIssues: Array<{
      readonly id: string;
      readonly addLabels?: ReadonlyArray<string>;
      readonly delegateId?: string | null;
    }> = [];
    let seq = 0;

    const deps: Partial<HandoffEngineDeps> = {
      fetchIssue: async () => makeIssueInfo({ labels: ["!game-system", "!plan"] }),
      updateIssue: async (_auth, id, ops) => {
        updatedIssues.push({
          id,
          ...(ops.addLabels ? { addLabels: ops.addLabels } : {}),
          ...(ops.delegateId !== undefined ? { delegateId: ops.delegateId } : {}),
        });
        return true;
      },
      commentIssue: async () => true,
      fetchUnfinishedBlockerIds: async () => ["upstream-hard-blocker"],
      unlockDownstreamForPrePlan: async () => {
        prePlanUnlocked.push("UNITY-101");
        return [{ id: "down-parent-1", identifier: "UNITY-301", labels: ["!game-system"] }];
      },
      createIssue: async (_auth, params) => {
        seq += 1;
        createdIssues.push({
          title: params.title,
          stateName: params.stateName,
          labelNames: params.labelNames,
          ...(params.delegateId ? { delegateId: params.delegateId } : {}),
        });
        return {
          id: `child-id-${seq}`,
          identifier: `UNITY-${200 + seq}`,
          url: `https://linear.app/team/issue/UNITY-${200 + seq}`,
        };
      },
      createRelation: async (_auth, params) => {
        relations.push({ issueId: params.issueId, relatedIssueId: params.relatedIssueId });
        return true;
      },
      notifyDingTalk: async () => undefined,
    };

    const engine = new HandoffStateMachineEngine({ automationsDir: dir, deps });
    const res = await engine.submitHandoff({
      rawHandoff: {
        schema_version: "1.0",
        handoff_id: "uuid-preplan-split-1",
        issue_key: "UNITY-101",
        stage: "!plan",
        session_id: "sess-1",
        outcome: "split",
        summary: "提前拆单并扇出子系统",
        payload: {
          requires_human_confirmation: false,
          subtasks: [
            {
              stable_key: "sub-sys",
              title: "子系统父单",
              description: "可并行规划的子系统",
              deliver_type: "!game-system",
            },
            {
              stable_key: "leaf-feat",
              title: "叶子功能单",
              description: "继承父单硬前置",
              deliver_type: "!game-feature",
            },
            {
              stable_key: "leaf-manual",
              title: "需人工验收单",
              description: "显式要求人工逐单验收",
              deliver_type: "!game-asset",
              requires_manual_acceptance: true,
            },
          ],
        },
      },
      linearAuth: "lin_test",
      writeComment: true,
    });

    expect(res.ok).toBe(true);
    expect(res.action).toBe("plan_split_created");
    expect(createdIssues).toHaveLength(3);

    // Sub-system parent goes directly to Todo with !plan + !milestone-auto + delegateId
    expect(createdIssues[0]?.stateName).toBe("Todo");
    expect(createdIssues[0]?.labelNames).toContain("!plan");
    expect(createdIssues[0]?.labelNames).toContain("!milestone-auto");
    expect(createdIssues[0]?.delegateId).toBeTruthy();

    // Leaf tasks inherit parent's unfinished hard blocker -> Backlog, no premature delegateId
    expect(createdIssues[1]?.stateName).toBe("Backlog");
    expect(createdIssues[1]?.labelNames).toContain("!milestone-auto");
    expect(createdIssues[1]?.delegateId).toBeUndefined();

    // Explicit requires_manual_acceptance opts out of !milestone-auto
    expect(createdIssues[2]?.stateName).toBe("Backlog");
    expect(createdIssues[2]?.labelNames).not.toContain("!milestone-auto");

    // Inherited blocker relations wired to leaf tasks only
    expect(relations).toEqual([
      { issueId: "upstream-hard-blocker", relatedIssueId: "child-id-2" },
      { issueId: "upstream-hard-blocker", relatedIssueId: "child-id-3" },
    ]);

    // Downstream parent unlocked for pre-plan and routed with !plan
    expect(prePlanUnlocked).toEqual(["UNITY-101"]);
    expect(
      updatedIssues.some((u) => u.id === "down-parent-1" && u.addLabels?.includes("!plan")),
    ).toBe(true);
  });

  it("replenishes Todo watermark on terminal side effects when active queue is below threshold", async () => {
    const dir = makeTempDir();
    const updatedIssues: Array<{
      readonly id: string;
      readonly addLabels?: ReadonlyArray<string>;
      readonly delegateId?: string | null;
    }> = [];
    const watermarkCalls: Array<{ readonly watermark: number; readonly projectId?: string }> = [];

    const deps: Partial<HandoffEngineDeps> = {
      fetchIssue: async () =>
        makeIssueInfo({
          labels: ["!game-feature", "!implement", "!milestone-auto"],
          projectId: "proj-td",
        }),
      updateIssue: async (_auth, id, ops) => {
        updatedIssues.push({
          id,
          ...(ops.addLabels ? { addLabels: ops.addLabels } : {}),
          ...(ops.delegateId !== undefined ? { delegateId: ops.delegateId } : {}),
        });
        return true;
      },
      commentIssue: async () => true,
      moveUnblockedDownstream: async () => [],
      checkParentReadyForAcceptance: async () => ({ ready: false, reason: "not_ready" }),
      replenishTodoWatermark: async (_auth, params) => {
        watermarkCalls.push({
          watermark: params.watermark,
          ...(params.projectId ? { projectId: params.projectId } : {}),
        });
        return { id: "next-parent-id", identifier: "UNITY-401", labels: ["!game-system"] };
      },
      notifyDingTalk: async () => undefined,
    };

    const engine = new HandoffStateMachineEngine({ automationsDir: dir, deps, todoWatermark: 8 });
    const res = await engine.submitHandoff({
      rawHandoff: {
        schema_version: "1.0",
        handoff_id: "uuid-watermark-1",
        issue_key: "UNITY-101",
        stage: "!implement",
        session_id: "sess-1",
        outcome: "direct_done",
        summary: "完成并触发水位补水",
        payload: {},
      },
      linearAuth: "lin_test",
      writeComment: true,
    });

    expect(res.ok).toBe(true);
    expect(res.action).toBe("implement_direct_done");
    expect(watermarkCalls).toEqual([{ watermark: 8, projectId: "proj-td" }]);
    expect(
      updatedIssues.some(
        (u) => u.id === "next-parent-id" && u.addLabels?.includes("!plan") && Boolean(u.delegateId),
      ),
    ).toBe(true);
  });

  it("supports unlimited concurrency (0), removes the 16 cap, and links default todo watermark", () => {
    expect(resolveMaxConcurrency(undefined)).toBe(2);
    expect(resolveMaxConcurrency("0")).toBe(0);
    expect(resolveMaxConcurrency("6")).toBe(6);
    expect(resolveMaxConcurrency("32")).toBe(32);

    expect(resolveTodoWatermark(6, undefined)).toBe(8);
    expect(resolveTodoWatermark(0, undefined)).toBe(8);
    expect(resolveTodoWatermark(6, "10")).toBe(10);
    expect(resolveTodoWatermark(6, "0")).toBe(0);
  });

  it("runs review merge when MR URL is mentioned in comments even if payload.mrs is omitted, and assigns delegateId to unlocked downstream issues", async () => {
    const dir = makeTempDir();
    const updatedIssues: Array<{
      readonly id: string;
      readonly stateName?: string;
      readonly addLabels?: ReadonlyArray<string>;
      readonly delegateId?: string | null;
    }> = [];
    let mergeCalls = 0;
    const parentCheckChildRefs: Array<string> = [];

    const deps: Partial<HandoffEngineDeps> = {
      fetchIssue: async (_auth, ref) => {
        if (ref === "LAB-519") {
          return makeIssueInfo({
            id: "issue-lab-519",
            identifier: "LAB-519",
            labels: ["!game-feature", "!implement", "!milestone-auto"],
          });
        }
        const info = makeIssueInfo({
          id: "issue-lab-517",
          identifier: "LAB-517",
          parentId: "issue-lab-499",
          labels: ["!game-feature", "!review", "!milestone-auto"],
        });
        return {
          ...info,
          comments: [
            {
              id: "c-mr",
              body: "MR: http://192.168.0.11/autoai/three-wave-td/merge_requests/28",
              createdAt: "2026-12-18T16:00:00Z",
              authorName: "AutoDev",
            },
          ],
        };
      },
      updateIssue: async (_auth, id, ops) => {
        updatedIssues.push({
          id,
          ...(ops.stateName ? { stateName: ops.stateName } : {}),
          ...(ops.addLabels ? { addLabels: ops.addLabels } : {}),
          ...(ops.delegateId !== undefined ? { delegateId: ops.delegateId } : {}),
        });
        return true;
      },
      commentIssue: async () => true,
      runReviewMerge: async () => {
        mergeCalls += 1;
        return { ok: true, summary: "MR #28 merged" };
      },
      moveUnblockedDownstream: async () => ["LAB-519"],
      checkParentReadyForAcceptance: async (_auth, childRef) => {
        parentCheckChildRefs.push(childRef);
        return {
          ready: true,
          reason: "all_children_done",
          parentId: "issue-lab-499",
          parentIdentifier: "LAB-499",
          parentLabels: ["!game-system", "!milestone-auto"],
        };
      },
      notifyDingTalk: async () => undefined,
    };

    const engine = new HandoffStateMachineEngine({ automationsDir: dir, deps });
    const res = await engine.submitHandoff({
      rawHandoff: {
        schema_version: "1.0",
        handoff_id: "uuid-review-comment-mr-1",
        issue_key: "LAB-517",
        stage: "!review",
        session_id: "sess-rev-1",
        outcome: "approved",
        summary: "Approve without explicit payload.mrs",
        payload: {},
      },
      linearAuth: "lin_test",
      gitlabToken: "gl_test",
      writeComment: true,
    });

    expect(res.ok).toBe(true);
    expect(res.action).toBe("review_merged_done");
    expect(mergeCalls).toBe(1);
    expect(parentCheckChildRefs).toEqual(["issue-lab-517"]);
    expect(updatedIssues.some((u) => u.id === "issue-lab-519" && Boolean(u.delegateId))).toBe(true);
    expect(
      updatedIssues.some(
        (u) =>
          u.id === "issue-lab-499" && u.addLabels?.includes("!accept") && Boolean(u.delegateId),
      ),
    ).toBe(true);
  });

  it("reconciles !review-gate issues waiting on CI without !accepted while still gating manual acceptance", async () => {
    const dir = makeTempDir();
    let mergeCalls = 0;
    const updatedIssues: Array<{
      id: string;
      stateName?: string;
      addLabels?: ReadonlyArray<string>;
    }> = [];

    const deps: Partial<HandoffEngineDeps> = {
      fetchIssue: async (_auth, ref) => {
        if (ref === "LAB-522") {
          return makeIssueInfo({
            id: "issue-lab-522",
            identifier: "LAB-522",
            labels: ["!game-feature", "!review-gate"],
          });
        }
        const info = makeIssueInfo({
          id: "issue-lab-521",
          identifier: "LAB-521",
          parentId: "issue-lab-494",
          labels: ["!game-config", "!milestone-auto", "!review-gate"],
        });
        return {
          ...info,
          comments: [
            {
              id: "c-mr-32",
              body: "MR: http://192.168.0.11/autoai/three-wave-td/merge_requests/32",
              createdAt: "2026-12-19T01:58:00Z",
              authorName: "AutoDev",
            },
          ],
        };
      },
      updateIssue: async (_auth, id, ops) => {
        updatedIssues.push({
          id,
          ...(ops.stateName ? { stateName: ops.stateName } : {}),
          ...(ops.addLabels ? { addLabels: ops.addLabels } : {}),
        });
        return true;
      },
      commentIssue: async () => true,
      runReviewMerge: async () => {
        mergeCalls += 1;
        return { ok: true, summary: "MR !32 merged" };
      },
      moveUnblockedDownstream: async () => [],
      checkParentReadyForAcceptance: async () => ({
        ready: true,
        reason: "all_children_done",
        parentId: "issue-lab-494",
        parentIdentifier: "LAB-494",
        parentLabels: ["!gameplay"],
      }),
      notifyDingTalk: async () => undefined,
    };

    const engine = new HandoffStateMachineEngine({ automationsDir: dir, deps });
    const manualRes = await engine.handleAsyncEvent({
      event: {
        source: "linear",
        eventType: "reconcile",
        idempotencyKey: "reconcile:LAB-522",
        issue: makeIssueInfo({
          id: "issue-lab-522",
          identifier: "LAB-522",
          labels: ["!game-feature", "!review-gate"],
        }).issue,
        rawPayload: { reconcile: true },
      },
      linearAuth: "lin_test",
      gitlabToken: "gl_test",
    });
    expect(manualRes).toBeNull();
    expect(mergeCalls).toBe(0);

    const ciRes = await engine.handleAsyncEvent({
      event: {
        source: "linear",
        eventType: "reconcile",
        idempotencyKey: "reconcile:LAB-521",
        issue: makeIssueInfo({
          id: "issue-lab-521",
          identifier: "LAB-521",
          parentId: "issue-lab-494",
          labels: ["!game-config", "!milestone-auto", "!review-gate"],
        }).issue,
        rawPayload: { reconcile: true },
      },
      linearAuth: "lin_test",
      gitlabToken: "gl_test",
    });
    expect(ciRes?.ok).toBe(true);
    expect(ciRes?.action).toBe("review_gate_auto_completed");
    expect(mergeCalls).toBe(1);
    expect(updatedIssues.some((u) => u.id === "issue-lab-521" && u.stateName === "Done")).toBe(
      true,
    );
    expect(
      updatedIssues.some((u) => u.id === "issue-lab-494" && u.addLabels?.includes("!accept")),
    ).toBe(true);
  });
});
