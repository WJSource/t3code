#!/usr/bin/env node
// Agent-facing structured handoff CLI for the t3code deterministic state machine.
import * as NodeCrypto from "node:crypto";
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";

const USAGE = `Usage:
  autodev-handoff submit [options]
    --outcome <value>          Stage-specific outcome enum (required unless in --stdin/--payload-file)
    --summary <text>           Human-readable summary (required unless in --stdin/--payload-file)
    --issue <TEAM-123>         Linear issue key (defaults to $AUTODEV_ISSUE_KEY)
    --stage <stage>            !plan | !implement | !review | !triage | !accept (defaults to $AUTODEV_STAGE)
    --session-id <id>          Session ID (defaults to $AUTODEV_SESSION_ID or auto-generated)
    --handoff-id <uuid>        Idempotency UUID (auto-generated if omitted)
    --mr-url <url>             GitLab MR URL (repeatable; auto-parses project_path, mr_iid, and HEAD sha)
    --payload-json <json>      Extra JSON object merged into payload
    --payload-file <path>      JSON file containing either payload or full handoff object
    --stdin                    Read JSON from stdin
    --receiver-url <url>       Receiver base URL (defaults to $AUTODEV_RECEIVER_URL or http://127.0.0.1:3873)
    --dry-run                  Validate & print JSON without submitting

  autodev-handoff confirm-split --issue <TEAM-123> [--receiver-url <url>]
`;

const parseArgs = (argv) => {
  const args = { mrUrls: [] };
  const positional = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--help" || a === "-h") {
      args.help = true;
    } else if (a === "--stdin") {
      args.stdin = true;
    } else if (a === "--dry-run") {
      args.dryRun = true;
    } else if (a === "--mr-url" && argv[i + 1]) {
      args.mrUrls.push(argv[++i]);
    } else if (a.startsWith("--") && argv[i + 1] !== undefined) {
      const key = a.slice(2).replace(/-([a-z])/g, (_, c) => c.toUpperCase());
      args[key] = argv[++i];
    } else {
      positional.push(a);
    }
  }
  return { command: positional[0], args };
};

const parseGitLabMrUrl = (url) => {
  const match = url
    .trim()
    .match(/^https?:\/\/[^/]+\/(.+?)(?:\/-)?\/merge_requests\/(\d+)(?:[/?#].*)?$/i);
  if (!match) return null;
  return {
    project_path: match[1],
    mr_iid: Number(match[2]),
    url: url.trim(),
  };
};

const detectLocalGitHeadSha = () => {
  try {
    const out = NodeChildProcess.execFileSync("git", ["rev-parse", "HEAD"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    return /^[0-9a-f]{40}$/i.test(out) ? out.toLowerCase() : undefined;
  } catch {
    return undefined;
  }
};

const readStdin = async () => {
  const chunks = [];
  for await (const chunk of process.stdin) {
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
};

const main = async () => {
  const { command, args } = parseArgs(process.argv.slice(2));
  if (args.help || !command) {
    process.stdout.write(USAGE);
    process.exit(args.help ? 0 : 1);
  }

  const receiverUrl = (
    args.receiverUrl ||
    process.env.AUTODEV_RECEIVER_URL ||
    "http://127.0.0.1:3873"
  ).replace(/\/+$/, "");
  const receiverToken = process.env.AUTODEV_RECEIVER_TOKEN || "";
  const headers = {
    "Content-Type": "application/json",
    ...(receiverToken ? { Authorization: `Bearer ${receiverToken}` } : {}),
  };

  if (command === "confirm-split") {
    const issueKey = (args.issue || process.env.AUTODEV_ISSUE_KEY || "").trim().toUpperCase();
    if (!issueKey) {
      console.error("Error: --issue or $AUTODEV_ISSUE_KEY is required");
      process.exit(1);
    }
    const res = await fetch(`${receiverUrl}/v1/handoff/confirm-split`, {
      method: "POST",
      headers,
      body: JSON.stringify({ issue_key: issueKey }),
      signal: AbortSignal.timeout(30_000),
    });
    const text = await res.text();
    process.stdout.write(`${text}\n`);
    process.exit(res.ok ? 0 : 1);
  }

  if (command !== "submit") {
    console.error(`Unknown command: ${command}\n${USAGE}`);
    process.exit(1);
  }

  let fileOrStdinObj = {};
  if (args.stdin) {
    const raw = (await readStdin()).trim();
    if (raw) fileOrStdinObj = JSON.parse(raw);
  } else if (args.payloadFile) {
    fileOrStdinObj = JSON.parse(NodeFS.readFileSync(args.payloadFile, "utf8"));
  }

  const isFullHandoffInput =
    typeof fileOrStdinObj.outcome === "string" || typeof fileOrStdinObj.schema_version === "string";

  let payload = isFullHandoffInput ? { ...fileOrStdinObj.payload } : { ...fileOrStdinObj };
  if (args.payloadJson) {
    payload = { ...payload, ...JSON.parse(args.payloadJson) };
  }

  if (args.mrUrls.length > 0) {
    const localSha = detectLocalGitHeadSha();
    const parsedMrs = [];
    for (let i = 0; i < args.mrUrls.length; i++) {
      const parsed = parseGitLabMrUrl(args.mrUrls[i]);
      if (!parsed) {
        console.error(`Error: invalid --mr-url "${args.mrUrls[i]}"`);
        process.exit(1);
      }
      parsedMrs.push({
        ...parsed,
        ...(localSha && args.mrUrls.length === 1 ? { head_sha: localSha } : {}),
        merge_order: i + 1,
      });
    }
    payload = {
      ...payload,
      mrs: [...(Array.isArray(payload.mrs) ? payload.mrs : []), ...parsedMrs],
    };
  }

  const handoff = {
    schema_version: "1.0",
    handoff_id: args.handoffId || fileOrStdinObj.handoff_id || NodeCrypto.randomUUID(),
    issue_key: (args.issue || fileOrStdinObj.issue_key || process.env.AUTODEV_ISSUE_KEY || "")
      .trim()
      .toUpperCase(),
    stage: (args.stage || fileOrStdinObj.stage || process.env.AUTODEV_STAGE || "").trim(),
    session_id: (
      args.sessionId ||
      fileOrStdinObj.session_id ||
      process.env.AUTODEV_SESSION_ID ||
      `cli-${process.pid}`
    ).trim(),
    outcome: (args.outcome || fileOrStdinObj.outcome || "").trim(),
    summary: (args.summary || fileOrStdinObj.summary || "").trim(),
    payload,
  };

  if (args.dryRun) {
    process.stdout.write(`${JSON.stringify(handoff, null, 2)}\n`);
    process.exit(0);
  }

  const res = await fetch(`${receiverUrl}/v1/handoff/submit`, {
    method: "POST",
    headers,
    body: JSON.stringify(handoff),
    signal: AbortSignal.timeout(45_000),
  });
  const text = await res.text();
  process.stdout.write(`${text}\n`);
  if (!res.ok) {
    process.exit(1);
  }
};

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
