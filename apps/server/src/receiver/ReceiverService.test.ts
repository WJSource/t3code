// oxlint-disable effecttsgo/node-builtin-import -- temp filesystem fixtures for unit tests
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { afterEach, describe, expect, it } from "@effect/vitest";

import {
  buildSlackAgentPrompt,
  formatSlackAgentReply,
  isAllowedSlackAgentEvent,
  isSlackWatchdogCommand,
  parseAllowedSlackUsers,
  parseSlackSelfUpdateCommand,
  resolveDefaultSlackChannelId,
  resolveSlackWorkspaceCwd,
  stripSlackBotMention,
  writeSlackThreadBinding,
} from "./SlackAgentBridge.ts";
import {
  matchRule,
  normalizeGitLabWebhook,
  normalizeLinearWebhook,
  resolveRepoForText,
  verifyLinearSignature,
} from "./matcher.ts";
import {
  isLinearRuleStillApplicable,
  RESTART_LEASE_GRACE_MS,
  shouldReleaseRemoteLeasesOnEvent,
  shouldSkipForRunningLabel,
} from "./ReceiverService.ts";
import {
  acquireLease,
  buildSkillInjectionBlock,
  ensureRuleStoreDirs,
  hasActiveLease,
  hasActiveLeaseForIssue,
  loadRulesFromDisk,
  loadWatchdogConfigFromDisk,
  releaseLease,
  releaseLeasesForIssue,
  resolveActionSkills,
  resolveRuleStorePaths,
  shortenLease,
  updateRuleOnDisk,
} from "./ruleStore.ts";
import {
  analyzeLinearHealth,
  buildDingTalkNotifyMessage,
  buildDotDingTalkBridgeMessage,
  buildDotmailMessage,
  buildLinearRunStatusComment,
  buildWatchdogSlackMessage,
  resolveDueHeartbeatSlot,
  runLinearHealthWatchdog,
  runSafeSelfUpdate,
  shouldRunWatchdogTick,
  T3_RUN_STATUS_MARKER,
  buildNextMilestoneIssueSpec,
  buildT3ThreadUrl,
  countRecentRuleTimeouts,
  detectMilestoneFromIssue,
  executeScriptAction,
  extractCharterMilestoneSection,
  extractDotNotifyHumanMessage,
  extractGitLabMrRefs,
  hasLatestReviewApproval,
  isHandoffStageCompleted,
  isMilestoneParentIssue,
  isTimedOutDeliveryAlreadyCompleted,
  nextMilestoneTag,
  parentIntegrationBranchName,
  requiresManualAcceptance,
  runMilestoneParentBuildAndSmoke,
  sanitizeTextForDotmail,
  shouldSkipDotmailEvent,
} from "./scriptActions.ts";
import { isDisallowedProvider, type ReceiverReposConfig, type ReceiverRule } from "./types.ts";

const tmpDirs: Array<string> = [];

const makeTempBase = (): string => {
  const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-receiver-test-"));
  tmpDirs.push(dir);
  return dir;
};

afterEach(() => {
  while (tmpDirs.length > 0) {
    const dir = tmpDirs.pop();
    if (dir) NodeFS.rmSync(dir, { recursive: true, force: true });
  }
});

describe("receiver matcher & rule store", () => {
  it("blocks Claude Code providers and allows the 4 configured providers", () => {
    expect(isDisallowedProvider("claudeAgent")).toBe(true);
    expect(isDisallowedProvider("claude-code")).toBe(true);
    expect(isDisallowedProvider("devin-acp")).toBe(false);
    expect(isDisallowedProvider("codex")).toBe(false);
    expect(isDisallowedProvider("dsh-acp")).toBe(false);
    expect(isDisallowedProvider("antigravity")).toBe(false);
  });

  it("verifies Linear HMAC-SHA256 webhook signature", () => {
    const secret = "lin_wh_secret_123";
    const body = JSON.stringify({ action: "update", type: "Issue" });
    const sig = NodeCrypto.createHmac("sha256", secret).update(body, "utf8").digest("hex");
    expect(verifyLinearSignature(body, sig, secret)).toBe(true);
    expect(verifyLinearSignature(body, "0".repeat(64), secret)).toBe(false);
    expect(verifyLinearSignature(body, undefined, undefined)).toBe(true);
  });

  it("normalizes Linear label_added + status_changed webhooks and matches rules", () => {
    const events = normalizeLinearWebhook(
      {
        action: "update",
        type: "Issue",
        data: {
          id: "iss-1",
          identifier: "UNITY-123",
          title: "实现商店界面",
          description: "目标仓库：Unity合仓模板",
          url: "https://linear.app/issue/UNITY-123",
          state: { name: "Todo", type: "unstarted" },
          team: { id: "team-1", key: "UNITY" },
          labels: [
            { id: "l1", name: "!implement" },
            { id: "l2", name: "!game-ui" },
          ],
        },
        updatedFrom: {
          stateId: "old-state",
          labelIds: ["l2"],
        },
      },
      "deliv-1",
    );

    expect(events.map((e) => e.eventType)).toEqual(["status_changed", "label_added"]);
    expect(events[1]?.issue?.addedLabel).toBe("!implement");

    const implementRule: ReceiverRule = {
      id: "implement-local",
      name: "Local Implement",
      enabled: true,
      trigger: {
        source: "linear",
        events: ["label_added", "status_changed"],
        when: {
          state: "Todo",
          has_labels: ["!implement"],
          not_labels: ["!running"],
          only_when_deliver_type_not_parent: true,
        },
      },
      action: {
        type: "thread",
        provider: "devin-acp",
        model: "swe-2-1-max",
        workspace: "worktree",
        prompt_file: "prompts/local_implement.md",
      },
    };

    expect(matchRule(implementRule, events[0]!)).toBe(true);
    expect(matchRule(implementRule, events[1]!)).toBe(true);
  });

  it("extracts Linear issue key from GitLab MR webhook and resolves repo aliases", () => {
    const glEvent = normalizeGitLabWebhook(
      {
        object_kind: "merge_request",
        project: { path_with_namespace: "autoai/three-wave-td" },
        object_attributes: { source_branch: "codex/unity-456-tower" },
      },
      "Merge Request Hook",
    );
    expect(glEvent.gitlab?.issueKey).toBe("UNITY-456");

    const repos: ReceiverReposConfig = {
      gitlab_base: "http://192.168.0.11",
      default_workspace: "/tmp/ws",
      aliases: {
        三波守线: {
          gitlab_path: "autoai/three-wave-td",
          local_path: "/Users/wjai/repos/three-wave-td",
        },
      },
    };
    expect(resolveRepoForText("目标仓库：三波守线", repos)?.gitlab_path).toBe(
      "autoai/three-wave-td",
    );
  });

  it("loads external YAML rules, skips Claude rules, and supports atomic updates", () => {
    const baseDir = makeTempBase();
    const paths = resolveRuleStorePaths(baseDir);
    ensureRuleStoreDirs(paths);

    NodeFS.writeFileSync(
      NodePath.join(paths.rulesDir, "01-impl.yaml"),
      `id: implement-local
name: Implement Local
enabled: true
trigger:
  source: linear
  events: [status_changed]
action:
  type: thread
  provider: devin-acp
  model: swe-2-1-max
  workspace: worktree
  prompt_file: prompts/local_implement.md
`,
      "utf8",
    );

    NodeFS.writeFileSync(
      NodePath.join(paths.rulesDir, "02-blocked-claude.yaml"),
      `id: claude-rule
name: Should Be Skipped
enabled: true
trigger:
  source: linear
action:
  type: thread
  provider: claudeAgent
  model: claude-sonnet-4
  workspace: workspace
  prompt_file: prompts/x.md
`,
      "utf8",
    );

    const loaded = loadRulesFromDisk(paths);
    expect(loaded).toHaveLength(1);
    expect(loaded[0]?.id).toBe("implement-local");

    const updated = updateRuleOnDisk(paths, "implement-local", {
      enabled: false,
      provider: "codex",
      model: "gpt-5.4",
    });
    expect(updated?.enabled).toBe(false);
    expect(updated?.action.type === "thread" ? updated.action.provider : "").toBe("codex");

    expect(() => updateRuleOnDisk(paths, "implement-local", { provider: "claudeAgent" })).toThrow(
      /disallowed/,
    );
  });

  it("resolves YAML skills + deliver-type labels and inlines local SKILL.md with priority", () => {
    const base = makeTempBase();
    const paths = resolveRuleStorePaths(base);
    ensureRuleStoreDirs(paths);

    const repoDir = NodePath.join(base, "repo");
    const fakeHome = NodePath.join(base, "home");
    NodeFS.mkdirSync(NodePath.join(repoDir, ".agents", "skills", "game-feature"), {
      recursive: true,
    });
    NodeFS.mkdirSync(NodePath.join(paths.skillsDir, "work-breakdown"), { recursive: true });
    NodeFS.mkdirSync(NodePath.join(fakeHome, ".agents", "skills", "game-feature"), {
      recursive: true,
    });
    NodeFS.writeFileSync(
      NodePath.join(repoDir, ".agents", "skills", "game-feature", "SKILL.md"),
      "# Repo game-feature skill",
      "utf8",
    );
    NodeFS.writeFileSync(
      NodePath.join(fakeHome, ".agents", "skills", "game-feature", "SKILL.md"),
      "# Home fallback skill",
      "utf8",
    );
    NodeFS.writeFileSync(
      NodePath.join(paths.skillsDir, "work-breakdown", "SKILL.md"),
      "# Automations work-breakdown skill",
      "utf8",
    );

    const skills = resolveActionSkills(
      {
        type: "thread",
        provider: "devin-acp",
        model: "swe-2-1-medium",
        workspace: "readonly_repo",
        prompt_file: "prompts/local_plan.md",
        skills: ["work-breakdown", "game-feature"],
        skill_from_deliver_type: true,
      },
      ["!plan", "!running", "!milestone-auto", "!game-feature"],
    );
    expect(skills).toEqual(["game-feature", "work-breakdown"]);

    const devinBlock = buildSkillInjectionBlock(skills, "devin-acp", paths, repoDir, fakeHome);
    expect(devinBlock).toContain("skill_invoke");
    expect(devinBlock).toContain("# Repo game-feature skill");
    expect(devinBlock).not.toContain("# Home fallback skill");
    expect(devinBlock).toContain("# Automations work-breakdown skill");

    const codexBlock = buildSkillInjectionBlock(skills, "codex", paths, repoDir, fakeHome);
    expect(codexBlock).not.toContain("skill_invoke");
    expect(codexBlock).toContain("# Repo game-feature skill");
  });

  it("emits label_removed when Linear webhook removes a label and matches rules", () => {
    const events = normalizeLinearWebhook(
      {
        action: "update",
        type: "Issue",
        data: {
          id: "iss-2",
          identifier: "ADP-171",
          title: "测试标签移除",
          description: "",
          url: "https://linear.app/issue/ADP-171",
          state: { name: "In Progress", type: "started" },
          team: { id: "team-2", key: "ADP" },
          labels: [{ id: "l-impl", name: "!implement" }],
        },
        updatedFrom: {
          labelIds: ["l-impl", "l-fin"],
        },
      },
      "deliv-rm-1",
    );

    expect(events.map((e) => e.eventType)).toEqual(["label_removed"]);
    expect(events[0]?.issue?.labels).toEqual(["!implement"]);

    const rule: ReceiverRule = {
      id: "delegate-implement",
      name: "Delegate Implement",
      enabled: true,
      trigger: {
        source: "linear",
        events: ["create", "label_added", "label_removed", "status_changed"],
        when: {
          state: ["Todo", "In Progress"],
          has_labels: ["!implement"],
          not_labels: ["!finished"],
        },
      },
      action: {
        type: "thread",
        provider: "devin-acp",
        model: "swe-2-1-medium",
        workspace: "worktree",
        prompt_file: "prompts/delegate_implement.md",
      },
    };

    expect(matchRule(rule, events[0]!)).toBe(true);
  });

  it("normalizes GitLab pipeline status and matches review_auto_merge rule", () => {
    const runningEvt = normalizeGitLabWebhook(
      {
        object_kind: "pipeline",
        project: { path_with_namespace: "autoai/three-wave-td" },
        object_attributes: {
          id: 901,
          ref: "codex/adp-171-fix",
          sha: "abcdef1234567890abcdef1234567890abcdef12",
          status: "running",
        },
      },
      "Pipeline Hook",
    );
    const successEvt = normalizeGitLabWebhook(
      {
        object_kind: "pipeline",
        project: { path_with_namespace: "autoai/three-wave-td" },
        object_attributes: {
          id: 901,
          ref: "codex/adp-171-fix",
          sha: "abcdef1234567890abcdef1234567890abcdef12",
          status: "success",
        },
      },
      "Pipeline Hook",
    );

    expect(successEvt.gitlab?.issueKey).toBe("ADP-171");
    expect(successEvt.gitlab?.pipelineStatus).toBe("success");
    expect(runningEvt.idempotencyKey).not.toBe(successEvt.idempotencyKey);

    const reviewMergeRule: ReceiverRule = {
      id: "route-review-gitlab",
      name: "Review Auto Merge (GitLab)",
      enabled: true,
      trigger: {
        source: "gitlab",
        events: ["pipeline"],
        when: {
          gitlab_pipeline_status: "success",
        },
      },
      action: {
        type: "script",
        script: "review_auto_merge",
      },
    };

    expect(matchRule(reviewMergeRule, runningEvt)).toBe(false);
    expect(matchRule(reviewMergeRule, successEvt)).toBe(true);
  });

  it("persists local and remote leases on disk and respects expiration and release", () => {
    const base = makeTempBase();
    const paths = resolveRuleStorePaths(base);
    ensureRuleStoreDirs(paths);

    acquireLease(
      paths,
      {
        ruleId: "delegate-implement-art",
        issueKey: "ADP-172",
        runId: "run-1",
        kind: "remote",
        expiresAtMs: 10_000,
      },
      1_000,
    );
    expect(hasActiveLease(paths, "delegate-implement-art", "ADP-172", 5_000)).toBe(true);
    expect(hasActiveLease(paths, "delegate-implement-art", "ADP-172", 10_001)).toBe(false);

    releaseLease(paths, "delegate-implement-art", "ADP-172", "wrong-run", 5_000);
    expect(hasActiveLease(paths, "delegate-implement-art", "ADP-172", 5_000)).toBe(true);

    releaseLeasesForIssue(paths, "ADP-172", 5_000, { onlyKind: "remote" });
    expect(hasActiveLease(paths, "delegate-implement-art", "ADP-172", 5_000)).toBe(false);
  });

  it("extracts GitLab MR refs and evaluates latest review approval correctly", () => {
    const refs = extractGitLabMrRefs(
      "MR: http://192.168.0.11/autoai/three-wave-td/merge_requests/12 and http://192.168.0.11/autoai/three-wave-td/-/merge_requests/12 and http://192.168.0.11/autoai/unity-game-template/merge_requests/5",
    );
    expect(refs).toEqual([
      { projectPath: "autoai/three-wave-td", iid: 12 },
      { projectPath: "autoai/unity-game-template", iid: 5 },
    ]);

    expect(
      hasLatestReviewApproval([
        { body: "评审结论：Approve（可合并）", createdAt: "2026-12-15T01:00:00Z" },
      ]),
    ).toBe(true);
    expect(
      hasLatestReviewApproval([
        { body: "评审结论：Approve", createdAt: "2026-12-15T01:00:00Z" },
        { body: "评审结论：Request Changes，需修复测试", createdAt: "2026-12-15T02:00:00Z" },
      ]),
    ).toBe(false);
    expect(
      hasLatestReviewApproval([
        { body: "评审结论：Request Changes", createdAt: "2026-12-15T01:00:00Z" },
        { body: "预审通过，等待 CI", createdAt: "2026-12-15T02:00:00Z" },
      ]),
    ).toBe(true);
    expect(parentIntegrationBranchName("LAB-488")).toBe("integration/lab-488");

    expect(
      isTimedOutDeliveryAlreadyCompleted("local-review", "2026-12-15T12:57:53.000Z", {
        stateName: "In Progress",
        stateType: "started",
        labels: ["!review"],
        comments: [{ body: "评审结论：Approve", createdAt: "2026-12-15T13:11:44.000Z" }],
      }),
    ).toBe(true);
    expect(
      isTimedOutDeliveryAlreadyCompleted("local-review", "2026-12-15T12:57:53.000Z", {
        stateName: "In Progress",
        stateType: "started",
        labels: ["!review"],
        comments: [{ body: "评审结论：Approve", createdAt: "2026-12-15T12:00:00.000Z" }],
      }),
    ).toBe(false);
    expect(
      isTimedOutDeliveryAlreadyCompleted("delegate-implement", "2026-12-15T12:00:00.000Z", {
        stateName: "In Progress",
        stateType: "started",
        labels: ["!review"],
        comments: [],
      }),
    ).toBe(true);
  });

  it("enforces manual acceptance on top-level !gameplay milestone parents even with !milestone-auto (P0)", () => {
    const milestoneParent = {
      labels: ["!gameplay", "!milestone-auto", "!devin", "!review"],
    };
    const milestoneParentAccepted = {
      labels: ["!gameplay", "!milestone-auto", "!devin", "!review", "!accepted"],
    };
    const milestoneChild = {
      labels: ["!game-feature", "!milestone-auto", "!devin", "!review"],
      parentId: "parent-lab-486",
      parentIdentifier: "LAB-486",
    };
    const normalChild = {
      labels: ["!game-feature", "!devin", "!review"],
      parentId: "parent-lab-486",
    };

    expect(isMilestoneParentIssue(milestoneParent)).toBe(true);
    expect(isMilestoneParentIssue(milestoneChild)).toBe(false);
    expect(requiresManualAcceptance(milestoneParent)).toBe(true);
    expect(requiresManualAcceptance(milestoneParentAccepted)).toBe(false);
    expect(requiresManualAcceptance(milestoneChild)).toBe(false);
    expect(requiresManualAcceptance(normalChild)).toBe(true);
  });

  it("detects milestone metadata, extracts charter section, and builds next Todo issue spec without !milestone-auto (P1)", () => {
    const detected = detectMilestoneFromIssue({
      title: "[三波守线] M1 核心玩法灰盒交付",
      description: "来源：`autoai/three-wave-td:M1`",
    });
    expect(detected).toEqual({ gitlabPath: "autoai/three-wave-td", milestone: "M1" });
    expect(nextMilestoneTag("M1")).toBe("M2");
    expect(nextMilestoneTag("M2")).toBe("M3");
    expect(nextMilestoneTag("M3")).toBe(null);

    const charter = [
      "## 3. 里程碑与验收门禁",
      "### 3.2 M1 · 一张灰盒地图",
      "M1 content",
      "### 3.3 M2 · 玩法循环半成品",
      "两章各三关，补齐选关、结算与配表。",
      "### 3.4 M3 · 买量测试前完整商业版 RC",
      "M3 content",
    ].join("\n");
    const m2Section = extractCharterMilestoneSection(charter, "M2");
    expect(m2Section).toContain("两章各三关");
    expect(m2Section).not.toContain("M3 content");

    const spec = buildNextMilestoneIssueSpec({
      projectName: "三波守线",
      gitlabBase: "http://192.168.0.11",
      gitlabPath: "autoai/three-wave-td",
      previousIdentifier: "LAB-486",
      previousUrl: "https://linear.app/wenjingai/issue/LAB-486",
      previousMilestone: "M1",
      nextMilestone: "M2",
      charterSection: m2Section,
    });
    expect(spec.title).toBe("[三波守线] M2 玩法循环半成品交付");
    expect(spec.stateName).toBe("Todo");
    expect(spec.labelNames).toEqual(["!gameplay", "!plan"]);
    expect(spec.labelNames).not.toContain("!milestone-auto");
    expect(spec.description).toContain("来源：`autoai/three-wave-td:M2`");
    expect(spec.description).toContain("两章各三关");
  });

  it("runs milestone build and smoke scripts and reports APK receipt or blocks on build failure (P2)", () => {
    const repoDir = makeTempBase();
    const clientOpsDir = NodePath.join(repoDir, "ops", "client");
    NodeFS.mkdirSync(clientOpsDir, { recursive: true });
    const buildScript = NodePath.join(clientOpsDir, "milestone-build.py");
    const smokeScript = NodePath.join(clientOpsDir, "smoke-check.py");

    NodeFS.writeFileSync(
      buildScript,
      "import sys\nprint('APK ready at /tmp/three-wave-td-m1.apk')\n",
      "utf8",
    );
    NodeFS.writeFileSync(smokeScript, "import sys\nprint('SMOKE_OK')\n", "utf8");

    const okRes = runMilestoneParentBuildAndSmoke({
      localRepoPath: repoDir,
      milestone: "M1",
      parentIdentifier: "LAB-486",
    });
    expect(okRes.ran).toBe(true);
    expect(okRes.ok).toBe(true);
    expect(okRes.blocked).toBe(false);
    expect(okRes.commentBody).toContain("/tmp/three-wave-td-m1.apk");
    expect(okRes.commentBody).toContain("Android 冒烟通过");

    NodeFS.writeFileSync(
      buildScript,
      "import sys\nprint('BUILD_BOOM', file=sys.stderr)\nsys.exit(2)\n",
      "utf8",
    );
    const failRes = runMilestoneParentBuildAndSmoke({
      localRepoPath: repoDir,
      milestone: "M1",
      parentIdentifier: "LAB-486",
    });
    expect(failRes.ran).toBe(true);
    expect(failRes.ok).toBe(false);
    expect(failRes.blocked).toBe(true);
    expect(failRes.commentBody).toContain("里程碑出包失败");
    expect(failRes.commentBody).toContain("BUILD_BOOM");
  });

  it("builds direct T3 Code agent thread URLs and includes them in DingTalk notifications", () => {
    const threadUrl = buildT3ThreadUrl({
      baseUrl: "http://192.168.8.91:3873/",
      environmentId: "env-mac-01",
      threadId: "receiver:human-decision-assist:abc123456789",
    });
    expect(threadUrl).toBe(
      "http://192.168.8.91:3873/threads/env-mac-01/receiver%3Ahuman-decision-assist%3Aabc123456789",
    );
    expect(buildT3ThreadUrl({ baseUrl: "http://192.168.8.91:3873", threadId: "t1" })).toBeNull();

    const blockedMsg = buildDingTalkNotifyMessage({
      issue: {
        identifier: "LAB-494",
        title: "[三波守线] M2 玩法循环半成品交付",
        stateName: "Blocked",
        labels: ["!gameplay", "!devin", "!plan"],
        url: "https://linear.app/wenjingai/issue/LAB-494",
      },
      isManualAcceptance: false,
      threadUrl,
      assistantReady: true,
    });
    expect(blockedMsg.title).toBe("需要你处理：LAB-494");
    expect(blockedMsg.text).toContain("直达处理 Agent（已整理方案等你拍板）");
    expect(blockedMsg.text).toContain(`[点击进入对话](${threadUrl})`);
    expect(blockedMsg.text).toContain("[LAB-494](https://linear.app/wenjingai/issue/LAB-494)");

    const acceptMsg = buildDingTalkNotifyMessage({
      issue: {
        identifier: "LAB-494",
        title: "[三波守线] M2 玩法循环半成品交付",
        stateName: "In Review",
        labels: ["!gameplay", "!review"],
        url: "https://linear.app/wenjingai/issue/LAB-494",
      },
      isManualAcceptance: true,
      threadUrl: null,
    });
    expect(acceptMsg.title).toBe("需要你验收：LAB-494");
    expect(acceptMsg.text).not.toContain("点击进入对话");
    expect(acceptMsg.text).toContain("!accepted");
  });

  it("recovers timed-out plan/implement deliveries with completed comments and counts recent timeouts for circuit breaking", () => {
    expect(
      isTimedOutDeliveryAlreadyCompleted("delegate-plan", "2026-12-17T09:40:00.000Z", {
        stateName: "In Progress",
        stateType: "started",
        labels: ["!plan", "!devin"],
        comments: [
          {
            createdAt: "2026-12-17T09:54:11.000Z",
            body: "## M2 正式配表规划（!plan）\n\n## 拆分结论\n交付方式：拆分",
          },
        ],
      }),
    ).toBe(true);

    expect(
      isTimedOutDeliveryAlreadyCompleted("delegate-implement", "2026-12-17T10:00:00.000Z", {
        stateName: "In Progress",
        stateType: "started",
        labels: ["!implement", "!devin"],
        comments: [
          {
            createdAt: "2026-12-17T10:15:16.000Z",
            body: "MR：http://192.168.0.11/autoai/three-wave-td/merge_requests/7",
          },
        ],
      }),
    ).toBe(true);

    const nowMs = Date.parse("2026-12-17T10:20:00.000Z");
    const count = countRecentRuleTimeouts(
      [
        {
          createdAt: "2026-12-17T09:39:37.000Z",
          body: "【T3 Code 美术机执行失败】规则 `delegate-implement-art`：Timed out after 1800s。",
        },
        {
          createdAt: "2026-12-17T10:09:43.000Z",
          body: "【T3 Code 美术机执行失败】规则 `delegate-implement-art`：Timed out after 1800s。",
        },
        {
          createdAt: "2026-12-16T01:00:00.000Z",
          body: "【T3 Code 美术机执行失败】规则 `delegate-implement-art`：Timed out after 1800s。",
        },
      ],
      ["delegate-implement-art"],
      nowMs,
    );
    expect(count).toBe(2);
  });

  it("normalizes Linear Comment create webhooks and bridges [dot:notify-human] comments", async () => {
    const events = normalizeLinearWebhook(
      {
        action: "create",
        type: "Comment",
        url: "https://linear.app/wenjingai/issue/LAB-501#comment-c1",
        data: {
          id: "c-100",
          body: "[dot:notify-human] 需要拍板：是否把 M2 关卡拆成两张单？",
          issueId: "iss-501",
          issue: {
            id: "iss-501",
            identifier: "LAB-501",
            title: "三波守线 M2 关卡配置",
            url: "https://linear.app/wenjingai/issue/LAB-501",
            team: { key: "LAB" },
            state: { name: "Blocked", type: "unstarted" },
          },
        },
      },
      "deliv-c1",
    );
    expect(events).toHaveLength(1);
    expect(events[0]?.eventType).toBe("comment_created");
    expect(events[0]?.comment?.id).toBe("c-100");

    const bridgeRule: ReceiverRule = {
      id: "dot-dingtalk-bridge",
      name: "Dot → 钉钉单聊桥接",
      enabled: true,
      trigger: { source: "linear", events: ["comment_created"] },
      action: { type: "script", script: "dot_dingtalk_bridge" },
    };
    expect(matchRule(bridgeRule, events[0]!)).toBe(true);
    expect(extractDotNotifyHumanMessage("普通评审评论")).toBeNull();
    expect(extractDotNotifyHumanMessage("[DOT:NOTIFY-HUMAN] 请确认数值上限")).toBe(
      "请确认数值上限",
    );

    const card = buildDotDingTalkBridgeMessage({
      issue: events[0]!.issue!,
      summary: extractDotNotifyHumanMessage(events[0]!.comment!.body)!,
      commentUrl: events[0]!.comment!.url,
    });
    expect(card.title).toBe("Dot 提醒你处理：LAB-501");
    expect(card.text).toContain("需要拍板");
    expect(card.text).toContain("LAB-501#comment-c1");

    const ignoredEvents = normalizeLinearWebhook({
      action: "create",
      type: "Comment",
      data: { id: "c-101", body: "只是普通评论", issueId: "iss-501" },
    });
    const skippedRes = await executeScriptAction(
      { type: "script", script: "dot_dingtalk_bridge" },
      ignoredEvents[0]!,
      {},
    );
    expect(skippedRes).toEqual({ ok: true, summary: "skipped:not_dot_notify" });
  });

  it("sanitizes secrets, enforces anti-loop + cooldown, and formats Dotmail messages", () => {
    const clean = sanitizeTextForDotmail(
      "Token Bearer abcdef1234567890 and lin_api_secretTokenValue12345 and https://x?access_token=tok123",
    );
    expect(clean).not.toContain("abcdef1234567890");
    expect(clean).not.toContain("lin_api_secretTokenValue12345");
    expect(clean).not.toContain("tok123");
    expect(clean).toContain("[REDACTED]");

    const nowMs = Date.parse("2026-12-18T12:00:00.000Z");
    expect(
      shouldSkipDotmailEvent({
        issue: {
          identifier: "LAB-502",
          stateName: "Backlog",
          description: "自动拆单\ncreated-by: dot",
        },
        dedupeMap: {},
        nowMs,
      }).skip,
    ).toBe(true);

    expect(
      shouldSkipDotmailEvent({
        issue: { identifier: "LAB-502", stateName: "Blocked", description: "普通阻塞" },
        dedupeMap: { "LAB-502:Blocked": "2026-12-18T11:55:00.000Z" },
        nowMs,
      }),
    ).toEqual({ skip: true, reason: "deduped_cooldown", dedupeKey: "LAB-502:Blocked" });

    expect(
      shouldSkipDotmailEvent({
        issue: { identifier: "LAB-502", stateName: "Blocked", description: "普通阻塞" },
        dedupeMap: { "LAB-502:Blocked": "2026-12-18T11:45:00.000Z" },
        nowMs,
      }).skip,
    ).toBe(false);

    const mail = buildDotmailMessage({
      issue: {
        identifier: "LAB-502",
        title: "检查塔防波次配置",
        description: "目标仓库：三波守线",
        stateName: "Blocked",
        teamKey: "LAB",
        projectName: "三波守线",
        labels: ["!game-config"],
        url: "https://linear.app/wenjingai/issue/LAB-502",
      },
      comments: [{ body: "缺少 M2 数值上限", createdAt: "2026-12-18T11:58:00Z" }],
    });
    expect(mail.subject).toBe("[Linear-Event] LAB-502 -> Blocked | 检查塔防波次配置");
    expect(mail.body).toContain("created-by: dot");
    expect(mail.body).toContain("[dot:notify-human]");
    expect(mail.body).toContain("缺少 M2 数值上限");
  });

  it("filters Slack agent mentions by user allowlist and formats SWE 2.1 replies", () => {
    const allowed = parseAllowedSlackUsers("U0C5DMDTQG5");
    expect(stripSlackBotMention("<@U0CTD1M277H> 查一下 three-wave-td 最近提交")).toBe(
      "查一下 three-wave-td 最近提交",
    );
    expect(
      isAllowedSlackAgentEvent(
        {
          type: "app_mention",
          user: "U0C5DMDTQG5",
          text: "<@U0CTD1M277H> 查一下日志",
          channel: "C123",
          ts: "1700000000.000100",
        },
        allowed,
      ),
    ).toBe(true);
    expect(
      isAllowedSlackAgentEvent(
        {
          type: "app_mention",
          bot_id: "B999",
          user: "U0C5DMDTQG5",
          text: "<@U0CTD1M277H> bot loop",
          channel: "C123",
          ts: "1700000000.000101",
        },
        allowed,
      ),
    ).toBe(false);
    expect(
      isAllowedSlackAgentEvent(
        {
          type: "app_mention",
          user: "UOTHER",
          text: "<@U0CTD1M277H> hi",
          channel: "C123",
          ts: "1700000000.000102",
        },
        allowed,
      ),
    ).toBe(false);

    const formatted = formatSlackAgentReply({
      replyText: "**已完成**，详见 [MR !12](http://192.168.0.11/mr/12)",
      threadUrl: "http://127.0.0.1:3873/threads/env/t1",
    });
    expect(formatted).toContain("*已完成*");
    expect(formatted).toContain("<http://192.168.0.11/mr/12|MR !12>");
    expect(formatted).toContain("<http://127.0.0.1:3873/threads/env/t1|在 T3 Code 查看完整会话>");
  });

  it("routes Slack Agent workspaces by repo alias, injects read-only guardrail, and resolves default channel", () => {
    const base = makeTempBase();
    const threadsFile = NodePath.join(base, "slack-threads.json");
    writeSlackThreadBinding(threadsFile, "C0OLD111:1700.1", {
      threadId: "t-old",
      updatedAt: "2026-12-18T10:00:00.000Z",
    });
    writeSlackThreadBinding(threadsFile, "C0NEW222:1700.2", {
      threadId: "t-new",
      updatedAt: "2026-12-18T12:00:00.000Z",
    });
    expect(resolveDefaultSlackChannelId({}, threadsFile)).toBe("C0NEW222");
    expect(resolveDefaultSlackChannelId({ slack_channel_id: "C0EXPLICIT" }, threadsFile)).toBe(
      "C0EXPLICIT",
    );

    const reposConfig: ReceiverReposConfig = {
      gitlab_base: "http://192.168.0.11",
      default_workspace: "/tmp/default-ws",
      aliases: {
        三波守线: {
          gitlab_path: "autoai/three-wave-td",
          local_path: "/repos/three-wave-td",
          default_branch: "master",
        },
      },
    };
    expect(
      resolveSlackWorkspaceCwd({
        prompt: "帮我看一下三波守线最近编译报错",
        reposConfig,
        defaultCwd: "/tmp/default-ws",
        pathExists: (p) => p === "/repos/three-wave-td",
      }),
    ).toEqual({ cwd: "/repos/three-wave-td", matchedRepo: "autoai/three-wave-td" });
    expect(
      resolveSlackWorkspaceCwd({
        prompt: "随便问个问题",
        reposConfig,
        defaultCwd: "/tmp/default-ws",
        pathExists: () => false,
      }),
    ).toEqual({ cwd: "/tmp/default-ws", matchedRepo: null });

    const firstTurn = buildSlackAgentPrompt({
      prompt: "查一下日志",
      isFollowUp: false,
      matchedRepo: "autoai/three-wave-td",
    });
    expect(firstTurn).toContain("默认只读模式");
    expect(firstTurn).toContain("autoai/three-wave-td");
    expect(buildSlackAgentPrompt({ prompt: "按方案 1 执行", isFollowUp: true })).toBe(
      "按方案 1 执行",
    );
  });

  it("narrows dotmail forwarding to skip routine child In Review/Done and git-permission Blocked", () => {
    const nowMs = Date.parse("2026-12-18T12:00:00.000Z");
    expect(
      shouldSkipDotmailEvent({
        issue: {
          identifier: "LAB-601",
          stateName: "In Review",
          description: "普通子单",
          labels: ["!bug-fix", "!review", "!milestone-auto"],
          parentIdentifier: "LAB-600",
        },
        dedupeMap: {},
        nowMs,
      }),
    ).toEqual({
      skip: true,
      reason: "skipped:routine_child_state_local",
      dedupeKey: "LAB-601:In Review",
    });

    expect(
      shouldSkipDotmailEvent({
        issue: {
          identifier: "LAB-602",
          stateName: "Blocked",
          description: "Git 权限受限",
          labels: ["!bug-fix", "!git-permission-denied"],
        },
        dedupeMap: {},
        nowMs,
      }),
    ).toEqual({
      skip: true,
      reason: "skipped:git_permission_local_recheck",
      dedupeKey: "LAB-602:Blocked",
    });

    expect(
      shouldSkipDotmailEvent({
        issue: {
          identifier: "LAB-600",
          stateName: "Done",
          description: "里程碑父单",
          labels: ["!gameplay", "!milestone-auto"],
        },
        dedupeMap: {},
        nowMs,
      }).skip,
    ).toBe(false);

    expect(
      shouldSkipDotmailEvent({
        issue: {
          identifier: "LAB-603",
          stateName: "Triage",
          description: "新需求",
          labels: [],
        },
        dedupeMap: {},
        nowMs,
      }).skip,
    ).toBe(false);

    expect(
      shouldSkipDotmailEvent({
        issue: {
          identifier: "LAB-604",
          stateName: "Blocked",
          description: "子单编译报错",
          labels: ["!implement", "!bug-fix"],
          parentIdentifier: "LAB-600",
        },
        dedupeMap: {},
        nowMs,
      }),
    ).toEqual({
      skip: true,
      reason: "skipped:child_blocked_local_assist",
      dedupeKey: "LAB-604:Blocked",
    });

    expect(
      shouldSkipDotmailEvent({
        issue: {
          identifier: "LAB-600",
          stateName: "Blocked",
          description: "父单验收发现缺口",
          labels: ["!gameplay", "!milestone-auto"],
        },
        dedupeMap: {},
        nowMs,
      }).skip,
    ).toBe(false);

    expect(
      shouldSkipDotmailEvent({
        issue: {
          identifier: "LAB-605",
          stateName: "Blocked",
          description: "独立立项讨论阻塞",
          labels: [],
        },
        dedupeMap: {},
        nowMs,
      }).skip,
    ).toBe(false);

    const failureCard = buildDingTalkNotifyMessage({
      issue: {
        identifier: "LAB-604",
        title: "修复塔防编译报错",
        stateName: "In Progress",
        labels: ["!implement", "!bug-fix"],
        url: "https://linear.app/wenjingai/issue/LAB-604",
      },
      isManualAcceptance: false,
      threadUrl: "http://127.0.0.1:3873/threads/env/t-fail",
      failureRule: "delegate-implement",
    });
    expect(failureCard.title).toBe("本地执行失败：LAB-604");
    expect(failureCard.text).toContain("delegate-implement");
    expect(failureCard.text).toContain("直达失败会话日志");
  });

  it("detects ghost !running locks, stale Todo, stalled progress, and resolves 9/14/19/23 heartbeat slots", async () => {
    const localTime = (hour: number, minute: number): number => {
      // oxlint-disable-next-line effecttsgo/global-date -- deterministic local test timestamp
      return new Date(2026, 11, 18, hour, minute, 0).getTime();
    };
    const slot9 = resolveDueHeartbeatSlot(localTime(9, 4), {
      heartbeatSlots: {},
    });
    expect(slot9).toEqual({ slotKey: "2026-12-18:09", label: "09:00" });
    expect(
      resolveDueHeartbeatSlot(localTime(9, 10), {
        heartbeatSlots: { "2026-12-18:09": "2026-12-18T01:04:00.000Z" },
      }),
    ).toBeNull();
    expect(
      resolveDueHeartbeatSlot(localTime(11, 0), {
        heartbeatSlots: {},
      }),
    ).toBeNull();
    expect(
      resolveDueHeartbeatSlot(localTime(23, 5), {
        heartbeatSlots: {},
      }),
    ).toEqual({ slotKey: "2026-12-18:23", label: "23:00" });

    const nowMs = Date.parse("2026-12-18T10:00:00.000Z");
    const ago = (minutes: number) => {
      // oxlint-disable-next-line effecttsgo/global-date -- deterministic ISO fixture timestamp
      return new Date(nowMs - minutes * 60 * 1000).toISOString();
    };
    const baseIssue = {
      description: "",
      teamKey: "LAB",
      stateType: "started",
    };

    const issues = [
      {
        ...baseIssue,
        id: "id-live",
        identifier: "LAB-701",
        title: "正常执行中",
        url: "https://linear.app/wenjingai/issue/LAB-701",
        stateName: "In Progress",
        labels: ["!implement", "!running"],
        updatedAt: ago(90),
      },
      {
        ...baseIssue,
        id: "id-ghost",
        identifier: "LAB-702",
        title: "进程崩溃残留锁",
        url: "https://linear.app/wenjingai/issue/LAB-702",
        stateName: "In Progress",
        labels: ["!implement", "!running"],
        updatedAt: ago(45),
      },
      {
        ...baseIssue,
        id: "id-todo",
        identifier: "LAB-703",
        title: "漏领 Todo 单",
        url: "https://linear.app/wenjingai/issue/LAB-703",
        stateName: "Todo",
        stateType: "unstarted",
        labels: ["!plan"],
        updatedAt: ago(40),
      },
      {
        ...baseIssue,
        id: "id-parent",
        identifier: "LAB-704",
        title: "父单等待子单",
        url: "https://linear.app/wenjingai/issue/LAB-704",
        stateName: "In Progress",
        labels: ["!gameplay"],
        updatedAt: ago(300),
      },
      {
        ...baseIssue,
        id: "id-stalled",
        identifier: "LAB-705",
        title: "子单滞留超时",
        url: "https://linear.app/wenjingai/issue/LAB-705",
        stateName: "In Progress",
        labels: ["!implement", "!finished"],
        updatedAt: ago(180),
      },
      {
        ...baseIssue,
        id: "id-blocked",
        identifier: "LAB-706",
        title: "阻塞待拍板",
        url: "https://linear.app/wenjingai/issue/LAB-706",
        stateName: "Blocked",
        labels: ["!implement"],
        updatedAt: ago(50),
      },
    ];

    const report = analyzeLinearHealth({
      issues,
      runningIssueKeys: new Set(["LAB-701"]),
      nowMs,
    });
    expect(report.counts.runningLocal).toBe(1);
    expect(report.ghostRunning.map((i) => i.identifier)).toEqual(["LAB-702"]);
    expect(report.staleTodo.map((i) => i.identifier)).toEqual(["LAB-703"]);
    expect(report.stalledProgress.map((i) => i.identifier)).toEqual(["LAB-705"]);
    expect(report.blockedWaiting.map((i) => i.identifier)).toEqual(["LAB-706"]);

    const cleanHeartbeat = buildWatchdogSlackMessage({
      mode: "heartbeat",
      slotLabel: "09:00",
      report: {
        counts: {
          runningLocal: 1,
          todo: 2,
          inProgress: 3,
          inReview: 0,
          blocked: 0,
          totalActive: 6,
        },
        ghostRunning: [],
        staleTodo: [],
        stalledProgress: [],
        blockedWaiting: [],
      },
      healed: [],
      anomalies: [],
    });
    expect(cleanHeartbeat.title).toBe("Linear 巡检正常（09:00）");
    expect(cleanHeartbeat.text).toContain(
      "运行中 1｜Todo 2｜In Progress 3｜In Review 0｜Blocked 0",
    );

    const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-watchdog-test-"));
    tmpDirs.push(dir);
    const removedIds: string[] = [];
    const sentCards: Array<{ readonly title: string; readonly text: string }> = [];
    const healRes = await runLinearHealthWatchdog({
      secrets: {},
      runningIssueKeys: new Set(["LAB-701"]),
      mode: "watchdog",
      stateFile: NodePath.join(dir, "watchdog-state.json"),
      nowMs,
      issuesOverride: issues.slice(0, 3),
      removeRunningLabel: async (issueId) => {
        removedIds.push(issueId);
      },
      sendSlackOverride: async (msg) => {
        sentCards.push(msg);
        return true;
      },
    });
    expect(healRes.ok).toBe(true);
    expect(healRes.sentSlack).toBe(true);
    expect(sentCards).toHaveLength(1);
    expect(sentCards[0]?.text).toContain("LAB-702");
    expect(removedIds).toEqual(["id-ghost"]);
    expect(healRes.reconcileIssueKeys).toEqual(["LAB-702", "LAB-703"]);
    expect(healRes.healed.length).toBe(2);

    const silentRes = await runLinearHealthWatchdog({
      secrets: {},
      runningIssueKeys: new Set(["LAB-701"]),
      mode: "watchdog",
      stateFile: NodePath.join(dir, "watchdog-state-clean.json"),
      nowMs,
      issuesOverride: [issues[0]!],
      sendSlackOverride: async () => true,
    });
    expect(silentRes.ok).toBe(true);
    expect(silentRes.sentSlack).toBe(false);
    expect(silentRes.summary).toContain("slack=silent");

    const manualRes = await runLinearHealthWatchdog({
      secrets: {},
      runningIssueKeys: new Set(["LAB-701"]),
      mode: "heartbeat",
      slotLabel: "手动触发",
      skipSlackNotify: true,
      stateFile: NodePath.join(dir, "watchdog-state-manual.json"),
      nowMs,
      issuesOverride: [issues[0]!],
    });
    expect(manualRes.ok).toBe(true);
    expect(manualRes.sentSlack).toBe(false);
    expect(manualRes.message?.title).toContain("手动触发");
    expect(manualRes.message?.text).toContain("运行中 1");

    expect(isSlackWatchdogCommand("巡检")).toBe(true);
    expect(isSlackWatchdogCommand("立即巡检！")).toBe(true);
    expect(isSlackWatchdogCommand("/watchdog")).toBe(true);
    expect(isSlackWatchdogCommand("自检")).toBe(true);
    expect(isSlackWatchdogCommand("帮我巡检一下 LAB-516 为什么失败")).toBe(false);
    expect(isSlackWatchdogCommand("查一下 ADP-150 状态")).toBe(false);
  });

  it("formats in-place Linear run status comments for running, completed, and failed states", () => {
    const running = buildLinearRunStatusComment({
      status: "running",
      ruleId: "delegate-implement-art",
      runnerLabel: "美术机 (192.168.8.92)",
      model: "swe-2-1-medium",
      startedAt: "2026-12-18T09:02:56.000Z",
      threadUrl: "http://127.0.0.1:3873/threads/env/t-1",
    });
    expect(running).toContain(T3_RUN_STATUS_MARKER);
    expect(running).toContain("T3 Code 执行中");
    expect(running).toContain("美术机 (192.168.8.92)");
    expect(running).toContain("[查看会话日志](http://127.0.0.1:3873/threads/env/t-1)");

    const completed = buildLinearRunStatusComment({
      status: "completed",
      ruleId: "delegate-implement",
      runnerLabel: "本机 (mac-dev)",
      model: "swe-2-1-medium",
      startedAt: "2026-12-18T09:00:00.000Z",
      finishedAt: "2026-12-18T09:42:00.000Z",
      durationSeconds: 2520,
    });
    expect(completed).toContain("T3 Code 已完成");
    expect(completed).toContain("耗时：`42m`");

    const failed = buildLinearRunStatusComment({
      status: "failed",
      ruleId: "delegate-implement",
      runnerLabel: "本机 (mac-dev)",
      startedAt: "2026-12-18T09:00:00.000Z",
      finishedAt: "2026-12-18T09:10:05.000Z",
      durationSeconds: 605,
      summary: "Timed out after 600s",
    });
    expect(failed).toContain("T3 Code 执行失败");
    expect(failed).toContain("原因：Timed out after 600s");
  });

  it("hot-reloads watchdog.yaml config and applies custom interval/enabled overrides", () => {
    const dir = makeTempBase();
    const paths = resolveRuleStorePaths(dir);
    ensureRuleStoreDirs(paths);

    expect(loadWatchdogConfigFromDisk(paths).interval_minutes).toBe(15);

    NodeFS.writeFileSync(
      paths.watchdogFile,
      [
        "enabled: true",
        "interval_minutes: 5",
        "heartbeat_hours: [10, 22]",
        "stalled_progress_minutes: 60",
      ].join("\n"),
      "utf8",
    );
    const cfg = loadWatchdogConfigFromDisk(paths);
    expect(cfg.enabled).toBe(true);
    expect(cfg.interval_minutes).toBe(5);
    expect(cfg.heartbeat_hours).toEqual([10, 22]);
    expect(cfg.stalled_progress_minutes).toBe(60);

    const stateFile = NodePath.join(paths.automationsDir, "watchdog-state.json");
    const baseMs = Date.parse("2026-12-18T03:30:00.000Z");
    NodeFS.writeFileSync(
      stateFile,
      JSON.stringify({
        lastWatchdogAtMs: baseMs,
        heartbeatSlots: {},
        anomalyNotifiedAt: {},
        autoHealAt: {},
      }),
      "utf8",
    );
    expect(shouldRunWatchdogTick(baseMs + 4 * 60 * 1000, stateFile, cfg)).toBeNull();
    expect(shouldRunWatchdogTick(baseMs + 5 * 60 * 1000, stateFile, cfg)?.mode).toBe("watchdog");
    expect(
      shouldRunWatchdogTick(baseMs + 10 * 60 * 1000, stateFile, { ...cfg, enabled: false }),
    ).toBeNull();
  });

  it("handles Slack self-update command parsing and safe update guards", async () => {
    expect(parseSlackSelfUpdateCommand("更新服务")).toEqual({ force: false });
    expect(parseSlackSelfUpdateCommand("/self-update")).toEqual({ force: false });
    expect(parseSlackSelfUpdateCommand("强制更新服务！")).toEqual({ force: true });
    expect(parseSlackSelfUpdateCommand("帮我看看为什么更新服务失败")).toBeNull();

    const busy = await runSafeSelfUpdate({ runningCount: 1, repoDir: "/tmp/fake" });
    expect(busy.ok).toBe(false);
    expect(busy.scheduleRestart).toBeUndefined();

    const dirty = await runSafeSelfUpdate({
      runningCount: 0,
      repoDir: "/tmp/fake",
      execCmd: async (_cmd, args) =>
        args[0] === "status"
          ? { ok: true, stdout: " M apps/server/src/index.ts\n", stderr: "" }
          : { ok: true, stdout: "", stderr: "" },
    });
    expect(dirty.ok).toBe(false);
    expect(dirty.title).toContain("未提交改动");

    let lockfileReset = false;
    const lockfileOnly = await runSafeSelfUpdate({
      runningCount: 0,
      repoDir: "/tmp/fake",
      execCmd: async (_cmd, args) => {
        if (args[0] === "status") return { ok: true, stdout: " M pnpm-lock.yaml\n", stderr: "" };
        if (args[0] === "checkout" && args[2] === "pnpm-lock.yaml") {
          lockfileReset = true;
          return { ok: true, stdout: "", stderr: "" };
        }
        if (args[0] === "rev-parse" && args[1] === "--abbrev-ref") {
          return { ok: true, stdout: "feat/local-receiver\n", stderr: "" };
        }
        if (args[0] === "rev-parse" && args[1] === "--short") {
          return { ok: true, stdout: "aaa1111\n", stderr: "" };
        }
        return { ok: true, stdout: "Already up to date.\n", stderr: "" };
      },
    });
    expect(lockfileReset).toBe(true);
    expect(lockfileOnly.ok).toBe(true);
    expect(lockfileOnly.updated).toBe(false);

    let headCalls = 0;
    const upToDate = await runSafeSelfUpdate({
      runningCount: 0,
      repoDir: "/tmp/fake",
      execCmd: async (_cmd, args) => {
        if (args[0] === "status") return { ok: true, stdout: "", stderr: "" };
        if (args[0] === "rev-parse" && args[1] === "--abbrev-ref") {
          return { ok: true, stdout: "feat/local-receiver\n", stderr: "" };
        }
        if (args[0] === "rev-parse" && args[1] === "--short") {
          headCalls++;
          return { ok: true, stdout: "aaa1111\n", stderr: "" };
        }
        return { ok: true, stdout: "Already up to date.\n", stderr: "" };
      },
    });
    expect(upToDate.ok).toBe(true);
    expect(upToDate.updated).toBe(false);
    expect(upToDate.scheduleRestart).toBeUndefined();
    expect(headCalls).toBe(2);

    let buildFailRestarted = false;
    let shaToggle = 0;
    const buildFailed = await runSafeSelfUpdate({
      runningCount: 0,
      repoDir: "/tmp/fake",
      execCmd: async (cmd, args) => {
        if (cmd.endsWith("vp")) return { ok: false, stdout: "", stderr: "tsc error" };
        if (args[0] === "status") return { ok: true, stdout: "", stderr: "" };
        if (args[0] === "rev-parse" && args[1] === "--abbrev-ref") {
          return { ok: true, stdout: "feat/local-receiver\n", stderr: "" };
        }
        if (args[0] === "rev-parse" && args[1] === "--short") {
          shaToggle++;
          return { ok: true, stdout: shaToggle === 1 ? "aaa1111\n" : "bbb2222\n", stderr: "" };
        }
        return { ok: true, stdout: "Updating aaa1111..bbb2222\n", stderr: "" };
      },
      scheduleRestart: () => {
        buildFailRestarted = true;
      },
    });
    expect(buildFailed.ok).toBe(false);
    expect(buildFailed.scheduleRestart).toBeUndefined();
    expect(buildFailRestarted).toBe(false);

    let restartedLabel = "";
    let shaToggleOk = 0;
    const updatedOk = await runSafeSelfUpdate({
      runningCount: 0,
      repoDir: "/tmp/fake",
      launchdLabel: "com.wjsource.t3code-server",
      execCmd: async (_cmd, args) => {
        if (args[0] === "status") return { ok: true, stdout: "", stderr: "" };
        if (args[0] === "rev-parse" && args[1] === "--abbrev-ref") {
          return { ok: true, stdout: "feat/local-receiver\n", stderr: "" };
        }
        if (args[0] === "rev-parse" && args[1] === "--short") {
          shaToggleOk++;
          return { ok: true, stdout: shaToggleOk === 1 ? "aaa1111\n" : "bbb2222\n", stderr: "" };
        }
        return { ok: true, stdout: "ok\n", stderr: "" };
      },
      scheduleRestart: (label) => {
        restartedLabel = label;
      },
    });
    expect(updatedOk.ok).toBe(true);
    expect(updatedOk.updated).toBe(true);
    expect(updatedOk.scheduleRestart).toBeDefined();
    updatedOk.scheduleRestart?.();
    expect(restartedLabel).toBe("com.wjsource.t3code-server");
  });

  it("preserves a short grace lease across restart interruption and enforces issue-wide lease locks", () => {
    const base = makeTempBase();
    const paths = resolveRuleStorePaths(base);
    ensureRuleStoreDirs(paths);

    const t0 = 1_000_000;
    acquireLease(
      paths,
      {
        ruleId: "local-review",
        issueKey: "LAB-516",
        runId: "run-old",
        kind: "local",
        expiresAtMs: t0 + 3_720_000,
      },
      t0,
    );

    // Issue-wide check blocks any other rule for LAB-516 while local-review holds a lease.
    expect(hasActiveLeaseForIssue(paths, "LAB-516", t0 + 1_000)).toBe(true);
    expect(hasActiveLeaseForIssue(paths, "LAB-999", t0 + 1_000)).toBe(false);

    // Wrong runId cannot shorten another run's lease.
    shortenLease(
      paths,
      "local-review",
      "LAB-516",
      "run-other",
      t0 + 10_000,
      RESTART_LEASE_GRACE_MS,
    );
    expect(
      hasActiveLease(paths, "local-review", "LAB-516", t0 + RESTART_LEASE_GRACE_MS + 60_000),
    ).toBe(true);

    // Shutdown interruption shortens the owning run's lease to a grace cooldown instead of deleting it.
    shortenLease(paths, "local-review", "LAB-516", "run-old", t0 + 10_000, RESTART_LEASE_GRACE_MS);
    expect(
      hasActiveLease(paths, "local-review", "LAB-516", t0 + 10_000 + RESTART_LEASE_GRACE_MS - 1),
    ).toBe(true);
    expect(hasActiveLeaseForIssue(paths, "LAB-516", t0 + 10_000 + RESTART_LEASE_GRACE_MS - 1)).toBe(
      true,
    );
    // Once the grace window expires, the lease clears so the issue can resume cleanly.
    expect(
      hasActiveLease(paths, "local-review", "LAB-516", t0 + 10_000 + RESTART_LEASE_GRACE_MS + 1),
    ).toBe(false);
    expect(hasActiveLeaseForIssue(paths, "LAB-516", t0 + 10_000 + RESTART_LEASE_GRACE_MS + 1)).toBe(
      false,
    );
  });

  it("blocks duplicate dispatch on !running, preserves remote leases on status-label churn, and rejects stale webhooks", () => {
    const localReviewRule = {
      id: "local-review",
      name: "Local Review",
      enabled: true,
      trigger: {
        source: "linear" as const,
        events: ["label_added", "reconcile"],
        when: {
          state: ["Todo", "In Progress"],
          has_labels: ["!review"],
          not_labels: ["!accepted"],
        },
      },
      action: {
        type: "thread" as const,
        provider: "devin-acp",
        model: "swe-2-1-medium",
        workspace: "readonly_repo" as const,
        prompt_file: "local-review.md",
      },
    };
    const scriptRule = {
      id: "route-review",
      name: "Route Review",
      enabled: true,
      trigger: { source: "linear" as const, events: ["reconcile"] },
      action: { type: "script" as const, script: "review_auto_merge" as const },
    };
    const humanAssistRule = {
      id: "human-decision-assist",
      name: "Human Decision Assist",
      enabled: true,
      trigger: { source: "linear" as const, events: ["status_changed"] },
      action: {
        type: "thread" as const,
        provider: "devin-acp",
        model: "swe-2-1-medium",
        workspace: "readonly_repo" as const,
        prompt_file: "human-assist.md",
      },
    };

    const runningIssue = {
      id: "issue-516",
      identifier: "LAB-516",
      title: "M2 path assets",
      description: "",
      url: "https://linear.app/wenjingai/issue/LAB-516",
      teamKey: "LAB",
      stateName: "In Progress",
      stateType: "started",
      labels: ["!review", "!running"],
    };

    expect(shouldSkipForRunningLabel(localReviewRule, runningIssue)).toBe(true);
    expect(shouldSkipForRunningLabel(scriptRule, runningIssue)).toBe(false);
    expect(shouldSkipForRunningLabel(humanAssistRule, runningIssue)).toBe(false);
    expect(
      shouldSkipForRunningLabel(localReviewRule, { ...runningIssue, labels: ["!review"] }),
    ).toBe(false);

    // Adding !running or removing !finished while !running is present must NOT wipe remote leases.
    expect(
      shouldReleaseRemoteLeasesOnEvent({
        source: "linear",
        eventType: "label_added",
        idempotencyKey: "k1",
        issue: { ...runningIssue, addedLabel: "!running" },
        rawPayload: {},
      }),
    ).toBe(false);
    expect(
      shouldReleaseRemoteLeasesOnEvent({
        source: "linear",
        eventType: "label_removed",
        idempotencyKey: "k2",
        issue: runningIssue,
        rawPayload: {},
      }),
    ).toBe(false);

    // Stage transition after !running is removed, or terminal state, DOES release remote leases.
    expect(
      shouldReleaseRemoteLeasesOnEvent({
        source: "linear",
        eventType: "label_added",
        idempotencyKey: "k3",
        issue: { ...runningIssue, labels: ["!review", "!finished"], addedLabel: "!review" },
        rawPayload: {},
      }),
    ).toBe(true);
    expect(
      shouldReleaseRemoteLeasesOnEvent({
        source: "linear",
        eventType: "label_removed",
        idempotencyKey: "k4",
        issue: { ...runningIssue, labels: ["!implement"] },
        rawPayload: {},
      }),
    ).toBe(true);
    expect(
      shouldReleaseRemoteLeasesOnEvent({
        source: "linear",
        eventType: "status_changed",
        idempotencyKey: "k5",
        issue: { ...runningIssue, stateName: "Blocked" },
        rawPayload: {},
      }),
    ).toBe(true);

    // Stale delayed webhook where !review was already swapped back to !implement or !running was added.
    expect(
      isLinearRuleStillApplicable(
        localReviewRule,
        { ...runningIssue, labels: ["!implement"] },
        false,
      ),
    ).toBe(false);
    expect(isLinearRuleStillApplicable(localReviewRule, runningIssue, false)).toBe(false);
    expect(
      isLinearRuleStillApplicable(localReviewRule, { ...runningIssue, labels: ["!review"] }, true),
    ).toBe(false);
    expect(
      isLinearRuleStillApplicable(localReviewRule, { ...runningIssue, labels: ["!review"] }, false),
    ).toBe(true);
  });

  it("does not stop running agents in handoffWatcher before the stage label actually switches away", () => {
    // While !implement is still on the issue (even if an MR comment was just posted),
    // live handoffWatcher must keep waiting so the agent can finish swapping !implement -> !review.
    expect(
      isHandoffStageCompleted("delegate-implement-art", {
        stateName: "In Progress",
        stateType: "started",
        labels: ["!game-asset", "!implement", "!running"],
      }),
    ).toBe(false);
    expect(
      isHandoffStageCompleted("delegate-implement-art", {
        stateName: "In Progress",
        stateType: "started",
        labels: ["!game-asset", "!review", "!finished"],
      }),
    ).toBe(true);
    expect(
      isHandoffStageCompleted("delegate-plan", {
        stateName: "In Progress",
        stateType: "started",
        labels: ["!plan", "!running"],
      }),
    ).toBe(false);
    expect(
      isHandoffStageCompleted("delegate-plan", {
        stateName: "In Progress",
        stateType: "started",
        labels: ["!implement"],
      }),
    ).toBe(true);
    expect(
      isHandoffStageCompleted("local-review", {
        stateName: "In Progress",
        stateType: "started",
        labels: ["!review", "!running"],
      }),
    ).toBe(false);
    expect(
      isHandoffStageCompleted("local-review", {
        stateName: "Done",
        stateType: "completed",
        labels: ["!review"],
      }),
    ).toBe(true);
    expect(
      isHandoffStageCompleted("delegate-accept", {
        stateName: "In Progress",
        stateType: "started",
        labels: ["!game-system", "!accept"],
      }),
    ).toBe(false);
    expect(
      isHandoffStageCompleted("delegate-accept", {
        stateName: "In Progress",
        stateType: "started",
        labels: ["!game-system", "!plan"],
      }),
    ).toBe(true);
  });

  it("auto-synthesizes enabled delegate-accept rule for !accept parent issues when missing on disk", () => {
    const tmpBase = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-receiver-accept-"));
    try {
      const paths = resolveRuleStorePaths(tmpBase);
      ensureRuleStoreDirs(paths);
      NodeFS.writeFileSync(
        NodePath.join(paths.rulesDir, "local-review.yaml"),
        [
          "id: local-review",
          "name: Local Review",
          "enabled: true",
          "trigger:",
          "  source: linear",
          "  events: [create, label_added, status_changed, label_removed]",
          "  when:",
          "    state: [Todo, In Progress, In Review]",
          "    has_labels: ['!review']",
          "action:",
          "  type: thread",
          "  provider: devin-acp",
          "  model: swe-2-1-medium",
          "  runtime_mode: full-access",
          "  workspace: readonly_repo",
          "  prompt_file: prompts/local_review.md",
          "  timeout_s: 3600",
        ].join("\n"),
        "utf8",
      );

      const rules = loadRulesFromDisk(paths);
      const acceptRule = rules.find((r) => r.id === "delegate-accept");
      expect(acceptRule).toBeDefined();
      expect(acceptRule?.enabled).toBe(true);

      const issue = {
        id: "issue-lab-499",
        identifier: "LAB-499",
        title: "[三波守线] M2 桌面玩具风战场与基础反馈接入",
        description: "",
        url: "https://linear.app/wenjingai/issue/LAB-499",
        teamKey: "LAB",
        stateName: "In Progress",
        stateType: "started",
        labels: ["!game-system", "!milestone-auto", "!accept"],
        addedLabel: "!accept",
      };
      expect(
        matchRule(acceptRule!, {
          source: "linear",
          eventType: "label_added",
          idempotencyKey: "lab-499-accept-label",
          issue,
          rawPayload: {},
        }),
      ).toBe(true);
      expect(
        matchRule(acceptRule!, {
          source: "linear",
          eventType: "agent_session_created",
          idempotencyKey: "lab-499-accept-session",
          issue,
          rawPayload: {},
        }),
      ).toBe(true);
    } finally {
      NodeFS.rmSync(tmpBase, { recursive: true, force: true });
    }
  });
});
