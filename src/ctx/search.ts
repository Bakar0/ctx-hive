import type { IndexEntry } from "./store.ts";
import type { Scope } from "./store.ts";
import { appendSearchRecord, type SearchSource } from "./search-history.ts";
import { vectorSearch } from "./vector-search.ts";

// ── Types ──────────────────────────────────────────────────────────────

export interface SearchFilters {
  scope?: Scope;
  org?: string;
  tags?: string[];
  project?: string;
  coreOnly?: boolean;
}

export interface SearchResult extends IndexEntry {
  score: number;
  excerpt: string;
}

export interface SearchMeta {
  source?: SearchSource;
  project?: string;
  org?: string;
  cwd?: string;
  sessionId?: string;
}

// ── Core boost ─────────────────────────────────────────────────────────

const CORE_BOOST = 1.5;
const NATIVE_BOOST = 1.2;

// ── Search ─────────────────────────────────────────────────────────────

/**
 * Vector-only search with scope fan-out and core memory boost.
 *
 * When project and org are provided, results fan out across:
 *   personal ∪ org:X ∪ project:Y
 *
 * Core memories (is_core=1) get a score multiplier.
 */
export async function search(
  query: string,
  filters: SearchFilters = {},
  limit = 10,
  meta?: SearchMeta,
): Promise<SearchResult[]> {
  const start = Date.now();

  // Run vector search with basic filters, then apply scope fan-out post-filter
  const vectorResults = await vectorSearch(query, { scope: filters.scope, project: filters.project, tags: filters.tags }, limit * 3);

  // Apply scope fan-out (vectorSearch doesn't know about org-based fan-out)
  let results = applyFilters(vectorResults, filters);

  // Boost core and native memories
  for (const r of results) {
    if (r.isCore) {
      r.score *= CORE_BOOST;
    } else if (r.source === "native") {
      r.score *= NATIVE_BOOST;
    }
  }

  // Re-sort after boosting and limit
  results.sort((a, b) => b.score - a.score);
  results = results.slice(0, limit);

  // Record search event to history
  if (meta?.source !== undefined) {
    appendSearchRecord({
      timestamp: new Date().toISOString(),
      source: meta.source,
      query,
      project: meta.project,
      cwd: meta.cwd,
      sessionId: meta.sessionId,
      resultCount: results.length,
      results: results.map((r) => ({
        id: r.id,
        title: r.title,
        score: r.score,
        tokens: r.tokens,
      })),
      durationMs: Date.now() - start,
    });
  }

  return results;
}

/**
 * Apply scope fan-out and other filters to search results.
 */
function applyFilters(results: SearchResult[], filters: SearchFilters): SearchResult[] {
  const filterTagsLower = filters.tags?.map((t) => t.toLowerCase()) ?? [];
  return results.filter((r) => {
    // Scope fan-out: if org and project provided, include personal + matching org + matching project
    if (filters.org !== undefined && filters.project !== undefined) {
      const inScope =
        r.scope === "personal" ||
        (r.scope === "org" && r.org === filters.org) ||
        (r.scope === "project" && r.project === filters.project);
      if (!inScope) return false;
    } else if (filters.scope !== undefined) {
      // Single scope filter (for CLI use)
      if (r.scope !== filters.scope) return false;
    }

    // Project filter (without fan-out)
    if (filters.project !== undefined && filters.org === undefined && r.project !== filters.project) {
      return false;
    }

    // Tag filter
    if (filterTagsLower.length > 0) {
      const entryTags = r.tags.map((t) => t.toLowerCase());
      if (!filterTagsLower.some((ft) => entryTags.includes(ft))) return false;
    }

    // Core-only filter
    if (filters.coreOnly === true && !r.isCore) return false;

    return true;
  });
}

// ── Formatters ─────────────────────────────────────────────────────────

export function formatHuman(results: SearchResult[]): string {
  if (results.length === 0) return "No results found.";

  return results
    .map((r, i) => {
      const tags = r.tags.length > 0 ? ` [${r.tags.join(", ")}]` : "";
      const core = r.isCore ? " [CORE]" : "";
      return [
        `${i + 1}. ${r.title}${tags}${core}`,
        `   id: ${r.id}  scope: ${r.scope}  relevance: ${r.score}  tokens: ${r.tokens}`,
        `   ${r.excerpt}`,
      ].join("\n");
    })
    .join("\n\n");
}

export function formatJson(results: SearchResult[], query: string): string {
  return JSON.stringify({ query, results }, null, 2);
}

export function formatMarkdown(results: SearchResult[]): string {
  if (results.length === 0) return "No results found.";

  return results
    .map((r) => {
      const tags = r.tags.length > 0 ? `  \nTags: ${r.tags.join(", ")}` : "";
      const core = r.isCore ? " **[CORE]**" : "";
      return `### ${r.title}${core}\n**id:** ${r.id} | **scope:** ${r.scope} | **relevance:** ${r.score} | **tokens:** ${r.tokens}${tags}\n\n${r.excerpt}`;
    })
    .join("\n\n---\n\n");
}
