import { test, expect, describe } from "bun:test";
import { decodeProjectName, decodePath } from "./native-memories.ts";

describe("decodePath", () => {
  test("decodes a real project path with filesystem checks", () => {
    // This test uses actual filesystem paths that exist on the dev machine.
    // It verifies the greedy filesystem-based decode resolves hyphens correctly.
    const encoded = "-Users-barakmor-private-ctx-hive";
    const decoded = decodePath(encoded);
    expect(decoded).toBe("/Users/barakmor/private/ctx-hive");
  });

  test("falls back to hyphenated join for non-existent paths", () => {
    const encoded = "-nonexistent-path-somewhere";
    const decoded = decodePath(encoded);
    // Can't resolve any segment, joins everything
    expect(decoded).toContain("nonexistent");
  });

  test("handles empty encoded string", () => {
    expect(decodePath("")).toBe("/");
  });
});

describe("decodeProjectName", () => {
  test("extracts project name from real encoded path", () => {
    expect(decodeProjectName("-Users-barakmor-private-ctx-hive")).toBe("ctx-hive");
  });

  test("handles paths without hyphens in project name", () => {
    // If /Users/barakmor/Projects/zenity exists, this resolves correctly
    const result = decodeProjectName("-Users-barakmor-Projects-zenity");
    expect(result).toBeTruthy();
  });
});
