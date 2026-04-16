/**
 * Heuristic-based change detection for native memory sync.
 * Pure functions — no side effects, no DB access.
 */
import { createHash } from "node:crypto";

// ── Constants ────────────────────────────────────────────────────────

/** Minimum number of non-blank lines that must differ to be "meaningful".
 *  Note: bag-of-lines counts an in-place edit as +1 removed, +1 added = 2. */
const MIN_CHANGED_LINES = 3;

/** Minimum total character count of changed lines to be "meaningful".
 *  This counts full line lengths (not character-level diff), so a single
 *  small line edit typically totals 20-25 chars. */
const MIN_CHANGED_CHARS = 30;

/** Maximum length for revision reason strings */
const MAX_REASON_LENGTH = 200;

// ── Content normalization ────────────────────────────────────────────

/**
 * Normalize text to ignore trivial formatting differences:
 * - CRLF → LF
 * - Trim trailing whitespace per line
 * - Collapse 3+ consecutive newlines into 2
 * - Trim leading/trailing whitespace overall
 */
export function normalizeContent(text: string): string {
  return text
    .replace(/\r\n/g, "\n")
    .split("\n")
    .map((line) => line.trimEnd())
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

/**
 * Hash normalized title + body. Same semantic content → same hash,
 * regardless of whitespace/formatting differences.
 */
export function normalizedHash(title: string, body: string): string {
  const normalized = `${normalizeContent(title)}\n${normalizeContent(body)}`;
  return createHash("sha256").update(normalized).digest("hex").slice(0, 16);
}

/**
 * Raw (non-normalized) content hash for fast cache lookups.
 */
export function rawHash(title: string, body: string): string {
  return createHash("sha256").update(`${title}\n${body}`).digest("hex").slice(0, 16);
}

// ── Change analysis ──────────────────────────────────────────────────

export interface ChangeAnalysis {
  /** Whether the change is meaningful enough to record as a revision */
  isMeaningful: boolean;
  /** Human-readable description of what changed */
  reason: string;
}

/**
 * Analyze the diff between old and new content to determine
 * if the change is meaningful and generate a descriptive reason.
 */
export function analyzeChange(
  oldTitle: string,
  oldBody: string,
  newTitle: string,
  newBody: string,
): ChangeAnalysis {
  const parts: string[] = [];
  let forceMeaningful = false;

  // ── Title change ───────────────────────────────────────────────
  const normOldTitle = normalizeContent(oldTitle);
  const normNewTitle = normalizeContent(newTitle);
  if (normOldTitle !== normNewTitle) {
    parts.push(`title: '${truncate(normOldTitle, 40)}' → '${truncate(normNewTitle, 40)}'`);
    forceMeaningful = true;
  }

  // ── Body change ────────────────────────────────────────────────
  const normOldBody = normalizeContent(oldBody);
  const normNewBody = normalizeContent(newBody);

  if (normOldBody === normNewBody) {
    // Only title changed (or nothing changed after normalization)
    if (parts.length === 0) {
      return { isMeaningful: false, reason: "" };
    }
    return { isMeaningful: true, reason: buildReason(parts) };
  }

  // Empty ↔ non-empty transitions are always meaningful
  if (normOldBody === "" && normNewBody !== "") {
    parts.push("content added");
    return { isMeaningful: true, reason: buildReason(parts) };
  }
  if (normOldBody !== "" && normNewBody === "") {
    parts.push("content removed");
    return { isMeaningful: true, reason: buildReason(parts) };
  }

  // ── Section-level analysis ─────────────────────────────────────
  const oldSections = extractHeadings(normOldBody);
  const newSections = extractHeadings(normNewBody);

  const addedSections = newSections.filter((s) => !oldSections.includes(s));
  const removedSections = oldSections.filter((s) => !newSections.includes(s));

  if (addedSections.length > 0) {
    parts.push(`added section${addedSections.length > 1 ? "s" : ""}: ${addedSections.map((s) => `'${s}'`).join(", ")}`);
    forceMeaningful = true;
  }
  if (removedSections.length > 0) {
    parts.push(`removed section${removedSections.length > 1 ? "s" : ""}: ${removedSections.map((s) => `'${s}'`).join(", ")}`);
    forceMeaningful = true;
  }

  // ── Line-level diff (bag-of-lines) ────────────────────────────
  const oldBag = lineBag(normOldBody);
  const newBag = lineBag(normNewBody);

  const { added, removed, addedChars, removedChars } = diffBags(oldBag, newBag);

  if (added > 0 || removed > 0) {
    const lineParts: string[] = [];
    if (added > 0) lineParts.push(`+${added}`);
    if (removed > 0) lineParts.push(`-${removed}`);
    parts.push(`${lineParts.join(", ")} lines`);
  }

  // ── Threshold check ────────────────────────────────────────────
  if (forceMeaningful) {
    return { isMeaningful: true, reason: buildReason(parts) };
  }

  const totalChangedChars = addedChars + removedChars;
  const totalChangedLines = added + removed;

  if (totalChangedLines < MIN_CHANGED_LINES && totalChangedChars < MIN_CHANGED_CHARS) {
    return { isMeaningful: false, reason: "" };
  }

  return { isMeaningful: true, reason: buildReason(parts) };
}

// ── Helpers ──────────────────────────────────────────────────────────

/** Extract markdown heading text (lines starting with #) */
function extractHeadings(body: string): string[] {
  return body
    .split("\n")
    .filter((line) => /^#{1,6}\s+/.test(line))
    .map((line) => line.replace(/^#{1,6}\s+/, "").trim());
}

/** Build a multiset of non-blank lines */
function lineBag(text: string): Map<string, number> {
  const bag = new Map<string, number>();
  for (const line of text.split("\n")) {
    if (line.trim() === "") continue;
    bag.set(line, (bag.get(line) ?? 0) + 1);
  }
  return bag;
}

interface BagDiff {
  added: number;
  removed: number;
  addedChars: number;
  removedChars: number;
}

/** Compare two line bags, returning counts of added/removed lines and characters */
function diffBags(oldBag: Map<string, number>, newBag: Map<string, number>): BagDiff {
  let added = 0;
  let removed = 0;
  let addedChars = 0;
  let removedChars = 0;

  // Lines removed (in old but not in new, or fewer in new)
  for (const [line, oldCount] of oldBag) {
    const newCount = newBag.get(line) ?? 0;
    const diff = oldCount - newCount;
    if (diff > 0) {
      removed += diff;
      removedChars += line.length * diff;
    }
  }

  // Lines added (in new but not in old, or more in new)
  for (const [line, newCount] of newBag) {
    const oldCount = oldBag.get(line) ?? 0;
    const diff = newCount - oldCount;
    if (diff > 0) {
      added += diff;
      addedChars += line.length * diff;
    }
  }

  return { added, removed, addedChars, removedChars };
}

function truncate(text: string, maxLen: number): string {
  if (text.length <= maxLen) return text;
  return text.slice(0, maxLen - 3) + "...";
}

function buildReason(parts: string[]): string {
  const reason = parts.join("; ");
  if (reason.length <= MAX_REASON_LENGTH) return reason;
  return reason.slice(0, MAX_REASON_LENGTH - 3) + "...";
}
