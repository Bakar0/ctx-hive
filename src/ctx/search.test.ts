import { describe, test, expect } from "bun:test";
import { z } from "zod";
import { formatHuman, formatMarkdown, formatJson, type SearchResult } from "./search.ts";

function makeResult(overrides: Partial<SearchResult> = {}): SearchResult {
  return {
    id: "abc12345",
    title: "Test Entry",
    scope: "project",
    tags: ["test"],
    project: "my-app",
    org: "acme",
    source: "mined",
    isCore: false,
    created: "2026-01-01T00:00:00Z",
    updated: "2026-01-01T00:00:00Z",
    tokens: 100,
    path: "entries/project/test-entry.md",
    score: 0.85,
    excerpt: "This is a test entry",
    ...overrides,
  };
}

describe("formatHuman", () => {
  test("returns message for empty results", () => {
    expect(formatHuman([])).toBe("No results found.");
  });

  test("includes title, id, scope, score", () => {
    const output = formatHuman([makeResult()]);
    expect(output).toContain("Test Entry");
    expect(output).toContain("abc12345");
    expect(output).toContain("project");
    expect(output).toContain("0.85");
  });

  test("shows [CORE] for core entries", () => {
    const output = formatHuman([makeResult({ isCore: true })]);
    expect(output).toContain("[CORE]");
  });
});

describe("formatJson", () => {
  test("produces valid JSON with query and results", () => {
    const output = formatJson([makeResult()], "test query");
    const schema = z.object({ query: z.string(), results: z.array(z.object({ id: z.string() })) });
    const parsed = schema.parse(JSON.parse(output));
    expect(parsed.query).toBe("test query");
    expect(parsed.results).toHaveLength(1);
    expect(parsed.results[0]!.id).toBe("abc12345");
  });
});

describe("formatMarkdown", () => {
  test("returns message for empty results", () => {
    expect(formatMarkdown([])).toBe("No results found.");
  });

  test("includes markdown headers", () => {
    const output = formatMarkdown([makeResult()]);
    expect(output).toContain("### Test Entry");
    expect(output).toContain("**id:** abc12345");
  });

  test("shows **[CORE]** for core entries", () => {
    const output = formatMarkdown([makeResult({ isCore: true })]);
    expect(output).toContain("**[CORE]**");
  });
});
