import { getDb } from "../db/connection.ts";

// ── Types ──────────────────────────────────────────────────────────────

export interface RelevanceEval {
  evaluatedAt: string;
  sessionId: string;
  rating: -1 | 0 | 1 | 2;
  reason?: string;
}

// ── Constants ──────────────────────────────────────────────────────────

const RELEVANCE_HALF_LIFE_DAYS = 60;
const RELEVANCE_DECAY_LAMBDA = Math.LN2 / RELEVANCE_HALF_LIFE_DAYS;
const EVAL_PRUNE_DAYS = 365;

const RATING_MAP: Record<number, number> = {
  [-1]: 0,
  [0]: 0.25,
  [1]: 0.75,
  [2]: 1.0,
};

// ── Helpers ────────────────────────────────────────────────────────────

export function daysBetween(a: Date, b: Date): number {
  return Math.abs(b.getTime() - a.getTime()) / (1000 * 60 * 60 * 24);
}

// ── Score Computation ──────────────────────────────────────────────────

export function computeRelevanceScore(evals: RelevanceEval[], now: Date): number {
  if (evals.length === 0) return 0.5;

  let weightedSum = 0;
  let weightTotal = 0;

  for (const ev of evals) {
    const daysAgo = daysBetween(new Date(ev.evaluatedAt), now);
    const weight = Math.exp(-RELEVANCE_DECAY_LAMBDA * daysAgo);
    const normalized = RATING_MAP[ev.rating] ?? 0.5;
    weightedSum += normalized * weight;
    weightTotal += weight;
  }

  return weightTotal > 0 ? weightedSum / weightTotal : 0.5;
}

// ── Recording ──────────────────────────────────────────────────────────

export function recordEvaluation(
  entryId: string,
  evaluation: RelevanceEval,
): void {
  const db = getDb();
  db.prepare(
    "INSERT INTO signal_evaluations (entry_id, session_id, rating, reason, evaluated_at) VALUES (?, ?, ?, ?, ?)",
  ).run(entryId, evaluation.sessionId, evaluation.rating, evaluation.reason ?? null, evaluation.evaluatedAt);
}

// ── Query ──────────────────────────────────────────────────────────────

export function getSignalScores(entryIds: string[]): Record<string, number> {
  const signals = getSignalsForEntries(entryIds);
  const scores: Record<string, number> = {};
  for (const [id, s] of Object.entries(signals)) {
    scores[id] = s.score;
  }
  return scores;
}

export interface EntrySignals {
  evaluations: RelevanceEval[];
  score: number;
  scoreComputedAt: string;
}

export function getSignalsForEntries(entryIds: string[]): Record<string, EntrySignals> {
  if (entryIds.length === 0) return {};
  const db = getDb();
  const now = new Date();
  const nowIso = now.toISOString();

  const placeholders = entryIds.map(() => "?").join(",");

  const evals = db.prepare<RelevanceEval & { entry_id: string }, string[]>(
    `SELECT entry_id, evaluated_at as evaluatedAt, session_id as sessionId, rating, reason FROM signal_evaluations WHERE entry_id IN (${placeholders})`,
  ).all(...entryIds);

  const evalsByEntry = new Map<string, RelevanceEval[]>();
  for (const e of evals) {
    const list = evalsByEntry.get(e.entry_id) ?? [];
    list.push({ evaluatedAt: e.evaluatedAt, sessionId: e.sessionId, rating: e.rating, reason: e.reason });
    evalsByEntry.set(e.entry_id, list);
  }

  const result: Record<string, EntrySignals> = {};
  for (const id of entryIds) {
    const entryEvals = evalsByEntry.get(id) ?? [];
    result[id] = {
      evaluations: entryEvals,
      score: computeRelevanceScore(entryEvals, now),
      scoreComputedAt: nowIso,
    };
  }

  return result;
}

// ── Prune ──────────────────────────────────────────────────────────────

export function pruneOldEvaluations(): void {
  const db = getDb();
  const now = new Date();
  const evalCutoff = new Date(now.getTime() - EVAL_PRUNE_DAYS * 24 * 60 * 60 * 1000).toISOString();

  db.prepare("DELETE FROM signal_evaluations WHERE evaluated_at < ?").run(evalCutoff);
  db.exec("DELETE FROM signal_evaluations WHERE entry_id NOT IN (SELECT id FROM entries)");
}
