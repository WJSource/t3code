#!/usr/bin/env node
// Migrate T3 Code receiver rules/prompts to direct handoff (no !running/!finished, 0-model review_auto_merge).
// Usage: node scripts/migrate-direct-handoff.mjs [--base-dir /Volumes/wjdata/t3code-server] [--dry-run]
import * as NodeFS from "node:fs";
import * as NodeModule from "node:module";
import * as NodePath from "node:path";

const requireFromServer = NodeModule.createRequire(
  new URL("../apps/server/package.json", import.meta.url),
);
const YAML = requireFromServer("yaml");

const args = process.argv.slice(2);
const dryRun = args.includes("--dry-run");
const baseDirIdx = args.indexOf("--base-dir");
const baseDir =
  baseDirIdx >= 0 && args[baseDirIdx + 1]
    ? args[baseDirIdx + 1]
    : process.env.T3CODE_HOME || "/Volumes/wjdata/t3code-server";

const automationsDir = NodePath.join(baseDir, "automations");
const rulesDir = NodePath.join(automationsDir, "rules");
const archiveDir = NodePath.join(rulesDir, "_retired");

const OBSOLETE_RULE_IDS = new Set([
  "route-plan",
  "route-implement",
  "route-triage",
  "auto-in-progress",
]);

const DIRECT_HANDOFF_RULES = new Set([
  "delegate-plan",
  "delegate-implement",
  "delegate-implement-art",
  "delegate-triage",
  "local-review",
]);

const log = (msg) => console.log(`[migrate-direct-handoff]${dryRun ? " [dry-run]" : ""} ${msg}`);

if (!NodeFS.existsSync(rulesDir)) {
  console.error(`Rules dir not found: ${rulesDir}`);
  process.exit(1);
}

const ruleFiles = NodeFS.readdirSync(rulesDir)
  .filter((f) => f.endsWith(".yaml") || f.endsWith(".yml"))
  .toSorted();

for (const fileName of ruleFiles) {
  const fullPath = NodePath.join(rulesDir, fileName);
  const raw = NodeFS.readFileSync(fullPath, "utf8");
  const rule = YAML.parse(raw);
  if (!rule || typeof rule.id !== "string") continue;

  if (OBSOLETE_RULE_IDS.has(rule.id)) {
    const dest = NodePath.join(archiveDir, fileName);
    log(`archive obsolete rule ${rule.id} -> _retired/${fileName}`);
    if (!dryRun) {
      NodeFS.mkdirSync(archiveDir, { recursive: true });
      NodeFS.renameSync(fullPath, dest);
    }
    continue;
  }

  if (rule.id === "dingtalk-blocked-notify") {
    const updated = {
      ...rule,
      name: "钉钉提醒（方案就绪 / 人工验收）",
      enabled: true,
      description:
        "由 human-decision-assist 生成方案后链式触发（Blocked 场景），或监听 !review 需人工验收工单直接触发，发送带处理 Agent 直达链接的钉钉卡片。",
      trigger: {
        source: "linear",
        events: ["status_changed", "label_added"],
        when: {
          state: ["Todo", "In Progress", "In Review"],
          has_labels: ["!review"],
        },
      },
      action: {
        type: "script",
        script: "dingtalk_notify",
      },
    };
    log(`update dingtalk-blocked-notify for human-decision-assist chaining (${fileName})`);
    if (!dryRun) {
      NodeFS.writeFileSync(fullPath, YAML.stringify(updated), "utf8");
    }
    continue;
  }

  if (rule.id === "route-review") {
    const updated = {
      id: "route-review",
      name: "评审自动合单关单（0模型）",
      enabled: true,
      description:
        "监听 Linear 人工验收(!accepted)/状态变更与定时补漏，校验评审通过 + CI 绿灯后自动去 WIP、合并 MR 并关闭 Linear 工单。",
      trigger: {
        source: "linear",
        events: ["label_added", "status_changed"],
        when: {
          state: ["Todo", "In Progress", "In Review"],
          has_labels: ["!review"],
          not_labels: ["!git-permission-denied"],
        },
      },
      action: {
        type: "script",
        script: "review_auto_merge",
      },
    };
    log(`rewrite route-review -> 0-model script review_auto_merge (${fileName})`);
    if (!dryRun) {
      NodeFS.writeFileSync(fullPath, YAML.stringify(updated), "utf8");
    }
    continue;
  }

  if (rule.id === "parent-acceptance") {
    const updated = {
      id: "parent-acceptance",
      name: "Linear · 子单完成自动推进父单进入 !review（0 模型）",
      enabled: true,
      description:
        "0 模型确定性规则：子单变为 Done 且父单所有子单均已终态时，自动给父单原子添加 !review，交由统一的 local-review → route-review 闭环整体验收与关单。",
      trigger: {
        source: "linear",
        events: ["status_changed"],
        when: {
          state: "Done",
        },
      },
      action: {
        type: "script",
        script: "linear_parent_enter_review",
      },
    };
    log(`rewrite parent-acceptance -> 0-model script linear_parent_enter_review (${fileName})`);
    if (!dryRun) {
      NodeFS.writeFileSync(fullPath, YAML.stringify(updated), "utf8");
    }
    continue;
  }

  if (rule.id === "dingtalk-notify") {
    let changed = false;
    if (rule.trigger?.when?.added_label) {
      delete rule.trigger.when.added_label;
      changed = true;
    }
    if (rule.trigger?.when?.not_labels) {
      rule.trigger.when.not_labels = rule.trigger.when.not_labels.filter(
        (l) => l !== "!running" && l !== "!finished",
      );
      if (rule.trigger.when.not_labels.length === 0) delete rule.trigger.when.not_labels;
      changed = true;
    }
    if (changed) {
      log(`update dingtalk-notify trigger (${fileName})`);
      if (!dryRun) NodeFS.writeFileSync(fullPath, YAML.stringify(rule), "utf8");
    }
    continue;
  }

  if (DIRECT_HANDOFF_RULES.has(rule.id)) {
    const when = rule.trigger?.when ?? {};
    if (Array.isArray(when.not_labels)) {
      when.not_labels = when.not_labels.filter((l) => l !== "!running" && l !== "!finished");
      if (when.not_labels.length === 0) delete when.not_labels;
    }
    if (
      rule.id === "delegate-implement" &&
      rule.action?.on_success?.enqueue_rule === "local-review"
    ) {
      delete rule.action.on_success;
    }
    if (rule.id === "local-review") {
      rule.action.on_success = { enqueue_rule: "route-review" };
      if ((rule.action?.timeout_s ?? 0) < 3600) {
        rule.action.timeout_s = 3600;
      }
      if (rule.action?.provider === "devin-acp" && rule.action?.model === "swe-2-1-low") {
        rule.action.model = "swe-2-1-medium";
      }
    }
    if (rule.action?.on_failure?.remove_label === "!running") {
      delete rule.action.on_failure.remove_label;
    }
    if (rule.id === "delegate-plan" && (rule.action?.timeout_s ?? 0) < 3600) {
      rule.action.timeout_s = 3600;
    }
    if (rule.id === "delegate-implement" && (rule.action?.timeout_s ?? 0) < 7200) {
      rule.action.timeout_s = 7200;
    }
    if (rule.id === "delegate-implement-art") {
      if ((rule.action?.timeout_s ?? 0) < 7200) {
        rule.action.timeout_s = 7200;
      }
      if (rule.action?.type === "remote_target" && (rule.action.lease_ttl_s ?? 0) < 7200) {
        rule.action.lease_ttl_s = 7200;
      }
    }
    if (rule.action?.type === "thread" || rule.action?.type === "remote_target") {
      rule.action.auto_set_in_progress = true;
    }
    if (rule.action?.type === "remote_target" && !rule.action.lease_ttl_s) {
      rule.action.lease_ttl_s = 1800;
    }
    rule.trigger.when = when;
    log(`update execution rule ${rule.id} (${fileName})`);
    if (!dryRun) {
      NodeFS.writeFileSync(fullPath, YAML.stringify(rule), "utf8");
    }
  }
}

const gitlabReviewRulePath = NodePath.join(rulesDir, "26-route-review-gitlab.yaml");
const gitlabReviewRule = {
  id: "route-review-gitlab",
  name: "评审自动合单关单（GitLab CI 触发）",
  enabled: true,
  description: "监听 GitLab Pipeline 成功与 MR 评论，即时触发 0 模型 review_auto_merge 合单关单。",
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
log(`write GitLab CI trigger rule -> ${NodePath.basename(gitlabReviewRulePath)}`);
if (!dryRun) {
  NodeFS.writeFileSync(gitlabReviewRulePath, YAML.stringify(gitlabReviewRule), "utf8");
}

const milestoneAdvanceRulePath = NodePath.join(rulesDir, "27-milestone-advance.yaml");
const milestoneAdvanceRule = {
  id: "milestone-advance",
  name: "里程碑验收通过自动推进下一里程碑",
  enabled: true,
  description:
    "监听顶层 !gameplay 里程碑父单带 !accepted 且转 Done，幂等创建下一里程碑（M1→M2、M2→M3）父单并直接放入 Todo（不继承 !milestone-auto）。",
  trigger: {
    source: "linear",
    events: ["status_changed", "label_added"],
    when: {
      state: "Done",
      has_labels: ["!gameplay", "!accepted"],
    },
  },
  action: {
    type: "script",
    script: "linear_milestone_advance",
  },
};
log(`write milestone advance rule -> ${NodePath.basename(milestoneAdvanceRulePath)}`);
if (!dryRun) {
  NodeFS.writeFileSync(milestoneAdvanceRulePath, YAML.stringify(milestoneAdvanceRule), "utf8");
}

const promptsDir = NodePath.join(automationsDir, "prompts");
const humanDecisionPromptRel = "prompts/human-decision-assist.md";
const humanDecisionPromptPath = NodePath.join(automationsDir, humanDecisionPromptRel);
const humanDecisionPromptContent = `# 阻塞 / 待决工单人工协同处理（方案先行，拍板代办）

你是负责人的专属工单处理 Agent。当 Linear 工单进入 \`Blocked\` 需要负责人介入时，本会话会自动启动，并在整理好方案后通过钉钉通知负责人一键直达本对话。

## 首轮任务（整理现状与可选方案，严禁擅自改动工单）
1. 只读核对当前 Linear 工单（拉取描述、最近评论、子单列表、关联 MR/CI 与最近失败原因）。
2. **严禁在首轮擅自修改 Linear 工单状态、标签、建子单或合并 MR**。
3. 在本对话中用中文输出简明结构化简报（不要废话、不要贴大段日志）：
   - **当前现状**：1~3 句话说明卡点与关键事实（例如规划其实已写完只是超时、缺少某权限、某测试失败、或等待范围拍板）。
   - **可选方案（方案 A / B / C）**：给出 2~3 个具体可执行方案，每项一行说明做法、影响与取舍，并标出推荐方案。
   - **下一步提示**：明确告知负责人「直接回复方案编号（如“方案 A”）或补充修改意见，我立刻帮你处理 Linear 工单并推进」。
4. 输出完毕后立即结束本轮 Turn（不要继续等待或轮询）。

## 负责人回复拍板后的执行任务
1. 当负责人在本对话中回复选定方案或修改意见后，严格按其决定执行全部 Linear 与仓库相关收口操作（例如：创建子单、配置 \`blocks\` 依赖、调整状态与标签、解除 \`Blocked\`、写回清晰的拍板回执评论）。
2. 完成后核对下游自动化（如 \`delegate-plan\` / \`delegate-implement\` / \`route-review\`）是否已正常接手，并向负责人简明汇报结果与新建工单链接。
`;
log(`write human decision prompt -> ${humanDecisionPromptRel}`);
if (!dryRun) {
  NodeFS.mkdirSync(promptsDir, { recursive: true });
  NodeFS.writeFileSync(humanDecisionPromptPath, humanDecisionPromptContent, "utf8");
}

const humanDecisionRulePath = NodePath.join(rulesDir, "28-human-decision-assist.yaml");
const humanDecisionRule = {
  id: "human-decision-assist",
  name: "Linear · 阻塞工单方案整理与人工拍板协同",
  enabled: true,
  description:
    "监听工单进入 Blocked，自动起一个专属 Agent Thread 整理现状与可选方案；完成后链式触发钉钉提醒（附本 Thread 一键直达链接），负责人拍板后由该 Agent 代办 Linear 操作。",
  trigger: {
    source: "linear",
    events: ["status_changed", "label_added"],
    when: {
      state: ["Blocked"],
    },
  },
  action: {
    type: "thread",
    provider: "devin-acp",
    model: "swe-2-1-medium",
    runtime_mode: "full-access",
    workspace: "readonly_repo",
    prompt_file: humanDecisionPromptRel,
    auto_archive_thread: false,
    auto_set_in_progress: false,
    timeout_s: 600,
    on_success: {
      enqueue_rule: "dingtalk-blocked-notify",
    },
    on_failure: {
      notify_dingtalk: true,
    },
  },
};
log(`write human decision assist rule -> ${NodePath.basename(humanDecisionRulePath)}`);
if (!dryRun) {
  NodeFS.writeFileSync(humanDecisionRulePath, YAML.stringify(humanDecisionRule), "utf8");
}

const HANDOFF_SNIPPETS_BY_RULE = {
  "delegate-plan": `
## 阶段交接（直连无分流，已移除 !running / !finished，覆盖旧 linear-session-labels 规则）
- **严禁**添加、修改或依赖 \`!running\` / \`!finished\` 标签（本指令优先级高于旧 \`linear-session-labels\` 插件规则）；T3 Code 已自动管理运行态并将工单置为 \`In Progress\`。
- **单单颗粒度约束（防超时）**：拆分 \`!game-asset\` 美术子单时，每张子单严格控制在 **3–5 组核心资产以内**（如战场底图/路径、塔与敌人精灵、基础 UI 与音效分单），严禁把整阶段全量美术塞进一张单。
- **新建子单必填字段（防孤儿单卡死）**：建子单时**必须**继承父单的 \`projectId\`、\`projectMilestoneId\` 与 \`!milestone-auto\`（若父单有），且**必须带阶段标签**：直接实施子单（如 \`!document\` / \`!game-feature\` / \`!game-config\` / \`!game-asset\`）必带 \`!implement\`，仍需规划的父单型子单（\`!gameplay\` / \`!game-system\`）必带 \`!plan\`，严禁建出无阶段标签的子单。
- **技术契约收口归属（防系统父单验收卡 Blocked）**：凡本轮规划在 \`spec/systems/*.md\` 冻结或新增了状态为 \`待实现\` 的技术契约（如 \`CT-xx\`），**必须**把「在实现完成后将该契约状态由 \`待实现\` 改为 \`生效\` 并通过 \`ops/design/tech-contract-check.py\`」明确写入对应落地实现子单（最后一张实现该契约的 \`!game-feature\` / \`!game-config\` 子单）的验收条件中，禁止留给只读整体验收的父单。
- 规划完成并写回原单评论后，使用**单次** Linear API 更新直接完成阶段交接，然后立即结束 Turn：
  - **直接实施**：一次性移除 \`!plan\` 并添加 \`!implement\`（保留其他标签）。
  - **拆分子单**：若工单带 \`!milestone-auto\` 或方案已确认，直接按 \`work-breakdown\` 建好子单后移除 \`!plan\`；需人工拍板时保留 \`!plan\` 并将状态设为 \`Blocked\`。
  - **需独立调查**：写明故障现象与待查问题后，一次性移除 \`!plan\` 并添加 \`!triage\`。
`,
  "delegate-implement": `
## 阶段交接（直连无分流，已移除 !running / !finished，覆盖旧 linear-session-labels 规则）
- **严禁**添加、修改或依赖 \`!running\` / \`!finished\` 标签（本指令优先级高于旧 \`linear-session-labels\` 插件规则）；T3 Code 已自动管理运行态并将工单置为 \`In Progress\`。
- **父单集成分支规则**：若上下文给出「目标合并分支（MR target_branch）」为父单集成分支（\`integration/<parent-id>\`），创建 MR 时 \`target_branch\` **必须**设为该集成分支，严禁直接提向 \`master\`。
- 推送分支、创建/更新 MR（交付就绪时去掉 \`WIP:\` 前缀）并将交付摘要写回 Linear 评论后，使用**单次** Linear API 更新直接完成交接，然后**立即结束 Turn**（严禁等待 GitLab CI 跑完）：
  - **交付完成**：一次性移除 \`!implement\` 并添加 \`!review\`（若原单残留 \`!running\`/\`!finished\` 一并移除）。
  - **遇故障需独立调查**：写明现象与证据后，一次性移除 \`!implement\` 并添加 \`!triage\`。
  - **需人工决策/缺权限**：写明阻塞原因并将状态设为 \`Blocked\`（保留 \`!implement\`）。
`,
  "delegate-implement-art": `
## 阶段交接（直连无分流，已移除 !running / !finished，覆盖旧 linear-session-labels 规则）
- **严禁**添加、修改或依赖 \`!running\` / \`!finished\` 标签（本指令优先级高于旧 \`linear-session-labels\` 插件规则）；T3 Code 已自动管理运行态并将工单置为 \`In Progress\`。
- **父单集成分支规则**：若上下文给出「目标合并分支（MR target_branch）」为父单集成分支（\`integration/<parent-id>\`），创建 MR 时 \`target_branch\` **必须**设为该集成分支，严禁直接提向 \`master\`。
- 推送分支、创建/更新 MR（**交付就绪时必须去掉 \`WIP:\` 前缀**）并将交付摘要写回 Linear 评论后，使用**单次** Linear API 更新直接完成交接，然后**立即结束 Turn**（严禁等待 GitLab CI 跑完，也严禁在已存在完整 MR 时只评论不换标签）：
  - **交付完成**：一次性移除 \`!implement\` 并添加 \`!review\`（若原单残留 \`!running\`/\`!finished\` 一并移除）。
  - **遇故障需独立调查**：写明现象与证据后，一次性移除 \`!implement\` 并添加 \`!triage\`。
  - **需人工决策/缺权限**：写明阻塞原因并将状态设为 \`Blocked\`（保留 \`!implement\`）。
`,
  "delegate-triage": `
## 阶段交接（直连无分流，已移除 !running / !finished，覆盖旧 linear-session-labels 规则）
- **严禁**添加、修改或依赖 \`!running\` / \`!finished\` 标签（本指令优先级高于旧 \`linear-session-labels\` 插件规则）；T3 Code 已自动管理运行态并将工单置为 \`In Progress\`。
- 根因与修复方案写回 Linear 评论后，使用**单次** Linear API 更新直接交接，然后立即结束 Turn：
  - **明确可修**：一次性移除 \`!triage\` 并添加 \`!implement\`（或需重规划则添加 \`!plan\`，若已无问题待复核则添加 \`!review\`）。
  - **需人工处理/外部依赖**：保留 \`!triage\` 并将状态设为 \`Blocked\`。
`,
  "local-review": `
## 阶段交接（直连无分流，已移除 !running / !finished，覆盖旧 linear-session-labels 规则）
- **严禁**添加、修改或依赖 \`!running\` / \`!finished\` 标签（本指令优先级高于旧 \`linear-session-labels\` 插件规则）；T3 Code 已自动管理运行态。
- **高效评审原则（防超时）**：本 Prompt 已直接注入所需 Skill 正文及 MR 完整 Diff / CI 实况，**严禁重复调用 \`skill\` 工具**，也无需重复探索无关目录；请直接对照验收条件核验 diff 与 CI，在 2–4 步内给出明确结论并结束 Turn。
- **契约生效兜底核验**：评审实现子单（尤其是负责落地某 \`待实现\` 技术契约的最后一张子单）时，顺手核对其负责的 \`spec/systems/*.md\` 契约条目是否已改为 \`生效\`；若漏改，直接在子单阶段给出 \`Request Changes\` 退回 \`!implement\` 补齐，避免拖到父单整体验收才卡成 \`Blocked\`。
- **严禁**在本评审会话内自行调用 GitLab API 去 WIP、合并 MR、贴 \`!git-permission-denied\` 或把工单设为 \`Done\`（覆盖上文任何要求评审会话自行合单的旧指引）；合并与关单统一由 T3 Code 的 0 模型 \`route-review\` 使用本机 Maintainer Token 执行。
- 若本单是父单（\`!game-system\` / \`!gameplay\`）：按对应父单 Skill 做整体验收核对，优先核验父单集成分支总 MR（\`integration/<parent-id> → master\`）、全部子单终态及验收场景/技术契约齐备。
- 完成评审/验收后在 Linear 写明清晰结论（含 \`评审结论：Approve\` 或 \`评审结论：Request Changes\`），并立即结束 Turn：
  - **Approve**：保留 \`!review\` 标签不动，直接结束 Turn；T3 Code 会自动触发 \`route-review\` 在 CI 绿灯（及需要时的 \`!accepted\`）后去 WIP、合并 MR 并关单（无 MR 的父单会直接关单，需人工验收的会发钉钉提醒等 \`!accepted\`）。
  - **Request Changes（子单）**：使用**单次** Linear API 更新移除 \`!review\` 并添加 \`!implement\`。
  - **Request Changes（带 \`!milestone-auto\` 的系统父单 · 已冻结设计内的漏项/缺陷自愈）**：若缺口明确属于**已冻结设计/技术契约内的漏项或缺陷**（不涉及改需求范围或设计冲突），且父单此前未反复打回 ≥2 次，**严禁转 \`Blocked\` 找人放行**；直接在 Linear 于本父单下创建 1 张修复子单（设 \`parentId\` = 本父单，继承 \`projectId\` / \`projectMilestoneId\` / \`!milestone-auto\`，状态直接设为 **\`Todo\`**，标签带 \`!bug-fix\` + \`!implement\` + \`!devin\` + \`!local-swe21\`，写明目标合入 \`integration/<parent-id>\` 与明确验收条件），同时移除本父单的 \`!review\`（保持 \`In Progress\`，待子单 \`Done\` 后由 \`parent-acceptance\` 自动重送父单进 \`!review\`）。
  - **需人工裁决 / 范围冲突 / 反复打回 ≥2 次（防静默卡住）**：仅在需要改需求范围、存在设计冲突、缺权限或父单反复打回 ≥2 次时，写明缺口与恢复条件，保留 \`!review\` 并**必须将状态设为 \`Blocked\`**（自动触发钉钉提醒），严禁静默留在 \`In Progress\`。
`,
};

const MARKER = "## 阶段交接（直连无分流，已移除 !running / !finished";
const migratedPrompts = new Set();
for (const fileName of NodeFS.readdirSync(rulesDir).filter(
  (f) => f.endsWith(".yaml") || f.endsWith(".yml"),
)) {
  const rule = YAML.parse(NodeFS.readFileSync(NodePath.join(rulesDir, fileName), "utf8"));
  if (!rule || typeof rule.id !== "string") continue;
  const snippet = HANDOFF_SNIPPETS_BY_RULE[rule.id];
  const promptRel = rule.action?.prompt_file;
  if (!snippet || typeof promptRel !== "string") continue;
  const fullPath = NodePath.isAbsolute(promptRel)
    ? promptRel
    : NodePath.join(automationsDir, promptRel);
  if (migratedPrompts.has(fullPath) || !NodeFS.existsSync(fullPath)) continue;
  migratedPrompts.add(fullPath);
  const current = NodeFS.readFileSync(fullPath, "utf8");
  const markerIdx = current.indexOf(MARKER);
  const nextContent =
    markerIdx >= 0
      ? `${current.slice(0, markerIdx).trimEnd()}\n\n${snippet.trim()}\n`
      : `${current.trimEnd()}\n\n${snippet.trim()}\n`;
  if (nextContent === current) {
    log(`prompt already up to date: ${promptRel}`);
    continue;
  }
  log(
    `${markerIdx >= 0 ? "update" : "append"} direct-handoff instructions in prompt: ${promptRel}`,
  );
  if (!dryRun) {
    NodeFS.writeFileSync(fullPath, nextContent, "utf8");
  }
}

log("done.");
