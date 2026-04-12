import {
  generateId,
  writeEntry,
  readEntry,
  deleteEntry,
  loadIndex,
  rebuildIndex,
  resolveEntry,
  parseFrontmatter,
  serializeEntry,
  type EntryMeta,
  SCOPES,
  isScope,
} from "./store.ts";
import { search, formatHuman, formatJson, formatMarkdown } from "./search.ts";
import { ctxInit } from "./init.ts";
import { recordEvaluation, type RelevanceEval } from "./signals.ts";
import { extractText, storeFile, removeFile } from "./files.ts";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getFlag, hasFlag } from "../cli/args.ts";
import { getDb } from "../db/connection.ts";

function parseTags(raw: string | undefined): string[] {
  if (raw === undefined || raw === "") return [];
  return raw
    .split(",")
    .map((t) => t.trim())
    .filter(Boolean);
}

function parseRevisionOptions(args: string[]): { reason?: string; source: string; executionId?: string } {
  const reason = getFlag(args, "--reason");
  const executionId = process.env.CTX_HIVE_EXECUTION_ID;
  const source = executionId !== undefined ? "pipeline" : "cli";
  return { reason, source, executionId };
}

// ── Help ───────────────────────────────────────────────────────────────

function printCtxHelp() {
  console.log(`
ctx-hive — Memory Hive: persistent memory store

Usage:
  ctx-hive <subcommand> [options]

Subcommands:
  add                            Add a new memory entry
    --title <title>              Entry title (required)
    --scope <project|org|personal>  Scope (default: personal)
    --tags <t1,t2,...>           Comma-separated tags
    --project <name>             Project name
    --org <name>                 Organization name (for scope fan-out)
    --body <text>                Entry body text
    --file <path>                Read body from file
    --core                       Mark as core memory (protected from pipelines)
    --reason <text>              Reason for the change (recorded in revision history)

  core add                       Add a core memory (always is_core=true)
    --title <title>              Entry title (required)
    --scope <project|org|personal>  Scope (default: personal)
    --tags <t1,t2,...>           Comma-separated tags
    --project <name>             Project name
    --org <name>                 Organization name
    --body <text>                Entry body text
    --file <path>                Import from file (PDF, markdown, text)

  core list                      List all core memories
  core remove <id>               Hard-delete a core memory
  core promote <id>              Mark existing entry as core
  core demote <id>               Unmark entry as core

  search <query>                 Search the memory hive
    --scope <scope>              Filter by scope
    --tags <t1,t2,...>           Filter by tags
    --project <name>             Filter by project
    --limit <n>                  Max results (default: 10)
    --format <human|json|markdown>  Output format (default: human)

  list                           List all entries
    --scope <scope>              Filter by scope
    --tags <t1,t2,...>           Filter by tags
    --project <name>             Filter by project

  show <id-or-slug>              Show full entry content

  edit <id-or-slug>              Open entry in $EDITOR

  delete <id-or-slug>            Delete an entry (soft-delete, can be restored)
    --force                      Skip confirmation
    --reason <text>              Reason for deletion

  init [path]                    Auto-generate entries from repo analysis
    --no-sessions                Skip session mining (repo analysis only)
    --max-sessions <n>           Limit sessions to process (default: 10)
    --dry-run                    Show prompt without spawning Claude
    --verbose                    Show progress details
    --all                        Skip selection, init all found repos

  update [path]                  Alias for init

  serve                          Start the daemon
    --verbose                    Show detailed output
    --port <n>                   Dashboard port (default: 3939)

  evaluate                       Record a relevance evaluation for an entry
    --entry-id <id>              Entry ID to evaluate (required)
    --session-id <id>            Session that was evaluated (required)
    --rating <-1|0|1|2>          Relevance rating (required)
    --reason <text>              Brief reason for the rating

  enqueue <job-type>             Enqueue a job (reads payload from stdin)

  install-hook                   Install SessionEnd hook into Claude settings
`);
}

// ── Subcommands ────────────────────────────────────────────────────────

async function ctxAdd(args: string[]): Promise<void> {
  const title = getFlag(args, "--title");
  if (title === undefined) {
    console.error("Error: --title is required");
    process.exit(1);
  }

  const scopeRaw = getFlag(args, "--scope") ?? "personal";
  if (!isScope(scopeRaw)) {
    console.error(`Error: invalid scope "${scopeRaw}". Must be one of: ${SCOPES.join(", ")}`);
    process.exit(1);
  }
  const scope = scopeRaw;

  const tags = parseTags(getFlag(args, "--tags"));
  const project = getFlag(args, "--project") ?? "";
  const org = getFlag(args, "--org") ?? "";

  // Get body from --body, --file, or stdin
  let body = getFlag(args, "--body") ?? "";
  const filePath = getFlag(args, "--file");
  if (filePath !== undefined) {
    const file = Bun.file(filePath);
    if (!(await file.exists())) {
      console.error(`Error: file not found: ${filePath}`);
      process.exit(1);
    }
    body = await file.text();
  }

  if (body === "") {
    console.error("Error: provide --body or --file for entry content");
    process.exit(1);
  }

  const isCore = hasFlag(args, "--core");
  const executionId = process.env.CTX_HIVE_EXECUTION_ID;
  const source = executionId !== undefined ? "mined" : "manual";

  const now = new Date().toISOString();
  const meta: EntryMeta = {
    id: generateId(),
    title,
    scope,
    tags,
    project,
    org,
    source: isCore ? "manual" : source,
    isCore,
    created: now,
    updated: now,
    tokens: 0,
  };

  const slug = writeEntry(meta, body, parseRevisionOptions(args));
  console.log(`Added: ${scope}/${slug} (id: ${meta.id})`);
}

async function ctxSearch(args: string[]): Promise<void> {
  // Query is the first non-flag argument after "search"
  const query = args.find((a) => !a.startsWith("--") && a !== "search");
  if (query === undefined) {
    console.error("Error: search query required. Usage: ctx-hive search <query>");
    process.exit(1);
  }

  const scopeFlag = getFlag(args, "--scope");
  const scope = scopeFlag !== undefined && isScope(scopeFlag) ? scopeFlag : undefined;
  const tags = parseTags(getFlag(args, "--tags"));
  const project = getFlag(args, "--project");
  const limit = parseInt(getFlag(args, "--limit") ?? "10", 10);
  const format = getFlag(args, "--format") ?? "human";

  const results = await search(query, { scope, tags: tags.length > 0 ? tags : undefined, project }, limit, { source: "cli" });

  if (format === "json") {
    console.log(formatJson(results, query));
  } else if (format === "markdown") {
    console.log(formatMarkdown(results));
  } else {
    console.log(formatHuman(results));
  }
}

function ctxList(args: string[]): void {
  const index = loadIndex();

  let entries = index;
  const scopeFlag = getFlag(args, "--scope");
  const scope = scopeFlag !== undefined && isScope(scopeFlag) ? scopeFlag : undefined;
  if (scope !== undefined) entries = entries.filter((e) => e.scope === scope);

  const tags = parseTags(getFlag(args, "--tags"));
  if (tags.length > 0) {
    const filterTags = tags.map((t) => t.toLowerCase());
    entries = entries.filter((e) =>
      filterTags.some((ft) => e.tags.map((t) => t.toLowerCase()).includes(ft))
    );
  }

  const project = getFlag(args, "--project");
  if (project !== undefined) entries = entries.filter((e) => e.project === project);

  if (entries.length === 0) {
    console.log("No entries found.");
    return;
  }

  for (const e of entries) {
    const tags = e.tags.length > 0 ? ` [${e.tags.join(", ")}]` : "";
    const tok = e.tokens > 0 ? `  ${e.tokens} tok` : "";
    console.log(`${e.id}  ${e.scope.padEnd(8)}  ${e.title}${tags}${tok}`);
  }
}

function ctxShow(args: string[]): void {
  const idOrSlug = args.find((a) => !a.startsWith("--") && a !== "show");
  if (idOrSlug === undefined) {
    console.error("Error: provide an id or slug. Usage: ctx-hive show <id-or-slug>");
    process.exit(1);
  }

  const resolved = resolveEntry(idOrSlug);
  if (resolved === null) {
    console.error(`Error: entry not found: ${idOrSlug}`);
    process.exit(1);
  }

  const entry = readEntry(resolved.scope, resolved.slug);
  const tags = entry.tags.length > 0 ? `\nTags: ${entry.tags.join(", ")}` : "";
  const tok = entry.tokens > 0 ? `  Tokens: ${entry.tokens}` : "";
  console.log(`# ${entry.title}\nScope: ${entry.scope}  ID: ${entry.id}${tok}${tags}\n\n${entry.body}`);
}

async function ctxEdit(args: string[]): Promise<void> {
  const idOrSlug = args.find((a) => !a.startsWith("--") && a !== "edit");
  if (idOrSlug === undefined) {
    console.error("Error: provide an id or slug. Usage: ctx-hive edit <id-or-slug>");
    process.exit(1);
  }

  const resolved = resolveEntry(idOrSlug);
  if (resolved === null) {
    console.error(`Error: entry not found: ${idOrSlug}`);
    process.exit(1);
  }

  const entry = readEntry(resolved.scope, resolved.slug);
  const serialized = serializeEntry(entry, entry.body);

  // Write to temp file, open in editor, parse result back into DB
  const tmpPath = join(tmpdir(), `ctx-hive-edit-${resolved.slug}.md`);
  await Bun.write(tmpPath, serialized);

  const editor = process.env.EDITOR ?? "vi";
  const proc = Bun.spawn([editor, tmpPath], {
    stdin: "inherit",
    stdout: "inherit",
    stderr: "inherit",
  });
  await proc.exited;

  const raw = await Bun.file(tmpPath).text();
  const parsed = parseFrontmatter(raw);
  parsed.meta.updated = new Date().toISOString();
  writeEntry(parsed.meta, parsed.body);

  console.log(`Updated: ${resolved.scope}/${resolved.slug}`);
}

async function ctxDelete(args: string[]): Promise<void> {
  const idOrSlug = args.find((a) => !a.startsWith("--") && a !== "delete");
  if (idOrSlug === undefined) {
    console.error("Error: provide an id or slug. Usage: ctx-hive delete <id-or-slug>");
    process.exit(1);
  }

  const resolved = resolveEntry(idOrSlug);
  if (resolved === null) {
    console.error(`Error: entry not found: ${idOrSlug}`);
    process.exit(1);
  }

  if (!hasFlag(args, "--force")) {
    process.stdout.write(`Delete ${resolved.scope}/${resolved.slug}? (y/N) `);
    const reader = Bun.stdin.stream().getReader();
    const { value } = await reader.read();
    reader.releaseLock();
    const answer = new TextDecoder().decode(value).trim().toLowerCase();
    if (answer !== "y" && answer !== "yes") {
      console.log("Cancelled.");
      return;
    }
  }

  deleteEntry(resolved.scope, resolved.slug, parseRevisionOptions(args));
  console.log(`Deleted: ${resolved.scope}/${resolved.slug}`);
}

type Rating = -1 | 0 | 1 | 2;
function isValidRating(n: number): n is Rating {
  return n === -1 || n === 0 || n === 1 || n === 2;
}

function ctxEvaluate(args: string[]): void {
  const entryId = getFlag(args, "--entry-id");
  if (entryId === undefined) {
    console.error("Error: --entry-id is required");
    process.exit(1);
  }

  const sessionId = getFlag(args, "--session-id");
  if (sessionId === undefined) {
    console.error("Error: --session-id is required");
    process.exit(1);
  }

  const ratingStr = getFlag(args, "--rating");
  if (ratingStr === undefined) {
    console.error("Error: --rating is required (-1, 0, 1, or 2)");
    process.exit(1);
  }
  const rating = parseInt(ratingStr, 10);
  if (!isValidRating(rating)) {
    console.error("Error: --rating must be -1, 0, 1, or 2");
    process.exit(1);
  }

  const reason = getFlag(args, "--reason");

  const evaluation: RelevanceEval = {
    evaluatedAt: new Date().toISOString(),
    sessionId,
    rating,
    ...(reason !== undefined ? { reason } : {}),
  };

  recordEvaluation(entryId, evaluation);
  console.log(`Evaluated: entry ${entryId} rated ${rating} for session ${sessionId.slice(0, 8)}`);
}

function ctxRebuildIndex(): void {
  const entries = rebuildIndex();
  console.log(`Index rebuilt: ${entries.length} entries`);
}

// ── Core memory commands ──────────────────────────────────────────────

async function ctxCoreAdd(args: string[]): Promise<void> {
  const title = getFlag(args, "--title");
  if (title === undefined) {
    console.error("Error: --title is required");
    process.exit(1);
  }

  const scopeRaw = getFlag(args, "--scope") ?? "personal";
  if (!isScope(scopeRaw)) {
    console.error(`Error: invalid scope "${scopeRaw}". Must be one of: ${SCOPES.join(", ")}`);
    process.exit(1);
  }

  const tags = parseTags(getFlag(args, "--tags"));
  const project = getFlag(args, "--project") ?? "";
  const org = getFlag(args, "--org") ?? "";

  let body = getFlag(args, "--body") ?? "";
  const filePath = getFlag(args, "--file");
  let source: "manual" | "imported" = "manual";

  if (filePath !== undefined) {
    const file = Bun.file(filePath);
    if (!(await file.exists())) {
      console.error(`Error: file not found: ${filePath}`);
      process.exit(1);
    }
    body = await extractText(filePath);
    source = "imported";
  }

  if (body === "") {
    console.error("Error: provide --body or --file for entry content");
    process.exit(1);
  }

  const now = new Date().toISOString();
  const id = generateId();
  const meta: EntryMeta = {
    id,
    title,
    scope: scopeRaw,
    tags,
    project,
    org,
    source,
    isCore: true,
    created: now,
    updated: now,
    tokens: 0,
  };

  const slug = writeEntry(meta, body, { reason: "core memory created", source: "manual" });

  if (filePath !== undefined) {
    await storeFile(id, filePath);
  }

  console.log(`Core memory added: ${scopeRaw}/${slug} (id: ${id})`);
}

function ctxCoreList(args: string[]): void {
  const index = loadIndex().filter((e) => e.isCore);

  let entries = index;
  const scopeFlag = getFlag(args, "--scope");
  const scope = scopeFlag !== undefined && isScope(scopeFlag) ? scopeFlag : undefined;
  if (scope !== undefined) entries = entries.filter((e) => e.scope === scope);

  const project = getFlag(args, "--project");
  if (project !== undefined) entries = entries.filter((e) => e.project === project);

  if (entries.length === 0) {
    console.log("No core memories found.");
    return;
  }

  for (const e of entries) {
    const tags = e.tags.length > 0 ? ` [${e.tags.join(", ")}]` : "";
    const src = e.source !== "manual" ? ` (${e.source})` : "";
    console.log(`${e.id}  ${e.scope.padEnd(8)}  ${e.title}${tags}${src}`);
  }
}

async function ctxCoreRemove(args: string[]): Promise<void> {
  const idOrSlug = args.find((a) => !a.startsWith("--"));
  if (idOrSlug === undefined) {
    console.error("Error: provide an id or slug. Usage: ctx-hive core remove <id-or-slug>");
    process.exit(1);
  }

  const resolved = resolveEntry(idOrSlug);
  if (resolved === null) {
    console.error(`Error: entry not found: ${idOrSlug}`);
    process.exit(1);
  }

  // Hard delete: remove from DB completely + associated file
  const db = getDb();
  const row = db.prepare<{ id: string }, [string, string]>(
    "SELECT id FROM entries WHERE scope = ? AND slug = ?",
  ).get(resolved.scope, resolved.slug);

  if (row !== null) {
    await removeFile(row.id);
    db.prepare("DELETE FROM entry_revisions WHERE entry_id = ?").run(row.id);
    db.prepare("DELETE FROM entries WHERE id = ?").run(row.id);
  }

  console.log(`Core memory removed: ${resolved.scope}/${resolved.slug}`);
}

function ctxCorePromote(args: string[]): void {
  const idOrSlug = args.find((a) => !a.startsWith("--"));
  if (idOrSlug === undefined) {
    console.error("Error: provide an id or slug. Usage: ctx-hive core promote <id-or-slug>");
    process.exit(1);
  }

  const resolved = resolveEntry(idOrSlug);
  if (resolved === null) {
    console.error(`Error: entry not found: ${idOrSlug}`);
    process.exit(1);
  }

  const db = getDb();
  db.prepare("UPDATE entries SET is_core = 1, updated_at = ? WHERE scope = ? AND slug = ?")
    .run(new Date().toISOString(), resolved.scope, resolved.slug);
  console.log(`Promoted to core: ${resolved.scope}/${resolved.slug}`);
}

function ctxCoreDemote(args: string[]): void {
  const idOrSlug = args.find((a) => !a.startsWith("--"));
  if (idOrSlug === undefined) {
    console.error("Error: provide an id or slug. Usage: ctx-hive core demote <id-or-slug>");
    process.exit(1);
  }

  const resolved = resolveEntry(idOrSlug);
  if (resolved === null) {
    console.error(`Error: entry not found: ${idOrSlug}`);
    process.exit(1);
  }

  const db = getDb();
  db.prepare("UPDATE entries SET is_core = 0, updated_at = ? WHERE scope = ? AND slug = ?")
    .run(new Date().toISOString(), resolved.scope, resolved.slug);
  console.log(`Demoted from core: ${resolved.scope}/${resolved.slug}`);
}

async function ctxCore(args: string[]): Promise<void> {
  const sub = args[0];
  switch (sub) {
    case "add":
      return ctxCoreAdd(args.slice(1));
    case "list":
      return ctxCoreList(args.slice(1));
    case "remove":
      return ctxCoreRemove(args.slice(1));
    case "promote":
      return ctxCorePromote(args.slice(1));
    case "demote":
      return ctxCoreDemote(args.slice(1));
    default:
      console.error("Usage: ctx-hive core <add|list|remove|promote|demote>");
      process.exit(1);
  }
}

// ── Main dispatch ──────────────────────────────────────────────────────

export async function ctx(args: string[]): Promise<void> {
  const subcommand = args[0];

  if (subcommand === undefined || subcommand === "--help" || subcommand === "-h") {
    printCtxHelp();
    return;
  }

  switch (subcommand) {
    case "add":
      return ctxAdd(args.slice(1));
    case "search":
      return ctxSearch(args.slice(1));
    case "list":
      return ctxList(args.slice(1));
    case "show":
      return ctxShow(args.slice(1));
    case "edit":
      return ctxEdit(args.slice(1));
    case "delete":
      return ctxDelete(args.slice(1));
    case "evaluate":
      return ctxEvaluate(args.slice(1));
    case "rebuild-index":
      return ctxRebuildIndex();
    case "core":
      return ctxCore(args.slice(1));
    case "init":
    case "update":
      return ctxInit(args.slice(1));
    default:
      console.error(`Unknown subcommand: ${subcommand}`);
      printCtxHelp();
      process.exit(1);
  }
}
