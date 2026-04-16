import { describe, expect, test } from "bun:test";
import { normalizeContent, normalizedHash, rawHash, analyzeChange } from "./native-sync-diff.ts";

// ── normalizeContent ─────────────────────────────────────────────────

describe("normalizeContent", () => {
  test("trims trailing whitespace from lines", () => {
    expect(normalizeContent("hello   \nworld  ")).toBe("hello\nworld");
  });

  test("collapses 3+ blank lines into one blank line", () => {
    expect(normalizeContent("a\n\n\n\nb")).toBe("a\n\nb");
  });

  test("converts CRLF to LF", () => {
    expect(normalizeContent("a\r\nb\r\nc")).toBe("a\nb\nc");
  });

  test("trims leading and trailing whitespace", () => {
    expect(normalizeContent("  \n  hello  \n  ")).toBe("hello");
  });

  test("is idempotent", () => {
    const input = "# Title\n\nSome text\n\n## Section\n\nMore text";
    expect(normalizeContent(normalizeContent(input))).toBe(normalizeContent(input));
  });

  test("handles empty string", () => {
    expect(normalizeContent("")).toBe("");
  });

  test("preserves meaningful content", () => {
    const input = "# Title\n\nLine one\nLine two";
    expect(normalizeContent(input)).toBe("# Title\n\nLine one\nLine two");
  });
});

// ── normalizedHash ───────────────────────────────────────────────────

describe("normalizedHash", () => {
  test("same content with different whitespace produces same hash", () => {
    const h1 = normalizedHash("Title", "body text  ");
    const h2 = normalizedHash("Title", "body text");
    expect(h1).toBe(h2);
  });

  test("same content with different blank lines produces same hash", () => {
    const h1 = normalizedHash("Title", "a\n\n\n\nb");
    const h2 = normalizedHash("Title", "a\n\nb");
    expect(h1).toBe(h2);
  });

  test("different content produces different hashes", () => {
    const h1 = normalizedHash("Title", "body A");
    const h2 = normalizedHash("Title", "body B");
    expect(h1).not.toBe(h2);
  });

  test("title difference produces different hash", () => {
    const h1 = normalizedHash("Title A", "body");
    const h2 = normalizedHash("Title B", "body");
    expect(h1).not.toBe(h2);
  });
});

// ── rawHash ──────────────────────────────────────────────────────────

describe("rawHash", () => {
  test("same input produces same hash", () => {
    expect(rawHash("t", "b")).toBe(rawHash("t", "b"));
  });

  test("whitespace difference produces different hash", () => {
    expect(rawHash("t", "b ")).not.toBe(rawHash("t", "b"));
  });
});

// ── analyzeChange ────────────────────────────────────────────────────

describe("analyzeChange", () => {
  // ── Title changes ──────────────────────────────────────────────

  test("title change is always meaningful", () => {
    const result = analyzeChange("Old Title", "body", "New Title", "body");
    expect(result.isMeaningful).toBe(true);
    expect(result.reason).toContain("title:");
    expect(result.reason).toContain("Old Title");
    expect(result.reason).toContain("New Title");
  });

  test("title-only whitespace change is not meaningful", () => {
    const result = analyzeChange("Title  ", "body", "Title", "body");
    expect(result.isMeaningful).toBe(false);
  });

  // ── Body: section changes ─────────────────────────────────────

  test("added markdown section is meaningful", () => {
    const oldBody = "# Intro\n\nSome text";
    const newBody = "# Intro\n\nSome text\n\n## New Section\n\nNew content here";
    const result = analyzeChange("Title", oldBody, "Title", newBody);
    expect(result.isMeaningful).toBe(true);
    expect(result.reason).toContain("added section");
    expect(result.reason).toContain("New Section");
  });

  test("removed markdown section is meaningful", () => {
    const oldBody = "# Intro\n\nText\n\n## Old Section\n\nOld content";
    const newBody = "# Intro\n\nText";
    const result = analyzeChange("Title", oldBody, "Title", newBody);
    expect(result.isMeaningful).toBe(true);
    expect(result.reason).toContain("removed section");
    expect(result.reason).toContain("Old Section");
  });

  // ── Body: meaningful line changes ──────────────────────────────

  test("substantial line additions are meaningful", () => {
    const oldBody = "line1\nline2";
    const newBody = "line1\nline2\nnew line three added here\nnew line four added here";
    const result = analyzeChange("Title", oldBody, "Title", newBody);
    expect(result.isMeaningful).toBe(true);
    expect(result.reason).toContain("+2");
    expect(result.reason).toContain("lines");
  });

  test("substantial line removals are meaningful", () => {
    const oldBody = "line1\nline2\nline three to remove\nline four to remove";
    const newBody = "line1\nline2";
    const result = analyzeChange("Title", oldBody, "Title", newBody);
    expect(result.isMeaningful).toBe(true);
    expect(result.reason).toContain("-2");
  });

  // ── Body: below threshold ──────────────────────────────────────

  test("single small line change is not meaningful", () => {
    const oldBody = "hello world\nline two";
    const newBody = "hello worl\nline two"; // 1 char removed in 1 line
    const result = analyzeChange("Title", oldBody, "Title", newBody);
    expect(result.isMeaningful).toBe(false);
  });

  test("single line change with enough chars IS meaningful", () => {
    const oldBody = "short";
    const newBody = "this is a completely different and longer line of text";
    const result = analyzeChange("Title", oldBody, "Title", newBody);
    expect(result.isMeaningful).toBe(true);
  });

  // ── Body: empty transitions ────────────────────────────────────

  test("empty to non-empty body is meaningful", () => {
    const result = analyzeChange("Title", "", "Title", "New content added");
    expect(result.isMeaningful).toBe(true);
    expect(result.reason).toContain("content added");
  });

  test("non-empty to empty body is meaningful", () => {
    const result = analyzeChange("Title", "Existing content", "Title", "");
    expect(result.isMeaningful).toBe(true);
    expect(result.reason).toContain("content removed");
  });

  // ── No change ──────────────────────────────────────────────────

  test("identical content returns not meaningful", () => {
    const result = analyzeChange("Title", "body", "Title", "body");
    expect(result.isMeaningful).toBe(false);
    expect(result.reason).toBe("");
  });

  test("whitespace-only body difference is not meaningful", () => {
    const result = analyzeChange("Title", "body  \n\n\n", "Title", "body");
    expect(result.isMeaningful).toBe(false);
  });

  // ── Combined changes ───────────────────────────────────────────

  test("title + body change includes both in reason", () => {
    const result = analyzeChange(
      "Old Title",
      "old line one\nold line two",
      "New Title",
      "new line one here\nnew line two here",
    );
    expect(result.isMeaningful).toBe(true);
    expect(result.reason).toContain("title:");
    expect(result.reason).toContain("lines");
  });

  // ── Reason formatting ──────────────────────────────────────────

  test("reason is truncated if too long", () => {
    // Create a change with many sections to generate a long reason
    const oldBody = Array.from({ length: 20 }, (_, i) => `## Section ${i}\n\nContent ${i}`).join("\n\n");
    const newBody = "# Just one section\n\nSimple content";
    const result = analyzeChange("Title", oldBody, "Title", newBody);
    expect(result.reason.length).toBeLessThanOrEqual(200);
  });
});
