import { test, expect, describe } from "bun:test";
import { decodeProjectName, decodePath } from "./native-memories.ts";

/** Mock existsFn that recognizes a specific set of paths */
function mockFs(paths: Set<string>): (p: string) => boolean {
  return (p) => paths.has(p);
}

describe("decodePath", () => {
  test("decodes path with hyphenated directory name", () => {
    // Simulates: /Users/dev/projects/my-app exists
    const exists = mockFs(new Set([
      "/Users",
      "/Users/dev",
      "/Users/dev/projects",
      "/Users/dev/projects/my-app",
    ]));
    expect(decodePath("-Users-dev-projects-my-app", exists)).toBe("/Users/dev/projects/my-app");
  });

  test("decodes path with multiple hyphens in directory name", () => {
    const exists = mockFs(new Set([
      "/Users",
      "/Users/dev",
      "/Users/dev/projects",
      "/Users/dev/projects/zenity-outpost-related",
    ]));
    expect(decodePath("-Users-dev-projects-zenity-outpost-related", exists))
      .toBe("/Users/dev/projects/zenity-outpost-related");
  });

  test("falls back to hyphenated join for non-existent paths", () => {
    const exists = mockFs(new Set());
    const decoded = decodePath("-nonexistent-path-somewhere", exists);
    expect(decoded).toContain("nonexistent");
  });

  test("handles empty encoded string", () => {
    expect(decodePath("")).toBe("/");
  });

  test("prefers longest matching segment", () => {
    // Both /a/b and /a/b-c exist, but /a/b-c is longer
    const exists = mockFs(new Set(["/a", "/a/b", "/a/b-c"]));
    expect(decodePath("-a-b-c", exists)).toBe("/a/b-c");
  });
});

describe("decodeProjectName", () => {
  test("extracts project name from decoded path", () => {
    const exists = mockFs(new Set([
      "/Users",
      "/Users/dev",
      "/Users/dev/private",
      "/Users/dev/private/ctx-hive",
    ]));
    expect(decodeProjectName("-Users-dev-private-ctx-hive", exists)).toBe("ctx-hive");
  });

  test("handles simple path without hyphens in project name", () => {
    const exists = mockFs(new Set([
      "/Users",
      "/Users/dev",
      "/Users/dev/Projects",
      "/Users/dev/Projects/zenity",
    ]));
    expect(decodeProjectName("-Users-dev-Projects-zenity", exists)).toBe("zenity");
  });
});
