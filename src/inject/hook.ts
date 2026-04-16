/**
 * UserPromptSubmit hook handler.
 * Reads the hook payload from stdin, searches ctx-hive for relevant memories,
 * and returns JSON with additionalContext for Claude to see.
 */
import { basename, join } from "node:path";
import { appendFile } from "node:fs/promises";
import { z } from "zod";
import { hiveRoot } from "../ctx/store.ts";

/** Simple tokenizer for the retrieval gate. */
export function tokenize(query: string): string[] {
  return query
    .toLowerCase()
    .replace(/[^a-z0-9\s-]/g, "")
    .split(/\s+/)
    .filter((t) => t.length > 0);
}

// ── Constants ──────────────────────────────────────────────────────────

const DEFAULT_DAEMON_PORT = 3939;
const DAEMON_TIMEOUT_MS = 3000;
const HARD_TIMEOUT_MS = 4000;
const MAX_RESULTS = 5;
const MIN_SCORE_THRESHOLD = 0.2;
const MIN_QUERY_TOKENS = 3;

// ── Adaptive retrieval gate ─────────────────────────────────────────────

/** Prompts that are commands/confirmations, not knowledge-seeking queries. */
const SKIP_PATTERNS = [
  /^\/\w/,                              // slash commands: /commit, /review, /help
  /^!.+/,                               // shell passthrough: ! git status
  /^(y(es)?|no?|ok(ay)?|sure|do it|go ahead|proceed|confirm|cancel|abort|stop|quit|exit|done|thanks|thank you|lgtm|ship it)$/i,
  /^(commit|push|pull|merge|rebase|cherry-pick|stash|reset|checkout|branch|tag)\b/i,
  /^(run|execute|start|build|test|lint|deploy|install)\s/i,
  /^(fix|refactor|rename|move|delete|remove|add|create|update|change|replace|swap)\s+(it|this|that|the)\b/i,
];

/** Signals that a prompt is likely seeking knowledge and should trigger retrieval. */
const SEARCH_SIGNALS = [
  /\?/,                                 // questions
  /\b(how|why|what|where|when|which|explain|describe|tell me|help me understand)\b/i,
  /\b(architecture|design|decision|pattern|convention|constraint|gotcha|caveat|limitation|workaround)\b/i,
  /\b(history|context|background|rationale|reason|motivation|trade-?off)\b/i,
];

/**
 * Decide whether a prompt is worth searching for memories.
 * Returns false for action commands and confirmations where memory injection adds noise.
 */
export function shouldSearch(prompt: string, tokens: string[]): boolean {
  const trimmed = prompt.trim();

  // Too short to be a knowledge query
  if (tokens.length < MIN_QUERY_TOKENS) return false;

  // Explicit skip patterns (commands, confirmations, imperative actions)
  for (const pat of SKIP_PATTERNS) {
    if (pat.test(trimmed)) return false;
  }

  // Prompts that look like pure code (>60% non-alpha chars) are unlikely to benefit
  const alphaRatio = (trimmed.match(/[a-zA-Z]/g)?.length ?? 0) / Math.max(trimmed.length, 1);
  if (alphaRatio < 0.4 && tokens.length < 8) return false;

  // If any search signal is present, always search
  for (const pat of SEARCH_SIGNALS) {
    if (pat.test(trimmed)) return true;
  }

  // For medium-length prompts without clear signals, search anyway (the user may be
  // describing a problem). Only skip very short non-signal prompts.
  if (tokens.length < 5) return false;

  return true;
}

// ── Hook payload schema ────────────────────────────────────────────────

const HookPayloadSchema = z.object({
  session_id: z.string().optional(),
  transcript_path: z.string().optional(),
  cwd: z.string().optional(),
  permission_mode: z.string().optional(),
  hook_event_name: z.string().optional(),
  prompt: z.string(),
}).passthrough();

// ── Result type for daemon response ────────────────────────────────────

interface InjectResult {
  id: string;
  title: string;
  scope: string;
  tags: string[];
  project: string;
  tokens: number;
  score: number;
  excerpt: string;
  source: string;
}

// ── Formatting ─────────────────────────────────────────────────────────

function formatInjectResult(results: InjectResult[]): string {
  if (results.length === 0) return "";

  const entries = results.map((r) => {
    const tags = r.tags.length > 0 ? `\nTags: ${r.tags.join(", ")}` : "";
    return `### ${r.title}\n**id:** ${r.id} | **scope:** ${r.scope} | **relevance:** ${r.score} | **tokens:** ${r.tokens} | **source:** inject${tags}\n\n${r.excerpt}`;
  });

  return [
    "[ctx-hive] Relevant memories from your organization's knowledge base:",
    "",
    ...entries.join("\n\n---\n\n").split("\n"),
    "",
    "---",
    'Use `ctx-hive search "<query>"` or `ctx-hive show <id>` for full entries.',
    'If you use any of the above memories in your response, mention each entry you referenced using this format: "📚 Referenced ctx-hive entry: <entry title>"',
  ].join("\n");
}

// ── Daemon URL discovery ──────────────────────────────────────────────

async function getDaemonUrl(): Promise<string> {
  try {
    const content = await Bun.file(join(hiveRoot(), "daemon.port")).text();
    const port = parseInt(content.trim(), 10);
    if (port > 0) return `http://localhost:${String(port)}`;
  } catch { /* port file missing */ }
  return `http://localhost:${String(DEFAULT_DAEMON_PORT)}`;
}

// ── Daemon search ─────────────────────────────────────────────────────

const DaemonSearchResultSchema = z.object({
  merged: z.array(z.object({
    id: z.string(),
    title: z.string(),
    scope: z.enum(["project", "org", "personal"]),
    tags: z.array(z.string()),
    project: z.string(),
    created: z.string(),
    updated: z.string(),
    tokens: z.number().optional().default(0),
    path: z.string(),
    score: z.number(),
    excerpt: z.string(),
    source: z.string().optional().default("mined"),
  })),
});

async function daemonSearch(
  query: string,
  project?: string,
  org?: string,
  sessionId?: string,
): Promise<InjectResult[]> {
  const params = new URLSearchParams({ q: query, limit: String(MAX_RESULTS), source: "inject" });
  if (project !== undefined && project !== "") params.set("project", project);
  if (org !== undefined && org !== "") params.set("org", org);
  if (sessionId !== undefined && sessionId !== "") params.set("sessionId", sessionId);

  const daemonUrl = await getDaemonUrl();
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), DAEMON_TIMEOUT_MS);

  const resp = await fetch(`${daemonUrl}/api/search?${params.toString()}`, {
    signal: controller.signal,
  });
  clearTimeout(timeout);

  if (!resp.ok) return [];
  const data = DaemonSearchResultSchema.parse(await resp.json());
  return data.merged;
}

// ── Main handler ───────────────────────────────────────────────────────

export async function handleInject(): Promise<void> {
  const hardTimeout = setTimeout(() => {
    console.log("{}");
    process.exit(0);
  }, HARD_TIMEOUT_MS);

  try {
    // Skip injection for ctx-hive's own pipeline agents
    if (process.env.CTX_HIVE_PIPELINE === "1") {
      console.log("{}");
      return;
    }

    // Read stdin using Bun.file(0) which handles EOF better in compiled binaries
    const raw = await Bun.file("/dev/stdin").text().then((s) => s.trim());

    // Debug log: always append raw payload for troubleshooting
    const debugPath = join(hiveRoot(), "inject-debug.log");
    void appendFile(debugPath, `[${new Date().toISOString()}] raw=${raw}\n`);

    if (!raw) {
      console.log("{}");
      return;
    }

    let payload: z.infer<typeof HookPayloadSchema>;
    try {
      payload = HookPayloadSchema.parse(JSON.parse(raw));
    } catch (err) {
      void appendFile(debugPath, `[${new Date().toISOString()}] parse-error=${String(err)}\n`);
      console.log("{}");
      return;
    }

    // Extract prompt text
    const promptText = payload.prompt;

    // Adaptive retrieval gate — skip commands, confirmations, and non-knowledge prompts
    const tokens = tokenize(promptText);
    if (!shouldSearch(promptText, tokens)) {
      console.log("{}");
      return;
    }

    const project = payload.cwd !== undefined && payload.cwd !== "" ? basename(payload.cwd) : undefined;
    const sessionId = payload.session_id;

    // Resolve org from tracked repo for scope fan-out
    let org: string | undefined;
    if (payload.cwd !== undefined && payload.cwd !== "") {
      try {
        const { loadTrackedRepos, findTrackedRepoFor } = await import("../repo/tracking.ts");
        const repos = loadTrackedRepos();
        const repo = findTrackedRepoFor(payload.cwd, repos);
        if (repo !== undefined && repo.org !== "") org = repo.org;
      } catch { /* tracked repos not available */ }
    }

    let results = await daemonSearch(promptText, project, org, sessionId);

    // Filter by minimum score threshold
    results = results.filter((r) => r.score >= MIN_SCORE_THRESHOLD);

    // Dedup: skip native-sourced entries for the current project —
    // Claude Code already loads those at conversation start
    if (project !== undefined) {
      results = results.filter(
        (r) => !(r.source === "native" && r.project === project),
      );
    }

    if (results.length === 0) {
      console.log("{}");
      return;
    }

    const additionalContext = formatInjectResult(results);
    console.log(JSON.stringify({ additionalContext }));
  } catch {
    console.log("{}");
  } finally {
    clearTimeout(hardTimeout);
  }
}
