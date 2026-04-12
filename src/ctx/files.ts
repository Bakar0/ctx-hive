import { join } from "node:path";
import { mkdir, unlink, copyFile } from "node:fs/promises";
import { extname, basename } from "node:path";
import { getDb } from "../db/connection.ts";
import { hiveRoot } from "./store.ts";

// ── Types ──────────────────────────────────────────────────────────────

export interface EntryFile {
  entryId: string;
  originalName: string;
  mimeType: string;
  filePath: string;
  sizeBytes: number;
  importedAt: string;
}

// ── Constants ──────────────────────────────────────────────────────────

const FILES_DIR = join(hiveRoot(), "files");

const MIME_MAP: Record<string, string> = {
  ".md": "text/markdown",
  ".txt": "text/plain",
  ".pdf": "application/pdf",
};

const SUPPORTED_EXTENSIONS = new Set(Object.keys(MIME_MAP));

// ── Text extraction ────────────────────────────────────────────────────

export async function extractText(filePath: string): Promise<string> {
  const ext = extname(filePath).toLowerCase();

  if (ext === ".md" || ext === ".txt") {
    return Bun.file(filePath).text();
  }

  if (ext === ".pdf") {
    return extractPdfText(filePath);
  }

  throw new Error(`Unsupported file type: ${ext}. Supported: ${[...SUPPORTED_EXTENSIONS].join(", ")}`);
}

async function extractPdfText(filePath: string): Promise<string> {
  const proc = Bun.spawn(["pdftotext", filePath, "-"], {
    stdout: "pipe",
    stderr: "pipe",
  });

  const [text, stderr] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
  ]);

  const exitCode = await proc.exited;
  if (exitCode !== 0) {
    throw new Error(`pdftotext failed (exit ${String(exitCode)}): ${stderr.trim()}. Install poppler-utils for PDF support.`);
  }

  return text.trim();
}

// ── File storage ───────────────────────────────────────────────────────

export async function storeFile(entryId: string, sourcePath: string): Promise<EntryFile> {
  const ext = extname(sourcePath).toLowerCase();
  if (!SUPPORTED_EXTENSIONS.has(ext)) {
    throw new Error(`Unsupported file type: ${ext}`);
  }

  await mkdir(FILES_DIR, { recursive: true });

  const originalName = basename(sourcePath);
  const destPath = join(FILES_DIR, `${entryId}${ext}`);
  await copyFile(sourcePath, destPath);

  const stat = await Bun.file(destPath).stat();
  const now = new Date().toISOString();

  const entryFile: EntryFile = {
    entryId,
    originalName,
    mimeType: MIME_MAP[ext] ?? "application/octet-stream",
    filePath: destPath,
    sizeBytes: stat?.size ?? 0,
    importedAt: now,
  };

  const db = getDb();
  db.prepare(
    "INSERT INTO entry_files (entry_id, original_name, mime_type, file_path, size_bytes, imported_at) VALUES (?, ?, ?, ?, ?, ?)",
  ).run(entryFile.entryId, entryFile.originalName, entryFile.mimeType, entryFile.filePath, entryFile.sizeBytes, entryFile.importedAt);

  return entryFile;
}

// ── File removal ───────────────────────────────────────────────────────

export async function removeFile(entryId: string): Promise<void> {
  const db = getDb();
  const row = db.prepare<{ file_path: string }, [string]>(
    "SELECT file_path FROM entry_files WHERE entry_id = ?",
  ).get(entryId);

  if (row !== null) {
    try {
      await unlink(row.file_path);
    } catch { /* file may already be gone */ }
    db.prepare("DELETE FROM entry_files WHERE entry_id = ?").run(entryId);
  }
}

// ── Query ──────────────────────────────────────────────────────────────

export function getEntryFile(entryId: string): EntryFile | null {
  const db = getDb();
  const row = db.prepare<{ entry_id: string; original_name: string; mime_type: string; file_path: string; size_bytes: number; imported_at: string }, [string]>(
    "SELECT * FROM entry_files WHERE entry_id = ?",
  ).get(entryId);

  if (row === null) return null;

  return {
    entryId: row.entry_id,
    originalName: row.original_name,
    mimeType: row.mime_type,
    filePath: row.file_path,
    sizeBytes: row.size_bytes,
    importedAt: row.imported_at,
  };
}
