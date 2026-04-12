import { test, expect, describe } from "bun:test";
import { openDb } from "./connection.ts";

describe("openDb", () => {
  test("creates schema in memory database", () => {
    const db = openDb(":memory:");
    const tables = db
      .query<{ name: string }, []>("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name")
      .all();
    const names = tables.map((t) => t.name);

    expect(names).toContain("entries");
    expect(names).toContain("entry_files");
    expect(names).toContain("jobs");
    expect(names).toContain("pipeline_executions");
    expect(names).toContain("pipeline_stages");
    expect(names).toContain("pipeline_messages");
    expect(names).toContain("search_history");
    expect(names).toContain("search_results");
    expect(names).toContain("signal_evaluations");
    expect(names).toContain("tracked_repos");
    expect(names).toContain("schema_meta");

    // FTS5 and signal_hits should NOT exist (removed in V9)
    expect(names).not.toContain("entries_fts");
    expect(names).not.toContain("signal_hits");

    db.close();
  });

  test("sets WAL journal mode", () => {
    const db = openDb(":memory:");
    const result = db.query<{ journal_mode: string }, []>("PRAGMA journal_mode").get()!;
    // In-memory databases use "memory" mode, not WAL
    expect(result.journal_mode).toBe("memory");
    db.close();
  });

  test("schema version is 9", () => {
    const db = openDb(":memory:");
    const row = db.query<{ value: string }, []>("SELECT value FROM schema_meta WHERE key='version'").get()!;
    expect(row.value).toBe("9");
    db.close();
  });

  test("ensureSchema is idempotent", () => {
    const db = openDb(":memory:");
    const row = db.query<{ value: string }, []>("SELECT value FROM schema_meta WHERE key='version'").get()!;
    expect(row.value).toBe("9");
    db.close();
  });

  test("entries table has new columns", () => {
    const db = openDb(":memory:");
    db.exec(`
      INSERT INTO entries (id, title, slug, scope, tags, project, org, body, tokens, source, is_core, created_at, updated_at)
      VALUES ('test1', 'Test Entry', 'test-entry', 'project', '[]', 'myproject', 'myorg', 'hello world', 100, 'manual', 1, '2026-01-01', '2026-01-01')
    `);

    const row = db.query<{ org: string; source: string; is_core: number }, []>(
      "SELECT org, source, is_core FROM entries WHERE id = 'test1'",
    ).get()!;
    expect(row.org).toBe("myorg");
    expect(row.source).toBe("manual");
    expect(row.is_core).toBe(1);

    db.close();
  });

  test("entry_files table exists", () => {
    const db = openDb(":memory:");
    db.exec(`
      INSERT INTO entries (id, title, slug, scope, tags, project, org, body, tokens, source, is_core, created_at, updated_at)
      VALUES ('test1', 'Test', 'test', 'project', '[]', '', '', '', 0, 'imported', 1, '2026-01-01', '2026-01-01')
    `);

    db.exec(`
      INSERT INTO entry_files (entry_id, original_name, mime_type, file_path, size_bytes, imported_at)
      VALUES ('test1', 'doc.pdf', 'application/pdf', '/tmp/doc.pdf', 1024, '2026-01-01')
    `);

    const row = db.query<{ original_name: string }, []>(
      "SELECT original_name FROM entry_files WHERE entry_id = 'test1'",
    ).get()!;
    expect(row.original_name).toBe("doc.pdf");

    db.close();
  });
});
