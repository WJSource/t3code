// oxlint-disable effecttsgo/node-builtin-import -- receiver external YAML/JSON rule store on disk
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as YAML from "yaml";
import {
  isDisallowedProvider,
  type ReceiverReposConfig,
  type ReceiverRule,
  type ReceiverRulePatch,
  type ReceiverRunRecord,
  type ReceiverThreadAction,
} from "./types.ts";

const DEFAULT_REPOS_CONFIG: ReceiverReposConfig = {
  gitlab_base: "http://192.168.0.11",
  default_workspace: "/Volumes/wjdata/t3code-server/workspace",
  aliases: {},
};

export interface ReceiverSecrets {
  readonly linear_api_key?: string;
  readonly linear_webhook_secret?: string;
  readonly linear_agent_token?: string;
  readonly linear_agent_client_id?: string;
  readonly linear_agent_client_secret?: string;
  readonly linear_agent_webhook_secret?: string;
  readonly gitlab_webhook_token?: string;
  readonly receiver_token?: string;
  readonly dingtalk_webhook_url?: string;
  readonly slack_webhook_url?: string;
  readonly slack_app_token?: string;
  readonly slack_bot_token?: string;
  readonly slack_channel_id?: string;
  readonly slack_allowed_users?: string;
  readonly slack_agent_model?: string;
  readonly slack_agent_cwd?: string;
  readonly gitlab_token?: string;
  readonly dotmail_to?: string;
  readonly dotmail_webhook_url?: string;
  readonly dotmail_webhook_token?: string;
  readonly dotmail_proxy_url?: string;
  readonly dotmail_smtp_host?: string;
  readonly dotmail_smtp_port?: number;
  readonly dotmail_smtp_user?: string;
  readonly dotmail_smtp_pass?: string;
}

export interface WatchdogConfig {
  readonly enabled: boolean;
  readonly interval_minutes: number;
  readonly heartbeat_hours: ReadonlyArray<number>;
  readonly ghost_running_minutes: number;
  readonly stale_todo_minutes: number;
  readonly stalled_progress_minutes: number;
  readonly blocked_waiting_minutes: number;
  readonly auto_heal_cooldown_minutes: number;
  readonly anomaly_cooldown_minutes: number;
}

export const DEFAULT_WATCHDOG_CONFIG: WatchdogConfig = {
  enabled: true,
  interval_minutes: 15,
  heartbeat_hours: [9, 14, 19, 23],
  ghost_running_minutes: 30,
  stale_todo_minutes: 30,
  stalled_progress_minutes: 120,
  blocked_waiting_minutes: 30,
  auto_heal_cooldown_minutes: 120,
  anomaly_cooldown_minutes: 240,
};

export interface RuleStorePaths {
  readonly automationsDir: string;
  readonly rulesDir: string;
  readonly promptsDir: string;
  readonly skillsDir: string;
  readonly reposFile: string;
  readonly runsFile: string;
  readonly leasesFile: string;
  readonly secretsFile: string;
  readonly watchdogFile: string;
  readonly defaultWorkspaceDir: string;
}

export const resolveRuleStorePaths = (baseDir: string): RuleStorePaths => {
  const automationsDir = NodePath.join(baseDir, "automations");
  return {
    automationsDir,
    rulesDir: NodePath.join(automationsDir, "rules"),
    promptsDir: NodePath.join(automationsDir, "prompts"),
    skillsDir: NodePath.join(automationsDir, "skills"),
    reposFile: NodePath.join(automationsDir, "repos.yaml"),
    runsFile: NodePath.join(automationsDir, "runs.jsonl"),
    leasesFile: NodePath.join(automationsDir, "leases.json"),
    secretsFile: NodePath.join(automationsDir, "secrets.json"),
    watchdogFile: NodePath.join(automationsDir, "watchdog.yaml"),
    defaultWorkspaceDir: NodePath.join(baseDir, "workspace"),
  };
};

export const ensureRuleStoreDirs = (paths: RuleStorePaths): void => {
  NodeFS.mkdirSync(paths.rulesDir, { recursive: true });
  NodeFS.mkdirSync(paths.promptsDir, { recursive: true });
  NodeFS.mkdirSync(paths.skillsDir, { recursive: true });
  NodeFS.mkdirSync(paths.defaultWorkspaceDir, { recursive: true });
};

const isRuleFile = (name: string): boolean =>
  name.endsWith(".yaml") || name.endsWith(".yml") || name.endsWith(".json");

export const loadRulesFromDisk = (paths: RuleStorePaths): ReadonlyArray<ReceiverRule> => {
  if (!NodeFS.existsSync(paths.rulesDir)) return [];
  const entries = NodeFS.readdirSync(paths.rulesDir).filter(isRuleFile).toSorted();
  const rules: Array<ReceiverRule> = [];
  for (const fileName of entries) {
    const fullPath = NodePath.join(paths.rulesDir, fileName);
    try {
      const raw = NodeFS.readFileSync(fullPath, "utf8");
      const parsed = (
        fileName.endsWith(".json") ? JSON.parse(raw) : YAML.parse(raw)
      ) as Partial<ReceiverRule> | null;
      if (!parsed || typeof parsed.id !== "string" || !parsed.trigger || !parsed.action) continue;
      if (parsed.action.type === "thread" && isDisallowedProvider(parsed.action.provider)) {
        continue;
      }
      rules.push({
        id: parsed.id,
        name: parsed.name ?? parsed.id,
        enabled: parsed.enabled !== false,
        ...(parsed.description !== undefined ? { description: parsed.description } : {}),
        trigger: parsed.trigger,
        action: parsed.action,
      });
    } catch {
      // Skip malformed rule file rather than taking down the server.
    }
  }
  const hasAcceptRule = rules.some(
    (r) =>
      r.id === "delegate-accept" ||
      Boolean(r.trigger.when?.has_labels?.includes("!accept")) ||
      r.trigger.when?.added_label === "!accept",
  );
  if (!hasAcceptRule) {
    const reviewRule = rules.find(
      (r) => r.id === "local-review" && r.trigger.source === "linear" && r.action.type === "thread",
    );
    if (reviewRule && reviewRule.action.type === "thread") {
      rules.push({
        id: "delegate-accept",
        name: "Linear · 父单整体验收（Accept）",
        enabled: true,
        description:
          "父单（!game-system / !gameplay）所有子单完成后进入 !accept，启动本地整体验收 Thread 核验集成分支与整体验收条件并通过 autodev-handoff 收口。",
        trigger: {
          source: "linear",
          events: ["create", "label_added", "status_changed", "label_removed"],
          when: {
            state: ["Todo", "In Progress", "In Review"],
            has_labels: ["!accept"],
            not_labels: ["!git-permission-denied"],
          },
        },
        action: {
          type: "thread",
          provider: reviewRule.action.provider,
          model: reviewRule.action.model,
          ...(reviewRule.action.runtime_mode
            ? { runtime_mode: reviewRule.action.runtime_mode }
            : {}),
          workspace: "readonly_repo",
          prompt_file: "prompts/local_accept.md",
          skills: ["review", "gitlab-merge-request"],
          skill_from_deliver_type: true,
          timeout_s: reviewRule.action.timeout_s ?? 3600,
          ...(reviewRule.action.on_failure ? { on_failure: reviewRule.action.on_failure } : {}),
          auto_set_in_progress: true,
        },
      });
    }
  }
  return rules;
};

export const updateRuleOnDisk = (
  paths: RuleStorePaths,
  ruleId: string,
  patch: ReceiverRulePatch,
): ReceiverRule | null => {
  if (!NodeFS.existsSync(paths.rulesDir)) return null;
  if (patch.provider !== undefined && isDisallowedProvider(patch.provider)) {
    throw new Error(`Provider "${patch.provider}" is disallowed by receiver policy.`);
  }
  const entries = NodeFS.readdirSync(paths.rulesDir).filter(isRuleFile).toSorted();
  for (const fileName of entries) {
    const fullPath = NodePath.join(paths.rulesDir, fileName);
    const raw = NodeFS.readFileSync(fullPath, "utf8");
    const parsed = (
      fileName.endsWith(".json") ? JSON.parse(raw) : YAML.parse(raw)
    ) as ReceiverRule | null;
    if (!parsed || parsed.id !== ruleId) continue;

    const nextAction =
      parsed.action.type === "thread"
        ? {
            ...parsed.action,
            ...(patch.provider !== undefined ? { provider: patch.provider } : {}),
            ...(patch.model !== undefined ? { model: patch.model } : {}),
            ...(patch.workspace !== undefined ? { workspace: patch.workspace } : {}),
            ...(patch.timeout_s !== undefined ? { timeout_s: patch.timeout_s } : {}),
            ...(patch.skills !== undefined ? { skills: patch.skills } : {}),
            ...(patch.skill_from_deliver_type !== undefined
              ? { skill_from_deliver_type: patch.skill_from_deliver_type }
              : {}),
          }
        : parsed.action;

    const updated: ReceiverRule = {
      ...parsed,
      ...(patch.enabled !== undefined ? { enabled: patch.enabled } : {}),
      action: nextAction,
    };

    const serialized = fileName.endsWith(".json")
      ? `${JSON.stringify(updated, null, 2)}\n`
      : YAML.stringify(updated);
    const tmpPath = `${fullPath}.tmp.${process.pid}`;
    NodeFS.writeFileSync(tmpPath, serialized, "utf8");
    NodeFS.renameSync(tmpPath, fullPath);
    return updated;
  }
  return null;
};

const positiveMinutes = (value: unknown, fallback: number): number =>
  typeof value === "number" && Number.isFinite(value) && value >= 1 ? value : fallback;

export const loadWatchdogConfigFromDisk = (paths: RuleStorePaths): WatchdogConfig => {
  const candidates = [
    paths.watchdogFile,
    NodePath.join(paths.automationsDir, "watchdog.yml"),
    NodePath.join(paths.automationsDir, "watchdog.json"),
  ];
  const filePath = candidates.find((p) => NodeFS.existsSync(p));
  if (!filePath) return DEFAULT_WATCHDOG_CONFIG;
  try {
    const raw = NodeFS.readFileSync(filePath, "utf8");
    const parsed = (
      filePath.endsWith(".json") ? JSON.parse(raw) : YAML.parse(raw)
    ) as Partial<WatchdogConfig> | null;
    if (!parsed || typeof parsed !== "object") return DEFAULT_WATCHDOG_CONFIG;
    const hours = Array.isArray(parsed.heartbeat_hours)
      ? parsed.heartbeat_hours.filter(
          (h): h is number => typeof h === "number" && Number.isInteger(h) && h >= 0 && h <= 23,
        )
      : [...DEFAULT_WATCHDOG_CONFIG.heartbeat_hours];
    return {
      enabled: parsed.enabled !== false,
      interval_minutes: positiveMinutes(
        parsed.interval_minutes,
        DEFAULT_WATCHDOG_CONFIG.interval_minutes,
      ),
      heartbeat_hours: hours,
      ghost_running_minutes: positiveMinutes(
        parsed.ghost_running_minutes,
        DEFAULT_WATCHDOG_CONFIG.ghost_running_minutes,
      ),
      stale_todo_minutes: positiveMinutes(
        parsed.stale_todo_minutes,
        DEFAULT_WATCHDOG_CONFIG.stale_todo_minutes,
      ),
      stalled_progress_minutes: positiveMinutes(
        parsed.stalled_progress_minutes,
        DEFAULT_WATCHDOG_CONFIG.stalled_progress_minutes,
      ),
      blocked_waiting_minutes: positiveMinutes(
        parsed.blocked_waiting_minutes,
        DEFAULT_WATCHDOG_CONFIG.blocked_waiting_minutes,
      ),
      auto_heal_cooldown_minutes: positiveMinutes(
        parsed.auto_heal_cooldown_minutes,
        DEFAULT_WATCHDOG_CONFIG.auto_heal_cooldown_minutes,
      ),
      anomaly_cooldown_minutes: positiveMinutes(
        parsed.anomaly_cooldown_minutes,
        DEFAULT_WATCHDOG_CONFIG.anomaly_cooldown_minutes,
      ),
    };
  } catch {
    return DEFAULT_WATCHDOG_CONFIG;
  }
};

export const loadReposConfigFromDisk = (paths: RuleStorePaths): ReceiverReposConfig => {
  if (!NodeFS.existsSync(paths.reposFile)) {
    return {
      ...DEFAULT_REPOS_CONFIG,
      default_workspace: paths.defaultWorkspaceDir,
    };
  }
  try {
    const raw = NodeFS.readFileSync(paths.reposFile, "utf8");
    const parsed = YAML.parse(raw) as Partial<ReceiverReposConfig> | null;
    return {
      gitlab_base: parsed?.gitlab_base ?? DEFAULT_REPOS_CONFIG.gitlab_base,
      default_workspace: parsed?.default_workspace ?? paths.defaultWorkspaceDir,
      aliases: parsed?.aliases ?? {},
    };
  } catch {
    return {
      ...DEFAULT_REPOS_CONFIG,
      default_workspace: paths.defaultWorkspaceDir,
    };
  }
};

export const loadSecretsFromDisk = (paths: RuleStorePaths): ReceiverSecrets => {
  const fromJsonFile: ReceiverSecrets = NodeFS.existsSync(paths.secretsFile)
    ? (() => {
        try {
          return JSON.parse(NodeFS.readFileSync(paths.secretsFile, "utf8")) as ReceiverSecrets;
        } catch {
          return {};
        }
      })()
    : {};
  const yamlSecretsPath = NodePath.join(paths.automationsDir, "secrets.yaml");
  const fromYamlFile: ReceiverSecrets = NodeFS.existsSync(yamlSecretsPath)
    ? (() => {
        try {
          const parsed = YAML.parse(NodeFS.readFileSync(yamlSecretsPath, "utf8"));
          return parsed && typeof parsed === "object" ? (parsed as ReceiverSecrets) : {};
        } catch {
          return {};
        }
      })()
    : {};
  const fromFile: ReceiverSecrets = { ...fromJsonFile, ...fromYamlFile };

  const legacyTokenPath = "/Users/wjai/.config/devin-local-receiver/preflight-token";
  const legacyToken = NodeFS.existsSync(legacyTokenPath)
    ? NodeFS.readFileSync(legacyTokenPath, "utf8").trim()
    : undefined;
  const legacyGitlabTokenPath = NodePath.join(NodeOS.homedir(), ".gitlab-token");
  const legacyGitlabToken = NodeFS.existsSync(legacyGitlabTokenPath)
    ? NodeFS.readFileSync(legacyGitlabTokenPath, "utf8").trim()
    : undefined;

  const linearApiKey = process.env.LINEAR_API_KEY ?? fromFile.linear_api_key;
  const linearWebhookSecret = process.env.LINEAR_WEBHOOK_SECRET ?? fromFile.linear_webhook_secret;
  const linearAgentToken = process.env.LINEAR_AGENT_TOKEN ?? fromFile.linear_agent_token;
  const linearAgentClientId = process.env.LINEAR_AGENT_CLIENT_ID ?? fromFile.linear_agent_client_id;
  const linearAgentClientSecret =
    process.env.LINEAR_AGENT_CLIENT_SECRET ?? fromFile.linear_agent_client_secret;
  const linearAgentWebhookSecret =
    process.env.LINEAR_AGENT_WEBHOOK_SECRET ?? fromFile.linear_agent_webhook_secret;
  const gitlabWebhookToken = process.env.GITLAB_WEBHOOK_TOKEN ?? fromFile.gitlab_webhook_token;
  const receiverToken = process.env.DEVIN_RECEIVER_TOKEN ?? fromFile.receiver_token ?? legacyToken;
  const dingtalkWebhookUrl = process.env.DINGTALK_WEBHOOK_URL ?? fromFile.dingtalk_webhook_url;
  const slackWebhookUrl = process.env.SLACK_WEBHOOK_URL ?? fromFile.slack_webhook_url;
  const slackAppToken = process.env.SLACK_APP_TOKEN ?? fromFile.slack_app_token;
  const slackBotToken = process.env.SLACK_BOT_TOKEN ?? fromFile.slack_bot_token;
  const slackChannelId = process.env.SLACK_CHANNEL_ID ?? fromFile.slack_channel_id;
  const slackAllowedUsers = process.env.SLACK_ALLOWED_USERS ?? fromFile.slack_allowed_users;
  const slackAgentModel = process.env.SLACK_AGENT_MODEL ?? fromFile.slack_agent_model;
  const slackAgentCwd = process.env.SLACK_AGENT_CWD ?? fromFile.slack_agent_cwd;
  const gitlabToken = process.env.GITLAB_TOKEN ?? fromFile.gitlab_token ?? legacyGitlabToken;
  const dotmailTo = process.env.DOTMAIL_TO ?? fromFile.dotmail_to;
  const dotmailWebhookUrl = process.env.DOTMAIL_WEBHOOK_URL ?? fromFile.dotmail_webhook_url;
  const dotmailWebhookToken = process.env.DOTMAIL_WEBHOOK_TOKEN ?? fromFile.dotmail_webhook_token;
  const dotmailProxyUrl =
    process.env.DOTMAIL_PROXY_URL ??
    fromFile.dotmail_proxy_url ??
    process.env.HTTPS_PROXY ??
    process.env.https_proxy;
  const dotmailSmtpHost = process.env.DOTMAIL_SMTP_HOST ?? fromFile.dotmail_smtp_host;
  const rawDotmailPort = process.env.DOTMAIL_SMTP_PORT
    ? Number(process.env.DOTMAIL_SMTP_PORT)
    : fromFile.dotmail_smtp_port;
  const dotmailSmtpPort =
    typeof rawDotmailPort === "number" && Number.isFinite(rawDotmailPort) && rawDotmailPort > 0
      ? rawDotmailPort
      : undefined;
  const dotmailSmtpUser = process.env.DOTMAIL_SMTP_USER ?? fromFile.dotmail_smtp_user;
  const dotmailSmtpPass = process.env.DOTMAIL_SMTP_PASS ?? fromFile.dotmail_smtp_pass;

  return {
    ...(linearApiKey !== undefined ? { linear_api_key: linearApiKey } : {}),
    ...(linearWebhookSecret !== undefined ? { linear_webhook_secret: linearWebhookSecret } : {}),
    ...(linearAgentToken !== undefined ? { linear_agent_token: linearAgentToken } : {}),
    ...(linearAgentClientId !== undefined ? { linear_agent_client_id: linearAgentClientId } : {}),
    ...(linearAgentClientSecret !== undefined
      ? { linear_agent_client_secret: linearAgentClientSecret }
      : {}),
    ...(linearAgentWebhookSecret !== undefined
      ? { linear_agent_webhook_secret: linearAgentWebhookSecret }
      : {}),
    ...(gitlabWebhookToken !== undefined ? { gitlab_webhook_token: gitlabWebhookToken } : {}),
    ...(receiverToken !== undefined ? { receiver_token: receiverToken } : {}),
    ...(dingtalkWebhookUrl !== undefined ? { dingtalk_webhook_url: dingtalkWebhookUrl } : {}),
    ...(slackWebhookUrl !== undefined ? { slack_webhook_url: slackWebhookUrl } : {}),
    ...(slackAppToken !== undefined ? { slack_app_token: slackAppToken } : {}),
    ...(slackBotToken !== undefined ? { slack_bot_token: slackBotToken } : {}),
    ...(slackChannelId !== undefined ? { slack_channel_id: slackChannelId } : {}),
    ...(slackAllowedUsers !== undefined ? { slack_allowed_users: slackAllowedUsers } : {}),
    ...(slackAgentModel !== undefined ? { slack_agent_model: slackAgentModel } : {}),
    ...(slackAgentCwd !== undefined ? { slack_agent_cwd: slackAgentCwd } : {}),
    ...(gitlabToken !== undefined ? { gitlab_token: gitlabToken } : {}),
    ...(dotmailTo !== undefined ? { dotmail_to: dotmailTo } : {}),
    ...(dotmailWebhookUrl !== undefined ? { dotmail_webhook_url: dotmailWebhookUrl } : {}),
    ...(dotmailWebhookToken !== undefined ? { dotmail_webhook_token: dotmailWebhookToken } : {}),
    ...(dotmailProxyUrl !== undefined ? { dotmail_proxy_url: dotmailProxyUrl } : {}),
    ...(dotmailSmtpHost !== undefined ? { dotmail_smtp_host: dotmailSmtpHost } : {}),
    ...(dotmailSmtpPort !== undefined ? { dotmail_smtp_port: dotmailSmtpPort } : {}),
    ...(dotmailSmtpUser !== undefined ? { dotmail_smtp_user: dotmailSmtpUser } : {}),
    ...(dotmailSmtpPass !== undefined ? { dotmail_smtp_pass: dotmailSmtpPass } : {}),
  };
};

export const readPromptFile = (paths: RuleStorePaths, relPath: string): string => {
  const resolved = NodePath.isAbsolute(relPath)
    ? relPath
    : NodePath.join(paths.automationsDir, relPath);
  return NodeFS.readFileSync(resolved, "utf8").trim();
};

const NON_DELIVER_TYPE_LABELS = new Set([
  "!plan",
  "!plan-gate",
  "!implement",
  "!review",
  "!review-gate",
  "!triage",
  "!accept",
  "!running",
  "!finished",
  "!devin",
  "!human",
  "!local-swe21",
  "!milestone-auto",
  "!accepted",
  "!git-permission-denied",
]);

const MAX_INLINE_SKILL_CHARS = 24_000;

const sanitizeSkillName = (raw: string): string | null => {
  const trimmed = raw.trim().replace(/^!/u, "");
  if (!trimmed || trimmed.includes("/") || trimmed.includes("\\") || trimmed.includes("..")) {
    return null;
  }
  return trimmed;
};

export const resolveActionSkills = (
  action: ReceiverThreadAction,
  issueLabels: ReadonlyArray<string>,
): ReadonlyArray<string> => {
  const seen = new Set<string>();
  const out: Array<string> = [];
  const push = (raw: string) => {
    const clean = sanitizeSkillName(raw);
    if (!clean || seen.has(clean)) return;
    seen.add(clean);
    out.push(clean);
  };

  if (action.skill_from_deliver_type) {
    for (const label of issueLabels) {
      const normalized = label.trim();
      if (!normalized.startsWith("!") || NON_DELIVER_TYPE_LABELS.has(normalized)) continue;
      push(normalized);
    }
  }
  for (const skill of action.skills ?? []) {
    push(skill);
  }
  return out;
};

export interface LoadedSkillFile {
  readonly name: string;
  readonly path: string;
  readonly content: string;
}

export const readSkillMarkdown = (
  paths: RuleStorePaths,
  skillName: string,
  workspaceRoot: string,
  homeDir = NodeOS.homedir(),
): LoadedSkillFile | null => {
  const clean = sanitizeSkillName(skillName);
  if (!clean) return null;
  const candidates = [
    NodePath.join(workspaceRoot, ".agents", "skills", clean, "SKILL.md"),
    NodePath.join(workspaceRoot, ".devin", "skills", clean, "SKILL.md"),
    NodePath.join(paths.skillsDir, clean, "SKILL.md"),
    NodePath.join(homeDir, ".agents", "skills", clean, "SKILL.md"),
    NodePath.join(homeDir, ".codex", "skills", clean, "SKILL.md"),
  ];
  for (const candidate of candidates) {
    try {
      if (!NodeFS.existsSync(candidate)) continue;
      const raw = NodeFS.readFileSync(candidate, "utf8").trim();
      if (!raw) continue;
      const content =
        raw.length > MAX_INLINE_SKILL_CHARS
          ? `${raw.slice(0, MAX_INLINE_SKILL_CHARS)}\n\n...(truncated)`
          : raw;
      return { name: clean, path: candidate, content };
    } catch {
      // Try next candidate path.
    }
  }
  return null;
};

export const buildSkillInjectionBlock = (
  skillNames: ReadonlyArray<string>,
  provider: string,
  paths: RuleStorePaths,
  workspaceRoot: string,
  homeDir = NodeOS.homedir(),
): string => {
  if (skillNames.length === 0) return "";
  const formattedList = skillNames.map((name) => `\`${name}\``).join("、");
  const isDevinProvider = provider.toLowerCase().includes("devin");
  const lines: Array<string> = [
    isDevinProvider
      ? `【指定 Skill（强制）】开始执行前，必须先通过 \`skill_invoke\` 调用以下 Skill 并严格遵循：${formattedList}（若下方已内联对应本地 \`SKILL.md\` 正文，一并遵循）。`
      : `【指定 Skill（强制）】本任务必须严格遵循以下 Skill 规范：${formattedList}。`,
  ];

  const loaded: Array<LoadedSkillFile> = [];
  for (const name of skillNames) {
    const file = readSkillMarkdown(paths, name, workspaceRoot, homeDir);
    if (file) loaded.push(file);
  }
  for (const skill of loaded) {
    lines.push("", `### Skill: ${skill.name} (${skill.path})`, "", skill.content);
  }
  return lines.join("\n");
};

export interface ReceiverLeaseEntry {
  readonly key: string;
  readonly ruleId: string;
  readonly issueKey: string;
  readonly runId: string;
  readonly kind: "local" | "remote";
  readonly expiresAtMs: number;
  readonly threadId?: string;
}

const writeLeasesAtomic = (
  paths: RuleStorePaths,
  leases: Readonly<Record<string, ReceiverLeaseEntry>>,
): void => {
  try {
    NodeFS.mkdirSync(paths.automationsDir, { recursive: true });
    const tmp = `${paths.leasesFile}.tmp.${process.pid}`;
    NodeFS.writeFileSync(tmp, `${JSON.stringify(leases, null, 2)}\n`, "utf8");
    NodeFS.renameSync(tmp, paths.leasesFile);
  } catch {
    // Non-fatal: in-memory inFlightIssueRules still guards current process.
  }
};

export const readActiveLeases = (
  paths: RuleStorePaths,
  nowMs: number,
): Record<string, ReceiverLeaseEntry> => {
  if (!NodeFS.existsSync(paths.leasesFile)) return {};
  try {
    const parsed = JSON.parse(NodeFS.readFileSync(paths.leasesFile, "utf8")) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const active: Record<string, ReceiverLeaseEntry> = {};
    for (const [k, raw] of Object.entries(parsed as Record<string, unknown>)) {
      if (!raw || typeof raw !== "object") continue;
      const entry = raw as Partial<ReceiverLeaseEntry>;
      if (
        typeof entry.key === "string" &&
        typeof entry.ruleId === "string" &&
        typeof entry.issueKey === "string" &&
        typeof entry.runId === "string" &&
        (entry.kind === "local" || entry.kind === "remote") &&
        typeof entry.expiresAtMs === "number" &&
        entry.expiresAtMs > nowMs
      ) {
        active[k] = entry as ReceiverLeaseEntry;
      }
    }
    return active;
  } catch {
    return {};
  }
};

export const hasActiveLease = (
  paths: RuleStorePaths,
  ruleId: string,
  issueKey: string,
  nowMs: number,
): boolean => {
  const key = `${ruleId}:${issueKey}`;
  return key in readActiveLeases(paths, nowMs);
};

export const hasActiveLeaseForIssue = (
  paths: RuleStorePaths,
  issueKey: string,
  nowMs: number,
): boolean => {
  const active = readActiveLeases(paths, nowMs);
  for (const entry of Object.values(active)) {
    if (entry.issueKey === issueKey) return true;
  }
  return false;
};

export const acquireLease = (
  paths: RuleStorePaths,
  entry: Omit<ReceiverLeaseEntry, "key">,
  nowMs: number,
): void => {
  const active = readActiveLeases(paths, nowMs);
  const key = `${entry.ruleId}:${entry.issueKey}`;
  active[key] = { ...entry, key };
  writeLeasesAtomic(paths, active);
};

export const shortenLease = (
  paths: RuleStorePaths,
  ruleId: string,
  issueKey: string,
  runId: string,
  nowMs: number,
  graceMs: number,
): void => {
  const active = readActiveLeases(paths, nowMs);
  const key = `${ruleId}:${issueKey}`;
  const current = active[key];
  if (!current || current.runId !== runId) return;
  const targetExpiry = Math.min(current.expiresAtMs, nowMs + Math.max(0, graceMs));
  if (targetExpiry <= nowMs) {
    delete active[key];
  } else {
    active[key] = { ...current, expiresAtMs: targetExpiry };
  }
  writeLeasesAtomic(paths, active);
};

export const releaseLease = (
  paths: RuleStorePaths,
  ruleId: string,
  issueKey: string,
  runId: string,
  nowMs: number,
): void => {
  const active = readActiveLeases(paths, nowMs);
  const key = `${ruleId}:${issueKey}`;
  const current = active[key];
  if (current && current.runId === runId) {
    delete active[key];
    writeLeasesAtomic(paths, active);
  }
};

export const releaseLeasesForIssue = (
  paths: RuleStorePaths,
  issueKey: string,
  nowMs: number,
  options?: { readonly excludeRuleId?: string; readonly onlyKind?: "local" | "remote" },
): void => {
  const active = readActiveLeases(paths, nowMs);
  let changed = false;
  for (const [k, entry] of Object.entries(active)) {
    if (entry.issueKey !== issueKey) continue;
    if (options?.excludeRuleId && entry.ruleId === options.excludeRuleId) continue;
    if (options?.onlyKind && entry.kind !== options.onlyKind) continue;
    delete active[k];
    changed = true;
  }
  if (changed) {
    writeLeasesAtomic(paths, active);
  }
};

export const appendRunRecord = (paths: RuleStorePaths, record: ReceiverRunRecord): void => {
  NodeFS.mkdirSync(paths.automationsDir, { recursive: true });
  NodeFS.appendFileSync(paths.runsFile, `${JSON.stringify(record)}\n`, "utf8");
};

export const readRecentRuns = (
  paths: RuleStorePaths,
  limit = 100,
): ReadonlyArray<ReceiverRunRecord> => {
  if (!NodeFS.existsSync(paths.runsFile)) return [];
  try {
    const lines = NodeFS.readFileSync(paths.runsFile, "utf8")
      .split("\n")
      .filter((line: string) => line.trim().length > 0);
    const tail = lines.slice(-limit).toReversed();
    const out: Array<ReceiverRunRecord> = [];
    for (const line of tail) {
      try {
        out.push(JSON.parse(line) as ReceiverRunRecord);
      } catch {
        // Ignore malformed line.
      }
    }
    return out;
  } catch {
    return [];
  }
};
