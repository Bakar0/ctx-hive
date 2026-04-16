// Reads Claude Code's native memory files from ~/.claude/projects/{project}/memory/.
// Never writes back to these files — read-only integration.
import { join, basename } from "node:path";
import { readdirSync, statSync, existsSync } from "node:fs";
import { CLAUDE_PROJECTS_DIR } from "./claude-paths.ts";

// ── Types ──────────────────────────────────────────────────────────────

export interface NativeMemory {
  /** Absolute path to the .md file */
  filePath: string;
  /** Project name derived from the decoded directory path */
  project: string;
  /** Frontmatter: name */
  name: string;
  /** Frontmatter: description */
  description: string;
  /** Frontmatter: type (user, feedback, project, reference) */
  type: string;
  /** Body content (after frontmatter) */
  body: string;
  /** File modification time (ISO string) */
  mtime: string;
}

// ── Path decoding ──────────────────────────────────────────────────────

/**
 * Decode a Claude Code encoded directory name back to the original absolute path.
 * The encoding replaces "/" with "-", which is lossy when paths contain hyphens.
 * We resolve ambiguity by checking which path segments actually exist on disk.
 *
 * e.g. "-Users-barakmor-Projects-zenity-outpost-related"
 *   → "/Users/barakmor/Projects/zenity-outpost-related"
 */
export function decodePath(encoded: string, existsFn: (p: string) => boolean = existsSync): string {
  const segments = encoded.split("-").filter(Boolean);
  if (segments.length === 0) return "/";

  let current = "/";
  let remaining = segments.slice();

  while (remaining.length > 0) {
    let found = false;
    // Try longest match first — a segment like "zenity-outpost-related"
    // is more specific than just "zenity"
    for (let len = remaining.length; len >= 1; len--) {
      const candidate = join(current, remaining.slice(0, len).join("-"));
      try {
        if (existsFn(candidate)) {
          current = candidate;
          remaining = remaining.slice(len);
          found = true;
          break;
        }
      } catch {
        continue;
      }
    }
    if (!found) {
      // Can't resolve — join everything remaining as hyphenated
      current = join(current, remaining.join("-"));
      break;
    }
  }

  return current;
}

/**
 * Decode a Claude Code project directory name to a project name.
 * Uses filesystem checks to handle hyphens in directory names.
 */
export function decodeProjectName(encoded: string, existsFn?: (p: string) => boolean): string {
  return basename(decodePath(encoded, existsFn));
}

// ── Frontmatter parsing ────────────────────────────────────────────────

interface ParsedMemory {
  name: string;
  description: string;
  type: string;
  body: string;
}

function parseNativeFrontmatter(raw: string): ParsedMemory {
  const match = /^---\n([\s\S]*?)\n---\n?([\s\S]*)$/.exec(raw);

  // Files without frontmatter — use the first heading or first line as the name
  if (match === null) {
    const body = raw.trim();
    const headingMatch = /^#\s+(.+)$/m.exec(body);
    return {
      name: headingMatch !== null ? headingMatch[1]! : "",
      description: "",
      type: "reference",
      body,
    };
  }

  const [, yamlBlock = "", bodyRaw = ""] = match;
  const body = bodyRaw.trim();

  const fields: Record<string, string> = {};
  for (const line of yamlBlock.split("\n")) {
    const colonIdx = line.indexOf(":");
    if (colonIdx === -1) continue;
    const key = line.slice(0, colonIdx).trim();
    let value = line.slice(colonIdx + 1).trim();
    if (value.startsWith('"') && value.endsWith('"')) {
      value = value.slice(1, -1);
    }
    fields[key] = value;
  }

  return {
    name: fields.name ?? "",
    description: fields.description ?? "",
    type: fields.type ?? "",
    body,
  };
}

// ── Load all native memories ───────────────────────────────────────────

/**
 * Scan all Claude Code project directories for memory files.
 * Returns parsed native memories from all projects.
 */
export async function loadAllNativeMemories(): Promise<NativeMemory[]> {
  const results: NativeMemory[] = [];

  let projectDirs: string[];
  try {
    projectDirs = readdirSync(CLAUDE_PROJECTS_DIR);
  } catch {
    return results;
  }

  for (const dirName of projectDirs) {
    const memoryDir = join(CLAUDE_PROJECTS_DIR, dirName, "memory");

    let files: string[];
    try {
      files = readdirSync(memoryDir);
    } catch {
      continue;
    }

    const project = decodeProjectName(dirName);

    for (const fileName of files) {
      if (fileName === "MEMORY.md" || !fileName.endsWith(".md")) continue;

      const filePath = join(memoryDir, fileName);

      try {
        const stat = statSync(filePath);
        if (!stat.isFile()) continue;

        const content = await Bun.file(filePath).text();
        const parsed = parseNativeFrontmatter(content);

        results.push({
          filePath,
          project,
          name: parsed.name,
          description: parsed.description,
          type: parsed.type,
          body: parsed.body,
          mtime: stat.mtime.toISOString(),
        });
      } catch {
        continue;
      }
    }
  }

  return results;
}
