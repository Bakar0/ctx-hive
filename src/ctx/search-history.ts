/**
 * Search and injection event log backed by SQLite.
 */
import { z } from "zod";
import { getDb } from "../db/connection.ts";

// ── Types ──────────────────────────────────────────────────────────────

export type SearchSource = "inject" | "cli" | "api";

export interface SearchRecord {
  timestamp: string;
  source: SearchSource;
  query: string;
  project?: string;
  cwd?: string;
  sessionId?: string;
  resultCount: number;
  results: { id: string; title: string; score: number; tokens: number }[];
  durationMs: number;
}

export interface SearchStats {
  totalQueries: number;
  bySource: Record<string, number>;
  zeroResultQueries: number;
  avgResultCount: number;
  topServedEntries: { id: string; title: string; count: number }[];
  avgScoreOfServed: number;
}

// ── Append ─────────────────────────────────────────────────────────────

export function appendSearchRecord(record: SearchRecord): void {
  const db = getDb();

  const tx = db.transaction(() => {
    db.prepare(`
      INSERT INTO search_history (timestamp, source, query, project, cwd, session_id, result_count, duration_ms)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      record.timestamp, record.source, record.query, record.project ?? null,
      record.cwd ?? null, record.sessionId ?? null, record.resultCount, record.durationMs,
    );

    const { id: historyId } = db.prepare<{ id: number }, []>("SELECT last_insert_rowid() as id").get()!;

    const insertResult = db.prepare(
      "INSERT INTO search_results (history_id, entry_id, title, score, tokens) VALUES (?, ?, ?, ?, ?)",
    );
    for (const r of record.results) {
      insertResult.run(historyId, r.id, r.title, r.score, r.tokens);
    }
  });
  tx();
}

// ── Load ───────────────────────────────────────────────────────────────

export function loadSearchHistory(opts?: {
  since?: Date;
  limit?: number;
}): SearchRecord[] {
  const db = getDb();

  const conditions: string[] = [];
  const params: (string | number)[] = [];

  if (opts?.since) {
    conditions.push("h.timestamp >= ?");
    params.push(opts.since.toISOString());
  }

  const where = conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";

  let limitClause = "";
  if (opts?.limit !== undefined && opts.limit > 0) {
    limitClause = `LIMIT ?`;
    params.push(opts.limit);
  }

  interface HistoryRow {
    id: number; timestamp: string; source: string; query: string;
    project: string | null; cwd: string | null; session_id: string | null;
    result_count: number; duration_ms: number;
  }
  const historyRows = db.prepare<HistoryRow, (string | number)[]>(`
    SELECT h.id, h.timestamp, h.source, h.query, h.project, h.cwd, h.session_id,
           h.result_count, h.duration_ms
    FROM search_history h
    ${where}
    ORDER BY h.timestamp DESC
    ${limitClause}
  `).all(...params);

  if (historyRows.length === 0) return [];

  // Batch load results for all history rows
  const historyIds = historyRows.map((h) => h.id);
  const placeholders = historyIds.map(() => "?").join(",");
  interface ResultRow {
    history_id: number; entry_id: string; title: string; score: number; tokens: number;
  }
  const resultRows = db.prepare<ResultRow, number[]>(`
    SELECT history_id, entry_id, title, score, tokens
    FROM search_results
    WHERE history_id IN (${placeholders})
  `).all(...historyIds);

  const resultsByHistory = new Map<number, SearchRecord["results"]>();
  for (const r of resultRows) {
    const list = resultsByHistory.get(r.history_id) ?? [];
    list.push({ id: r.entry_id, title: r.title, score: r.score, tokens: r.tokens });
    resultsByHistory.set(r.history_id, list);
  }

  return historyRows.map((h) => ({
    timestamp: h.timestamp,
    source: z.enum(["inject", "cli", "api"]).parse(h.source),
    query: h.query,
    project: h.project ?? undefined,
    cwd: h.cwd ?? undefined,
    sessionId: h.session_id ?? undefined,
    resultCount: h.result_count,
    results: resultsByHistory.get(h.id) ?? [],
    durationMs: h.duration_ms,
  }));
}

// ── Session entries ──────────────────────────────────────────────────────

export function getSessionEntries(
  sessionId: string,
): { id: string; title: string; score: number }[] {
  const db = getDb();

  const rows = db.prepare<{ id: string; title: string; score: number }, [string]>(`
    SELECT sr.entry_id as id, sr.title, MAX(sr.score) as score
    FROM search_results sr
    JOIN search_history sh ON sh.id = sr.history_id
    WHERE sh.session_id = ? AND sh.source = 'inject'
    GROUP BY sr.entry_id
  `).all(sessionId);

  return rows;
}

// ── Analytics ─────────────────────────────────────────────────────────

export interface SpeedTrendPoint {
  date: string;
  avgDurationMs: number;
  queryCount: number;
}

export interface ScoreBucket {
  range: string;
  count: number;
}

export interface SearchAnalytics {
  speedTrend: SpeedTrendPoint[];
  scoreDistribution: ScoreBucket[];
}

export function getSearchAnalytics(): SearchAnalytics {
  const db = getDb();

  // Speed trend: avg duration and query count per day, last 30 days
  interface SpeedRow {
    date: string;
    avg_duration: number;
    query_count: number;
  }
  const speedRows = db.prepare<SpeedRow, []>(`
    SELECT DATE(timestamp) as date,
           AVG(duration_ms) as avg_duration,
           COUNT(*) as query_count
    FROM search_history
    WHERE timestamp >= DATE('now', '-30 days')
    GROUP BY DATE(timestamp)
    ORDER BY date ASC
  `).all();

  const speedTrend: SpeedTrendPoint[] = speedRows.map((r) => ({
    date: r.date,
    avgDurationMs: r.avg_duration,
    queryCount: r.query_count,
  }));

  // Score distribution: histogram of result scores in 5 buckets
  interface BucketRow {
    bucket: string;
    count: number;
  }
  const bucketRows = db.prepare<BucketRow, []>(`
    SELECT
      CASE
        WHEN score < 0.2 THEN '0.0–0.2'
        WHEN score < 0.4 THEN '0.2–0.4'
        WHEN score < 0.6 THEN '0.4–0.6'
        WHEN score < 0.8 THEN '0.6–0.8'
        ELSE '0.8–1.0'
      END as bucket,
      COUNT(*) as count
    FROM search_results
    GROUP BY bucket
    ORDER BY bucket ASC
  `).all();

  const scoreDistribution: ScoreBucket[] = bucketRows.map((r) => ({
    range: r.bucket,
    count: r.count,
  }));

  return { speedTrend, scoreDistribution };
}

// ── Stats ──────────────────────────────────────────────────────────────

export function getSearchStats(): SearchStats {
  const db = getDb();

  const total = db.prepare<{ cnt: number }, []>("SELECT COUNT(*) as cnt FROM search_history").get()!;
  if (total.cnt === 0) {
    return { totalQueries: 0, bySource: {}, zeroResultQueries: 0, avgResultCount: 0, topServedEntries: [], avgScoreOfServed: 0 };
  }

  const bySourceRows = db.prepare<{ source: string; cnt: number }, []>(
    "SELECT source, COUNT(*) as cnt FROM search_history GROUP BY source",
  ).all();
  const bySource: Record<string, number> = {};
  for (const r of bySourceRows) bySource[r.source] = r.cnt;

  const zeroResult = db.prepare<{ cnt: number }, []>(
    "SELECT COUNT(*) as cnt FROM search_history WHERE result_count = 0",
  ).get()!;

  const avgResult = db.prepare<{ avg: number }, []>(
    "SELECT AVG(result_count) as avg FROM search_history",
  ).get()!;

  const topEntries = db.prepare<{ id: string; title: string; count: number }, []>(`
    SELECT sr.entry_id as id, sr.title, COUNT(*) as count
    FROM search_results sr
    GROUP BY sr.entry_id
    ORDER BY count DESC
    LIMIT 10
  `).all();

  const avgScore = db.prepare<{ avg: number | null }, []>(
    "SELECT AVG(score) as avg FROM search_results",
  ).get()!;

  return {
    totalQueries: total.cnt,
    bySource,
    zeroResultQueries: zeroResult.cnt,
    avgResultCount: avgResult.avg,
    topServedEntries: topEntries,
    avgScoreOfServed: avgScore.avg ?? 0,
  };
}
