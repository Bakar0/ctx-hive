/**
 * Sync Claude Code native memories into ctx-hive's SQLite store as shadow entries.
 * Native-sourced entries participate in vector search and signal tracking
 * but are never written back to Claude's filesystem.
 */
import { createHash } from "node:crypto";
import { loadAllNativeMemories, type NativeMemory } from "./native-memories.ts";
import { getDb } from "../db/connection.ts";
import { writeEntry, type EntryMeta, type EntryRow } from "../ctx/store.ts";
import { normalizedHash, rawHash, analyzeChange } from "./native-sync-diff.ts";

// ── Stable ID generation ──────────────────────────────────────────────

/**
 * Generate a stable 8-char hex ID from a native memory file path.
 * Same file always produces the same ID, so re-syncs are idempotent.
 */
function stableId(filePath: string): string {
  return createHash("sha256").update(filePath).digest("hex").slice(0, 8);
}

// ── Raw hash cache ────────────────────────────────────────────────────
// Avoids re-analyzing identical files across sync cycles.
// Maps entry ID → last-seen raw content hash.
const rawHashCache = new Map<string, string>();

// ── Sync ──────────────────────────────────────────────────────────────

export interface SyncResult {
  added: number;
  updated: number;
  removed: number;
  skipped: number;
}

/**
 * Sync all native memories into ctx-hive entries with source="native".
 * - New files → create entry
 * - Changed files (title or body differs) → update entry
 * - Deleted files → soft-delete entry
 */
export async function syncNativeMemories(): Promise<SyncResult> {
  const nativeMemories = await loadAllNativeMemories();
  const result: SyncResult = { added: 0, updated: 0, removed: 0, skipped: 0 };

  // Build a map of native memory file paths → stable IDs
  const nativeById = new Map<string, NativeMemory>();
  for (const mem of nativeMemories) {
    nativeById.set(stableId(mem.filePath), mem);
  }

  // Load existing native-sourced entries from the database
  const db = getDb();
  const existingRows = db.prepare<EntryRow, [string]>(
    "SELECT * FROM entries WHERE source = ? AND deleted_at IS NULL",
  ).all("native");

  const existingIds = new Set<string>();

  // Update or skip existing entries
  for (const row of existingRows) {
    existingIds.add(row.id);
    const mem = nativeById.get(row.id);

    if (mem === undefined) {
      // Native file was deleted — soft-delete the shadow entry
      const now = new Date().toISOString();
      db.prepare("UPDATE entries SET deleted_at = ?, updated_at = ? WHERE id = ?").run(now, now, row.id);
      result.removed++;
      continue;
    }

    // Check if content changed (three-level filter: raw cache → normalized hash → semantic analysis)
    const title = mem.name || mem.description || mem.filePath.split("/").pop()!.replace(".md", "");

    // Level 1: raw hash cache — skip entirely if file bytes haven't changed
    const newRaw = rawHash(title, mem.body);
    if (rawHashCache.get(row.id) === newRaw) continue;

    // Level 2: normalized hash — ignore whitespace/formatting-only diffs
    const existingNorm = normalizedHash(row.title, row.body);
    const newNorm = normalizedHash(title, mem.body);

    if (existingNorm === newNorm) {
      rawHashCache.set(row.id, newRaw);
      continue;
    }

    // Level 3: semantic analysis — skip trivial changes, generate descriptive reason
    const analysis = analyzeChange(row.title, row.body, title, mem.body);
    rawHashCache.set(row.id, newRaw);

    if (!analysis.isMeaningful) {
      result.skipped++;
      continue;
    }

    const meta: EntryMeta = {
      id: row.id,
      title,
      scope: "project",
      tags: mem.type !== "" ? [mem.type] : [],
      project: mem.project,
      org: "",
      source: "native",
      isCore: false,
      created: row.created_at,
      updated: new Date().toISOString(),
      tokens: 0, // writeEntry recalculates
    };
    writeEntry(meta, mem.body, { source: "native-sync", reason: analysis.reason });
    result.updated++;
  }

  // Create new entries for native memories not yet in the database
  for (const [id, mem] of nativeById) {
    if (existingIds.has(id)) continue;

    const title = mem.name || mem.description || mem.filePath.split("/").pop()!.replace(".md", "");
    const now = new Date().toISOString();
    const meta: EntryMeta = {
      id,
      title,
      scope: "project",
      tags: mem.type !== "" ? [mem.type] : [],
      project: mem.project,
      org: "",
      source: "native",
      isCore: false,
      created: now,
      updated: now,
      tokens: 0,
    };
    writeEntry(meta, mem.body, { source: "native-sync", reason: "imported from Claude Code native memory" });
    result.added++;
  }

  return result;
}
