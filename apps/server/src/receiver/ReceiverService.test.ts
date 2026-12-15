// oxlint-disable effecttsgo/node-builtin-import -- temp filesystem fixtures for unit tests
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { afterEach, describe, expect, it } from "@effect/vitest";

import {
  matchRule,
  normalizeGitLabWebhook,
  normalizeLinearWebhook,
  resolveRepoForText,
  verifyLinearSignature,
} from "./matcher.ts";
import {
  buildSkillInjectionBlock,
  ensureRuleStoreDirs,
  loadRulesFromDisk,
  resolveActionSkills,
  resolveRuleStorePaths,
  updateRuleOnDisk,
} from "./ruleStore.ts";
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
});
