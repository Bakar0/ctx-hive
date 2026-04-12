import { test, expect, describe } from "bun:test";
import {
  computeRelevanceScore,
  daysBetween,
  type RelevanceEval,
} from "./signals.ts";

// ── Helpers ────────────────────────────────────────────────────────────

function daysAgoISO(n: number): string {
  const d = new Date();
  d.setDate(d.getDate() - n);
  return d.toISOString();
}

// ── daysBetween ────────────────────────────────────────────────────────

describe("daysBetween", () => {
  test("same date returns 0", () => {
    const d = new Date("2026-03-22");
    expect(daysBetween(d, d)).toBe(0);
  });

  test("one day apart", () => {
    const a = new Date("2026-03-22");
    const b = new Date("2026-03-23");
    expect(daysBetween(a, b)).toBeCloseTo(1, 1);
  });

  test("order does not matter", () => {
    const a = new Date("2026-03-01");
    const b = new Date("2026-03-15");
    expect(daysBetween(a, b)).toBeCloseTo(daysBetween(b, a), 5);
  });
});

// ── computeRelevanceScore ──────────────────────────────────────────────

describe("computeRelevanceScore", () => {
  const now = new Date();

  test("no evaluations returns 0.5 (neutral)", () => {
    expect(computeRelevanceScore([], now)).toBe(0.5);
  });

  test("single positive evaluation", () => {
    const evals: RelevanceEval[] = [
      { evaluatedAt: daysAgoISO(0), sessionId: "s1", rating: 2 },
    ];
    const score = computeRelevanceScore(evals, now);
    expect(score).toBeCloseTo(1.0, 1);
  });

  test("single negative evaluation", () => {
    const evals: RelevanceEval[] = [
      { evaluatedAt: daysAgoISO(0), sessionId: "s1", rating: -1 },
    ];
    const score = computeRelevanceScore(evals, now);
    expect(score).toBeCloseTo(0, 1);
  });

  test("mixed evaluations average out", () => {
    const evals: RelevanceEval[] = [
      { evaluatedAt: daysAgoISO(0), sessionId: "s1", rating: 2 },
      { evaluatedAt: daysAgoISO(0), sessionId: "s2", rating: -1 },
    ];
    const score = computeRelevanceScore(evals, now);
    expect(score).toBeCloseTo(0.5, 1);
  });

  test("recent evaluations outweigh old ones", () => {
    const recentGood: RelevanceEval[] = [
      { evaluatedAt: daysAgoISO(1), sessionId: "s1", rating: 2 },
      { evaluatedAt: daysAgoISO(120), sessionId: "s2", rating: -1 },
    ];
    const score = computeRelevanceScore(recentGood, now);
    expect(score).toBeGreaterThan(0.5);
  });

  test("rating 0 maps to 0.25", () => {
    const evals: RelevanceEval[] = [
      { evaluatedAt: daysAgoISO(0), sessionId: "s1", rating: 0 },
    ];
    const score = computeRelevanceScore(evals, now);
    expect(score).toBeCloseTo(0.25, 1);
  });

  test("rating 1 maps to 0.75", () => {
    const evals: RelevanceEval[] = [
      { evaluatedAt: daysAgoISO(0), sessionId: "s1", rating: 1 },
    ];
    const score = computeRelevanceScore(evals, now);
    expect(score).toBeCloseTo(0.75, 1);
  });
});
