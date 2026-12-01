import crypto from "node:crypto";
import { promises as fs } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import {
  blobOid,
  changeBlockContent,
  changeStableKeyFromBlock,
  fileAt,
  getCheckedOutBranch,
  getGitRoot,
  getHead,
  getProjectName,
  git,
  parseUnifiedDiff,
  rawBlobOids,
  changeBlocks,
} from "./git.js";
import type {
  AwaitEvent,
  ChangeState,
  Cover,
  Decision,
  DiffFile,
  DiffHunk,
  Guide,
  GuideTopic,
  QuestionPayload,
  ReviewComment,
  ReviewFile,
  ReviewMode,
  ReviewResult,
  ReviewState,
  ReviewerSave,
  SaveStamp,
  ThreadMessage,
  TopicSignOff,
  TopicStamp,
  TopicWarnings,
  LineSpan,
  UiAnnotationRecord,
} from "./types.js";
import { questionTarget, readUiAnnotations, uiAnnotationsForAgent } from "./uiannotations.js";
import {
  bodyBlocks,
  readTopicThreads,
  replyToTopicThread,
  takeTopicThreads,
  topicChangeRequests,
  topicQuestionPayload,
} from "./topicthreads.js";
import { entryLabel, lineBlocks } from "./topiclines.js";
import { shotDir } from "./uishots.js";
import { optionBlocks } from "./topicoptions.js";

export function nowIso() {
  return new Date().toISOString();
}

export function hash(text: string) {
  return crypto.createHash("sha256").update(text).digest("hex").slice(0, 16);
}

// An inclusive port range Galley picks its ports from (GALLEY_PORT_RANGE). Absent → DEFAULT_PORT_RANGE.
export type PortRange = { lo: number; hi: number };
const DEFAULT_PORT_RANGE: PortRange = { lo: 41000, hi: 50999 };

// GALLEY_PORT_RANGE ("lo-hi", inclusive, 1 ≤ lo ≤ hi ≤ 65535) narrows the ports Galley picks so an
// operator can list every desk origin in an exact-origin allowlist (Chrome's insecure-origins flag).
// Unset/blank → undefined; malformed → one warning, then undefined, so the default range applies.
export function resolvePortRange(
  value: string | undefined,
  warn: (message: string) => void,
): PortRange | undefined {
  const text = value?.trim();
  if (!text) return undefined;
  const m = /^(\d+)-(\d+)$/.exec(text);
  const lo = m ? Number(m[1]) : NaN;
  const hi = m ? Number(m[2]) : NaN;
  if (lo >= 1 && lo <= hi && hi <= 65535) return { lo, hi };
  warn(`GALLEY_PORT_RANGE: "${text}" is not a lo-hi port range within 1-65535 — ignoring it.`);
  return undefined;
}

// Every port of `range` once, starting at `preferred` and wrapping from hi back to lo — the order
// a listener probes when its preferred port is taken, so it stays inside the range.
export function portRangeWalk(preferred: number, range: PortRange) {
  const size = range.hi - range.lo + 1;
  return Array.from({ length: size }, (_, i) => range.lo + ((preferred - range.lo + i) % size));
}

export function inPortRange(port: number, range: PortRange) {
  return port >= range.lo && port <= range.hi;
}

// Deterministic per-repo+session port (41000–50999, or GALLEY_PORT_RANGE). A restarted desk binds
// the same origin, so an already-open tab self-heals through its state poll instead of dying on
// a dead random port. Collisions with foreign processes fall back at listen time (startServer).
export function stablePort(root: string, session: string, range?: PortRange) {
  return rangePort(`${root}:${sanitizeSession(session)}`, range);
}

// The UI proxy's port: the same scheme with a salt (one no sanitized session can produce), so a
// restarted desk serves the app on the same origin too — the open tab's iframe and its session
// cookies keep working. Collisions fall back to the next free port (startUiProxy).
export function stableUiPort(root: string, session: string, range?: PortRange) {
  return rangePort(`${root}:${sanitizeSession(session)}:ui`, range);
}

function rangePort(key: string, range = DEFAULT_PORT_RANGE) {
  return range.lo + (parseInt(hash(key).slice(0, 8), 16) % (range.hi - range.lo + 1));
}

export function sanitizeSession(session: string) {
  const cleaned = session.replace(/[^a-zA-Z0-9._-]/g, "-").replace(/^-+|-+$/g, "");
  return cleaned || "review";
}

// `parsedDiff` is the single parseUnifiedDiff(rawDiff) result assembleDiff already computed — kept
// on the source so the reload path can reuse it for skim resolution instead of re-parsing (issue
// 06). Empty when there's no diff (unchanged/untracked full-file, rawDiff ""). Exported for
// `galley guide check`, which resolves a guide's spans against one with no desk.
export type DiffSource = {
  files: ReviewFile[];
  changes: ChangeState[];
  rawDiff: string;
  parsedDiff: DiffFile[];
};
type FileContents = { oldContents: string; newContents: string };

// The parse of a state's rawDiff, computed once and memoized against the state object (GC-tied to
// it — not a growing module cache). buildReviewState seeds it with the exact DiffFile[] assembleDiff
// produced during the build, so the reload path's resolveSkim reuses that parse rather than parsing
// the same (multi-MB) rawDiff a second time. A caller holding a state built elsewhere — or reloaded
// from disk — falls back to parsing on first access. Same DiffFile[] either way: behavior identical.
const parsedDiffCache = new WeakMap<ReviewState, DiffFile[]>();
export function parsedDiffOf(state: ReviewState): DiffFile[] {
  let hit = parsedDiffCache.get(state);
  if (!hit) {
    hit = parseUnifiedDiff(state.rawDiff);
    parsedDiffCache.set(state, hit);
  }
  return hit;
}

// New-side line count the way git's `@@ -0,0 +1,N @@` and @pierre count: split on \n, dropping one
// trailing newline so a file ending in \n isn't over-counted by one. Stamps a hunk-less full-file
// add's +count (no hunk to sum) — mirrors the derivation the UI used to run over the embedded copy.
function lineCount(s: string): number {
  if (!s) return 0;
  const n = s.split("\n").length;
  return s.endsWith("\n") ? n - 1 : n;
}

// +added / −removed line counts from a parsed diff file's hunks.
function countHunkLines(hunks: DiffHunk[]): { added: number; removed: number } {
  let added = 0;
  let removed = 0;
  for (const h of hunks)
    for (const l of h.lines) {
      if (l.kind === "add") added++;
      else if (l.kind === "delete") removed++;
    }
  return { added, removed };
}

// Oversized-file thresholds (issue 05). A file whose diff would freeze the tab if rendered is
// stamped `oversized`; the UI paints a verdict-capable summary card instead of the diff. Fixed
// defaults, not user-configurable (see the PRD) — a real desk once held a 107 MB generated JSON
// whose diff took minutes to render, and any ONE of these catches that class. All computable from
// the diff + the lean stamps alone (never re-reading a committed blob).
const OVERSIZED_DIFF_BYTES = 1_000_000; // ~1 MB of unified-diff text for the file
const OVERSIZED_CHANGED_LINES = 5_000; // added + removed lines
const OVERSIZED_FILE_BYTES = 1_000_000; // new-side byte size, only where `size` is stamped

// Approximate byte length of a file's unified-diff text from its parsed hunks (each hunk header +
// each line's +/−/space prefix + content + newline). Close enough to catch a diff that would freeze
// the tab without retaining the raw per-file section on the state.
function diffTextBytes(hunks: DiffHunk[]): number {
  let n = 0;
  for (const h of hunks) {
    n += h.header.length + 1;
    for (const l of h.lines) n += Buffer.byteLength(l.text, "utf8") + 2;
  }
  return n;
}

function isOversized(diffBytes: number, changedLines: number, size?: number): boolean {
  return (
    diffBytes > OVERSIZED_DIFF_BYTES ||
    changedLines > OVERSIZED_CHANGED_LINES ||
    (size !== undefined && size > OVERSIZED_FILE_BYTES)
  );
}

// Change class from the diff's paths alone (no contents): deleted (+++ /dev/null → no newPath),
// added (--- /dev/null → no oldPath), renamed (distinct paths), else modified.
function changeKindOf(
  oldPath: string | undefined,
  newPath: string | undefined,
): ReviewFile["changeKind"] {
  if (!newPath) return "deleted";
  if (!oldPath) return "added";
  return oldPath !== newPath ? "renamed" : "modified";
}

// A whole-file entry (file mode's tracked-unchanged / untracked-add; a repo untracked add). The new
// side is always the working copy, so its byte size is free from the bytes we already hold. Carries
// no contents — the tab fetches them on open (readFileContents).
function fileEntry(filePath: string, oldContents: string, newContents: string): ReviewFile {
  const changeKind = changeKindOf(
    oldContents ? filePath : undefined,
    newContents ? filePath : undefined,
  );
  // Only a fresh add carries a +count here (no hunk to sum); a tracked-unchanged full file is 0/0.
  const added = changeKind === "added" ? lineCount(newContents) : 0;
  const removed = changeKind === "deleted" ? lineCount(oldContents) : 0;
  const size = Buffer.byteLength(newContents, "utf8");
  return {
    oldPath: filePath,
    newPath: filePath,
    hunks: [],
    path: filePath,
    contentHash: blobOid(newContents),
    changeKind,
    added,
    removed,
    renamePure: false,
    size,
    // Hunk-less full-file adds (the 107 MB generated-JSON class) have no diff bytes to sum, so the
    // changed-line count and byte size are what flag them.
    ...(isOversized(0, added + removed, size) ? { oversized: true } : {}),
  };
}

// Assemble review files + change blocks from an already-parsed unified diff, stamping lean metadata
// and tagging each change as stageable or not. Takes the parsed DiffFile[] (not rawDiff) so the one
// parse buildDiffSource did is reused rather than repeated (issue 06). Reads NO file contents for a
// committed new side — the file-level key is git's own blob OID (newOids). Only a working-tree new
// side is read, and only to hash it (the bytes aren't retained; the tab fetches on demand).
async function assembleDiff(
  parsed: DiffFile[],
  // Reads the working-tree new side to hash it. Called ONLY when there's no committed OID for the
  // file (working/file mode), so pr/staged desks invoke it zero times → zero content reads at build.
  fetchNew: (p?: string) => Promise<string>,
  stageable: boolean,
  // Per-file new-side blob OIDs harvested from `git diff --raw` (committed new sides: pr's HEAD,
  // staged's index). Absent for a working-tree new side, where we hash the working copy instead.
  newOids?: Map<string, string>,
  // The new side is the working tree (repo-unstaged / file mode) — its byte size is then free from
  // the bytes we read to hash. Committed sides (pr/staged) leave size unstamped (see ReviewFile.size).
  workingSide = false,
): Promise<{ files: ReviewFile[]; changes: ChangeState[] }> {
  const files: ReviewFile[] = [];
  const changes: ChangeState[] = [];
  for (const f of parsed) {
    const filePath = f.newPath ?? f.oldPath ?? "unknown";
    const committedOid = f.newPath ? newOids?.get(f.newPath) : undefined;
    let contentHash: string;
    let size: number | undefined;
    if (committedOid) {
      contentHash = committedOid; // git already hashed it — no read
    } else {
      // Working-tree new side (or a deletion, whose new side is /dev/null → fetchNew returns "").
      const newContents = await fetchNew(f.newPath);
      contentHash = blobOid(newContents);
      if (workingSide && f.newPath) size = Buffer.byteLength(newContents, "utf8");
    }
    const { added, removed } = countHunkLines(f.hunks);
    const changeKind = changeKindOf(f.oldPath, f.newPath);
    files.push({
      ...f, // oldPath/newPath carry the rename; the UI derives @pierre display names from them
      path: filePath,
      contentHash,
      changeKind,
      added,
      removed,
      // A zero-hunk entry with distinct paths is a pure rename: git -M at 100% similarity emits no
      // hunks, and parseUnifiedDiff only keeps such a zero-hunk section when it's a genuine rename.
      // A rename WITH edits carries hunks, so it isn't pure.
      renamePure: changeKind === "renamed" && f.hunks.length === 0,
      ...(size !== undefined ? { size } : {}),
      ...(isOversized(diffTextBytes(f.hunks), added + removed, size) ? { oversized: true } : {}),
    });
    f.hunks.forEach((h, hunkIndex) => {
      changeBlocks(h).forEach((block) => {
        const firstAdd = block.find((l) => l.kind === "add");
        const firstDelete = block.find((l) => l.kind === "delete");
        const side: "additions" | "deletions" = firstAdd ? "additions" : "deletions";
        const lineNumber = firstAdd?.newLine ?? firstDelete?.oldLine ?? h.newStart;
        const stableKey = changeStableKeyFromBlock(block);
        changes.push({
          id: `${filePath}:${stableKey}`,
          path: filePath,
          hunkIndex,
          side,
          lineNumber,
          stableKey,
          stageable,
          contentHash: hash(changeBlockContent(block)),
          title: `${block.filter((l) => l.kind === "delete").length} removed · ${block.filter((l) => l.kind === "add").length} added`,
          status: "pending",
        });
      });
    });
  }
  return { files, changes };
}

export type SkimResolution = { ok: true } | { ok: false; reason: string };

// A change block's stable key + the new-file-side line range it occupies, for matching a
// guide's skimBlocks spans. A block with additions spans its added lines' new-side numbers; a
// pure-deletion block has no new-side line of its own, so it falls back to the preceding new
// line (its insertion point) — best-effort, since skim targets additive churn (imports,
// lockfiles) and deletions are the rare edge (see the guide docs in spec.ts). `base` is where the
// block sits in the file the diff is taken against (the old side): the last old-side line before
// it. `grows`: how many lines the block adds to that file, net, once applied to it (staged).
function skimRangesForHunk(h: DiffHunk): BlockRange[] {
  const out: BlockRange[] = [];
  let block: DiffHunk["lines"] = [];
  let prevNew = h.newStart - 1; // last new-side line seen before the current block
  let prevOld = h.oldStart - 1; // last old-side line seen before the current block
  const flush = () => {
    if (!block.length) return;
    const newLines = block.map((l) => l.newLine).filter((n): n is number => typeof n === "number");
    const lo = newLines.length ? Math.min(...newLines) : prevNew;
    const hi = newLines.length ? Math.max(...newLines) : prevNew;
    const grows = newLines.length - (block.length - newLines.length);
    out.push({
      stableKey: changeStableKeyFromBlock(block),
      lo,
      hi,
      base: prevOld,
      grows,
      lines: block.length,
    });
    block = [];
  };
  for (const line of h.lines) {
    if (line.kind === "add" || line.kind === "delete") block.push(line);
    else {
      flush();
      if (typeof line.newLine === "number") prevNew = line.newLine;
      if (typeof line.oldLine === "number") prevOld = line.oldLine;
    }
  }
  flush();
  return out;
}

// `lines`: the block's added plus removed lines.
type BlockRange = {
  stableKey: string;
  lo: number;
  hi: number;
  base: number;
  grows: number;
  lines: number;
};

// Every change block's new-side range, by path — what a guide's line spans (skimBlocks, part
// lines) resolve against.
function blockRangesByPath(parsed: DiffFile[]): Map<string, BlockRange[]> {
  const rangesByPath = new Map<string, BlockRange[]>();
  for (const f of parsed) {
    const filePath = f.newPath ?? f.oldPath ?? "unknown";
    const ranges = rangesByPath.get(filePath) ?? [];
    for (const h of f.hunks) ranges.push(...skimRangesForHunk(h));
    rangesByPath.set(filePath, ranges);
  }
  return rangesByPath;
}

// The blocks a new-side span [a, b] touches: any overlap claims the whole block.
function blocksInSpan(ranges: BlockRange[] | undefined, a: number, b: number): BlockRange[] {
  return ranges?.filter((r) => a <= r.hi && b >= r.lo) ?? [];
}

// A block's new-side lines, for an error naming it.
const blockLines = (r: BlockRange) => (r.lo === r.hi ? `line ${r.lo}` : `lines ${r.lo}-${r.hi}`);

// Resolve a NEW guide's skimBlocks (new-file-side line spans: launch with --guide, reload --guide)
// to the change blocks they enclose and stamp `skim` onto those ChangeState records. Diff-aware,
// so it lives here rather than in the pure validateGuide. Display-only: it never touches
// decisions/status. REJECTS a span that matches no block — or a skimBlocks entry on a file absent
// from the diff — naming the offending path+span, so a bad guide is caught up front. A guide
// carried across a reload or restart never comes here: its spans drift as lines shift, so its
// skims follow content instead (carryGuideStamps). Idempotent — clears prior stamps first.
// File-level `skim` is a whole-file flag and needs no resolution, so it isn't handled here. A part
// entry's skimBlocks may only skim its own blocks (or unclaimed ones): run after resolveParts, a
// span reaching a block another part claims fails, so one part's skim never pushes another into
// Skimmed. `preparsed` lets the reload path hand in the DiffFile[] it already parsed (see
// parsedDiffOf), so the same rawDiff isn't parsed a second time (issue 06); omitted, it parses
// rawDiff itself.
export function resolveSkim(
  rawDiff: string,
  changes: ChangeState[],
  guide: Guide,
  preparsed?: DiffFile[],
): SkimResolution {
  for (const c of changes) delete c.skim;
  const rangesByPath = blockRangesByPath(preparsed ?? parseUnifiedDiff(rawDiff));
  const changeByKey = new Map(changes.map((c) => [`${c.path}:${c.stableKey}`, c]));
  const entries = guide.files ?? [];
  for (const [gi, file] of entries.entries()) {
    if (!file.skimBlocks?.length) continue;
    const ranges = rangesByPath.get(file.path);
    for (const span of file.skimBlocks) {
      const [a, b] = span.lines;
      const matched = blocksInSpan(ranges, a, b);
      if (matched.length === 0)
        return {
          ok: false,
          reason: `guide skimBlocks span [${a}, ${b}] on "${file.path}" matches no change in the diff`,
        };
      for (const r of matched) {
        const change = changeByKey.get(`${file.path}:${r.stableKey}`);
        if (!change) continue;
        const owner = change.part === undefined ? undefined : entries[change.part]?.part;
        if (file.part && owner && change.part !== gi)
          return {
            ok: false,
            reason: `guide part "${file.part.title}" on "${file.path}": skimBlocks span [${a}, ${b}] reaches the change at ${blockLines(r)}, which part "${owner.title}" claims`,
          };
        change.skim = { reason: span.reason };
      }
    }
  }
  return { ok: true };
}

// Resolve a NEW guide's parts (GuideFile.part line spans: launch with --guide, reload --guide) to
// the change blocks they touch and stamp each block's `part` with the owning entry's index in
// guide.files — the same span→block rule as skimBlocks. Rejects a span that matches no block and a
// block two parts claim, naming the path, the part titles and the span or block lines, so a bad
// split is caught before it reaches the reviewer. A new untracked file has no diff section — the
// whole file is one change — so it can't be split, and this says so rather than reporting each
// span as unmatched. A guide carried across a reload or restart never comes here: its spans drift
// as lines shift, so its parts follow content instead (carryGuideStamps). Idempotent: clears prior
// stamps first. `preparsed` as in resolveSkim.
export function resolveParts(
  review: GuideDiff,
  guide: Guide,
  preparsed?: DiffFile[],
): SkimResolution {
  const { changes } = review;
  for (const c of changes) delete c.part;
  const rangesByPath = blockRangesByPath(preparsed ?? parseUnifiedDiff(review.rawDiff));
  const changeByKey = new Map(changes.map((c) => [`${c.path}:${c.stableKey}`, c]));
  const added = new Set(review.files.filter((f) => f.changeKind === "added").map((f) => f.path));
  // Which entry claimed each block (by change key) — to name both sides of an overlap.
  const owner = new Map<string, number>();
  const entries = guide.files ?? [];
  for (const [gi, file] of entries.entries()) {
    if (!file.part) continue;
    const ranges = rangesByPath.get(file.path);
    if (!ranges && added.has(file.path))
      return {
        ok: false,
        reason: `guide part "${file.part.title}" on "${file.path}": "${file.path}" is a new untracked file — one whole-file change, it can't be split into parts`,
      };
    for (const span of file.part.lines) {
      const [a, b] = typeof span === "number" ? [span, span] : span;
      const matched = blocksInSpan(ranges, a, b);
      if (matched.length === 0) {
        const where = typeof span === "number" ? `line ${span}` : `span [${a}, ${b}]`;
        return {
          ok: false,
          reason: `guide part "${file.part.title}" on "${file.path}": ${where} matches no change in the diff`,
        };
      }
      for (const r of matched) {
        const key = `${file.path}:${r.stableKey}`;
        const prior = owner.get(key);
        if (prior !== undefined && prior !== gi)
          return {
            ok: false,
            // `owner` only ever records entries that carry a part.
            reason: `guide parts "${entries[prior]!.part!.title}" and "${file.part.title}" on "${file.path}" both claim the change at ${blockLines(r)}`,
          };
        owner.set(key, gi);
        const change = changeByKey.get(key);
        if (change) change.part = gi;
      }
    }
  }
  return { ok: true };
}

// What the guide's spans resolve against: the diff, its change blocks, and its files.
type GuideDiff = {
  rawDiff: string;
  changes: ChangeState[];
  files: ReadonlyArray<Pick<ReviewFile, "path" | "changeKind">>;
};

// Every diff-aware check of a NEW guide that stamps change blocks — parts, then skims (which must
// know each block's part), then topics — over one parse, strictly. The attach paths call this
// rather than each resolver. A carried-forward guide keeps the stamps the merge carried
// (carryGuideStamps, stampTopics).
export function resolveGuide(
  review: GuideDiff & Pick<ReviewState, "files" | "topics" | "coverage">,
  guide: Guide,
  preparsed?: DiffFile[],
): SkimResolution {
  const parsed = preparsed ?? parseUnifiedDiff(review.rawDiff);
  const parts = resolveParts(review, guide, parsed);
  if (!parts.ok) return parts;
  const skims = resolveSkim(review.rawDiff, review.changes, guide, parsed);
  if (!skims.ok) return skims;
  const topics = resolveTopics(review, guide);
  return topics.ok ? stampCoverage(review, guide, true) : topics;
}

// What a cover can claim: a change block, or the whole of a file the diff shows without hunks (an
// untracked add), which is one change with no block of its own and is keyed `path:file`. `lo`/`hi`
// are the new-side lines a span must touch to claim it; `lines` its added plus removed lines; `base`
// the last line of the diff's base before it (BlockRange), where a rewrite of it is found again.
type CoverUnit = { key: string; lo: number; hi: number; lines: number; hash: string; base: number };
// Every unit of a diff, by path, in the diff's file order and each file's line order.
export type CoverIndex = Map<string, CoverUnit[]>;

export function coverIndex(review: Pick<ReviewState, "files" | "changes">): CoverIndex {
  const hashAt = new Map(review.changes.map((c) => [`${c.path}:${c.stableKey}`, c.contentHash]));
  const index: CoverIndex = new Map();
  for (const f of review.files) {
    const units = f.hunks.flatMap(skimRangesForHunk).map((r) => {
      const key = `${f.path}:${r.stableKey}`;
      return {
        key,
        lo: r.lo,
        hi: r.hi,
        lines: r.lines,
        hash: hashAt.get(key) ?? "",
        base: r.base,
      };
    });
    // A hunk-less file with changed lines (an untracked add) is one unit. One with none (a pure
    // rename) is in the diff but has nothing to claim.
    const added = f.added ?? 0;
    const lines = added + (f.removed ?? 0);
    if (!units.length && lines > 0)
      units.push({
        key: `${f.path}:file`,
        lo: 1,
        hi: Math.max(added, 1),
        lines,
        hash: f.contentHash,
        base: 0,
      });
    index.set(f.path, units);
  }
  return index;
}

export type CoverResolution = { ok: true; keys: Set<string> } | { ok: false; reason: string };

// The units `covers` claim, with the rule skimBlocks and part.lines use: a span claims every unit it
// touches, a file all its units, a folder (a path ending in "/") every changed file under it. Refuses
// a file not in the diff, a folder with no changed file under it, and a span that touches no change,
// naming the cover; the caller names whose covers they are. Pure over the index, so any guide entry
// with covers resolves through it.
export function resolveCovers(covers: Cover[], index: CoverIndex): CoverResolution {
  const keys = new Set<string>();
  const claim = (units: CoverUnit[]) => units.forEach((u) => keys.add(u.key));
  for (const cover of covers) {
    const named = `cover ${JSON.stringify(cover.path)}`;
    if (cover.path.endsWith("/")) {
      const under = [...index].filter(([p]) => p.startsWith(cover.path));
      if (!under.length)
        return { ok: false, reason: `${named} names a folder with no changed file under it` };
      for (const [, units] of under) claim(units);
      continue;
    }
    const units = index.get(cover.path);
    if (!units) {
      const folder = [...index.keys()].some((p) => p.startsWith(`${cover.path}/`));
      return {
        ok: false,
        reason: folder
          ? `${named} names a folder — end it with "/"`
          : `${named} names a file that is not in the diff`,
      };
    }
    if (!cover.lines) {
      claim(units);
      continue;
    }
    for (const span of cover.lines) {
      const [a, b] = typeof span === "number" ? [span, span] : span;
      const touched = units.filter((u) => a <= u.hi && b >= u.lo);
      if (!touched.length) {
        const where = typeof span === "number" ? `line ${span}` : `span [${a}, ${b}]`;
        return { ok: false, reason: `${named} ${where} matches no change in the diff` };
      }
      claim(touched);
    }
  }
  return { ok: true, keys };
}

// Every topic of a guide, in the guide's order.
export const guideTopics = (guide: Guide | undefined) =>
  guide?.stages?.flatMap((s) => s.groups.flatMap((g) => g.topics)) ?? [];

// The review's round: one more than the number of Sends.
export const roundOf = (state: Pick<ReviewState, "round">) => state.round ?? 1;

const topicTextHash = ({ title, body }: GuideTopic) => hash(JSON.stringify([title, body]));

const matchesTopic = (
  stamp: TopicStamp | undefined,
  signOff: Pick<TopicSignOff, "hash" | "textHash"> | undefined,
) => !!stamp && signOff?.hash === stamp.coverHash && signOff.textHash === stamp.textHash;

// Whether a topic is settled for review delivery: the sign-off names its current code and text.
// Keep the tab's copy in topics-derive.ts in sync.
export const topicSettled = (
  state: Pick<ReviewState, "topics" | "settledTopics">,
  id: string,
): boolean => {
  return matchesTopic(state.topics?.[id], state.settledTopics?.[id]);
};

// Legacy hashes included the options source after the covered unit hashes. Recreate that check
// against the new code using the previous options, so an option edit alone counts as text.
function legacyTopicCoverMatches(
  stamp: TopicStamp,
  signOff: TopicSignOff,
  oldTopic: GuideTopic | undefined,
  currentUnits: () => Map<string, string>,
) {
  if (stamp.coverHash === signOff.hash) return true;
  const options = oldTopic && optionBlocks(oldTopic.body)[0];
  if (!options) return false;
  const units = currentUnits();
  const hashes = stamp.blocks.map((key) => units.get(key)).join("\n");
  return hash(hashes + "\n" + options.source) === signOff.hash;
}

// Carry valid sign-offs across restart, reload or guide replacement. When a sign-off is dropped,
// the reason stays with the pending topic. Always judge a replacement guide against the saved
// review, even if the carried guide was already stamped against the new diff.
export function carryTopicSignOffs(
  state: Pick<
    ReviewState,
    "topics" | "topicRevision" | "settledTopics" | "guide" | "files" | "changes"
  >,
  saved: Pick<ReviewState, "topics" | "topicRevision" | "settledTopics" | "guide">,
) {
  const topics = state.topics ?? {};
  const revision = (saved.topicRevision ?? 0) + 1;
  let revised = Object.keys(saved.topics ?? {}).some((id) => !Object.hasOwn(topics, id));
  const settled = new Map<string, TopicSignOff>();
  const signOffs = new Map(Object.entries(saved.settledTopics ?? {}));
  const oldTopics = new Map(guideTopics(saved.guide ?? state.guide).map((t) => [t.id, t]));
  let units: Map<string, string> | undefined;
  const currentUnits = () =>
    (units ??= new Map([...coverIndex(state).values()].flat().map((u) => [u.key, u.hash])));
  for (const [id, stamp] of Object.entries(topics)) {
    const signOff = signOffs.get(id);
    const prior = saved.topics?.[id];
    if (prior?.coverHash !== stamp.coverHash || prior?.textHash !== stamp.textHash) {
      stamp.revision = revision;
      revised = true;
    } else if (prior.revision !== undefined) stamp.revision = prior.revision;
    else delete stamp.revision;
    if (prior?.changed) stamp.changed = prior.changed;
    else delete stamp.changed;
    if (!signOff) continue;
    if (signOff.textHash === undefined && prior?.textHash !== undefined) continue;

    const oldTopic = oldTopics.get(id);
    const oldTextHash = signOff.textHash ?? (saved.guide && oldTopic && topicTextHash(oldTopic));
    const textChanged = oldTextHash !== undefined && oldTextHash !== stamp.textHash;
    const codeChanged =
      signOff.textHash === undefined
        ? !legacyTopicCoverMatches(stamp, signOff, oldTopic, currentUnits)
        : signOff.hash !== stamp.coverHash;
    if (!codeChanged && !textChanged) {
      settled.set(id, { ...signOff, hash: stamp.coverHash, textHash: stamp.textHash });
      delete stamp.changed;
    } else if (!prior || matchesTopic(prior, signOff)) {
      stamp.changed = textChanged ? (codeChanged ? "both" : "text") : "code";
    }
  }
  state.topicRevision = revised ? revision : saved.topicRevision;
  state.settledTopics = Object.fromEntries(settled);
}

// Resolve a NEW guide's topic covers (launch with --guide, reload --guide) and stamp the result:
// each change block's `topics`, and each topic's TopicStamp. Refuses the first cover that resolves
// to nothing, naming the topic and the cover. Two topics may claim the same block. A guide carried
// across a reload or restart never comes here (stampTopics). Idempotent — clears prior stamps first.
export function resolveTopics(
  review: Pick<ReviewState, "files" | "changes" | "topics">,
  guide: Guide,
): SkimResolution {
  for (const c of review.changes) delete c.topics;
  delete review.topics;
  const topics = guideTopics(guide);
  if (!topics.length) return { ok: true };
  const index = coverIndex(review);
  const claimed = new Map<string, Set<string>>();
  const spans = new Map<string, LineSpan[]>();
  for (const topic of topics) {
    const named = `guide topic ${JSON.stringify(topic.id)}`;
    const r = resolveCovers(topic.covers, index);
    if (!r.ok) return { ok: false, reason: `${named}: ${r.reason}` };
    // Each entry of a line block claims what a span cover of its range would (validateGuide has
    // already refused one that doesn't parse).
    const lines = lineBlocks(topic.body);
    const mine: LineSpan[] = [];
    for (const block of lines.ok ? lines.blocks : [])
      for (const entry of block.entries) {
        const at = `${named}: lines entry ${JSON.stringify(entryLabel(entry))}`;
        if (!index.has(entry.path))
          return { ok: false, reason: `${at} names a file that is not in the diff` };
        const e = resolveCovers([{ path: entry.path, lines: [[entry.start, entry.end]] }], index);
        if (!e.ok) return { ok: false, reason: `${at} touches no change in the diff` };
        for (const key of e.keys) r.keys.add(key);
        const { path, start, end } = entry;
        mine.push({ fence: block.line, path, blocks: [...e.keys], start, end });
      }
    claimed.set(topic.id, r.keys);
    spans.set(topic.id, mine);
  }
  writeTopicStamps(review, topics, index, claimed, spans);
  return { ok: true };
}

// Re-stamp the topics of a guide carried across a reload or restart, after carryGuideStamps carried
// each block's topics by content. A file or folder cover claims what is under its path now, new
// blocks included, and a span cover the whole of a hunk-less file it names; a span cover's other
// blocks are the carried ones, since its lines may have moved. A cover that resolves to nothing now
// claims nothing: an old guide is never refused. Each line block entry follows the blocks it touched
// in `before`, the review the stamps were made on (followLineSpans).
export function stampTopics(
  review: Pick<ReviewState, "files" | "changes" | "guide" | "topics">,
  before?: Pick<ReviewState, "files" | "changes" | "stagedChangeKeys" | "topics">,
) {
  delete review.topics;
  const topics = guideTopics(review.guide);
  if (!topics.length) {
    for (const c of review.changes) delete c.topics;
    return;
  }
  const index = coverIndex(review);
  const claimed = new Map<string, Set<string>>();
  for (const c of review.changes)
    for (const id of c.topics ?? [])
      claimed.set(id, (claimed.get(id) ?? new Set()).add(`${c.path}:${c.stableKey}`));
  for (const topic of topics) {
    const keys = claimed.get(topic.id) ?? new Set<string>();
    for (const cover of topic.covers) {
      const whole = index.get(cover.path)?.every((u) => u.key.endsWith(":file"));
      const r = resolveCovers(cover.lines && !whole ? [] : [{ path: cover.path }], index);
      if (r.ok) for (const key of r.keys) keys.add(key);
    }
    claimed.set(topic.id, keys);
  }
  const spans = before ? followLineSpans(review, before, index) : new Map<string, LineSpan[]>();
  for (const [id, mine] of spans)
    for (const span of mine) for (const key of span.blocks) claimed.get(id)?.add(key);
  writeTopicStamps(review, topics, index, claimed, spans);
}

// Where each topic's line block entries sit on a rebuilt diff, from where they sat in `before`. An
// entry follows the blocks it touched there (recordBlocks): one whose content holds carries the
// range with it, however lines shifted above it; one the agent rewrote is found again at the same
// place in the diff's base and drawn whole, since the old range says nothing of the new lines (and
// its topic comes back changed, its cover hash moved). An entry none of whose blocks is left keeps
// no range: the tab says its lines are gone.
function followLineSpans(
  review: Pick<ReviewState, "files" | "changes">,
  before: Pick<ReviewState, "files" | "changes" | "stagedChangeKeys" | "topics">,
  index: CoverIndex,
) {
  const renames = renamesIn(review.files);
  const moved = (key: string) => {
    for (const [from, to] of renames)
      if (key.startsWith(`${from}:`)) return `${to}:${key.slice(from.length + 1)}`;
    return key;
  };
  const was = new Map<string, CoverUnit>();
  for (const units of coverIndex(before).values()) for (const u of units) was.set(moved(u.key), u);
  const prior = Object.entries(before.topics ?? {}).map(([id, stamp]) => ({
    id,
    spans: (stamp.lineSpans ?? []).map((s) => ({ ...s, blocks: s.blocks.map(moved) })),
  }));
  const records = prior.flatMap((t) =>
    t.spans.flatMap((s) => s.blocks.map((key) => ({ key, hash: was.get(key)?.hash }))),
  );
  const homes = recordBlocks(review, records, priorBlocks(before, renames));
  const now = new Map([...index.values()].flat().map((u) => [u.key, u]));
  const held = new Set(homes.values());
  const out = new Map<string, LineSpan[]>();
  for (const { id, spans } of prior) {
    const mine: LineSpan[] = [];
    for (const span of spans) {
      const path = renames.get(span.path) ?? span.path;
      const units = index.get(path) ?? [];
      const shifts: number[] = [];
      const rewritten: CoverUnit[] = [];
      for (const key of span.blocks) {
        const old = was.get(key);
        if (!old) continue;
        // A hunk-less file's one unit keeps its key; any other unit is found by recordBlocks.
        const home = key.endsWith(":file") ? (now.has(key) ? key : undefined) : homes.get(key);
        const at = home === undefined ? undefined : now.get(home);
        if (at && at.hash === old.hash) shifts.push(at.lo - old.lo);
        else {
          const again =
            at ??
            units.find((u) => !held.has(u.key) && u.base === old.base && !u.key.endsWith(":file"));
          if (again) rewritten.push(again);
        }
      }
      const blocks = new Set<string>();
      let lo = Infinity;
      let hi = -Infinity;
      if (shifts.length && span.start !== undefined && span.end !== undefined) {
        lo = span.start + shifts[0]!;
        hi = span.end + shifts.at(-1)!;
      }
      for (const u of rewritten) {
        lo = Math.min(lo, u.lo);
        hi = Math.max(hi, u.hi);
      }
      for (const u of units) if (u.lo <= hi && u.hi >= lo) blocks.add(u.key);
      mine.push(
        blocks.size
          ? { fence: span.fence, path, blocks: [...blocks], start: lo, end: hi }
          : { fence: span.fence, path, blocks: [] },
      );
    }
    out.set(id, mine);
  }
  return out;
}

// Each block's `topics` and each topic's TopicStamp, from the unit keys each topic claimed.
function writeTopicStamps(
  review: Pick<ReviewState, "changes" | "topics">,
  topics: GuideTopic[],
  index: CoverIndex,
  claimed: Map<string, Set<string>>,
  spans: Map<string, LineSpan[]>,
) {
  const byKey = new Map(review.changes.map((c) => [`${c.path}:${c.stableKey}`, c]));
  for (const c of review.changes) delete c.topics;
  const units = [...index.values()].flat();
  const stamps: Record<string, TopicStamp> = {};
  for (const topic of topics) {
    const keys = claimed.get(topic.id) ?? new Set<string>();
    const mine = units.filter((u) => keys.has(u.key));
    for (const u of mine) {
      const change = byKey.get(u.key);
      if (change) change.topics = [...(change.topics ?? []), topic.id];
    }
    const options = optionBlocks(topic.body)[0];
    stamps[topic.id] = {
      blocks: mine.map((u) => u.key),
      blockLines: mine.map((u) => u.lines),
      lines: mine.reduce((n, u) => n + u.lines, 0),
      coverHash: hash(mine.map((u) => u.hash).join("\n")),
      textHash: topicTextHash(topic),
      bodyParts: bodyBlocks(topic.body),
      ...(options?.options && { options: options.options, optionsLine: options.line }),
    };
    const lineSpans = spans.get(topic.id);
    if (lineSpans?.length) stamps[topic.id]!.lineSpans = lineSpans;
  }
  review.topics = stamps;
}

// The Overview reads its coverage totals from the desk. Span skims follow the same content
// as topic spans on retained guides. File and folder skims claim their current units, with
// topics taking precedence wherever they overlap.
export function stampCoverage(
  review: Pick<ReviewState, "files" | "changes" | "topics" | "coverage">,
  guide: Guide | undefined,
  attaching = false,
): SkimResolution {
  delete review.coverage;
  if (attaching || !guide?.stages) for (const c of review.changes) delete c.coverageSkims;
  if (!guide?.stages) return { ok: true };
  const index = coverIndex(review);
  const byKey = new Map(review.changes.map((c) => [`${c.path}:${c.stableKey}`, c]));
  const topicKeys = new Set(Object.values(review.topics ?? {}).flatMap((t) => t.blocks));
  const skimKeys = new Set<string>();
  const rows: NonNullable<ReviewState["coverage"]>["skims"] = [];
  const add = (reason: string, rule: string | undefined, keys: Set<string>) => {
    let lines = 0;
    for (const units of index.values())
      for (const u of units) {
        if (!keys.has(u.key) || topicKeys.has(u.key) || skimKeys.has(u.key)) continue;
        skimKeys.add(u.key);
        lines += u.lines;
      }
    rows.push({ reason, ...(rule === undefined ? {} : { rule }), lines });
  };
  // Give each block skim its own source even when two reasons read alike. These indices stay
  // stable while the same guide is retained, and new attaches clear the old stamps.
  const skims = [
    ...(guide.skims ?? []),
    ...(guide.files ?? []).flatMap((f) =>
      (f.skimBlocks ?? []).map((span) => ({
        reason: span.reason ?? "Skimmed change block",
        covers: [{ path: f.path, lines: [span.lines] }],
      })),
    ),
  ];
  for (const [i, skim] of skims.entries()) {
    const keys = new Set<string>();
    for (const c of review.changes)
      if (!attaching && c.coverageSkims?.includes(i)) keys.add(`${c.path}:${c.stableKey}`);
    for (const cover of skim.covers) {
      const whole = index.get(cover.path)?.every((u) => u.key.endsWith(":file"));
      if (!attaching && cover.lines && !whole) continue;
      const r = resolveCovers([cover], index);
      if (!r.ok) {
        if (attaching) return { ok: false, reason: `guide skims[${i}]: ${r.reason}` };
      } else for (const key of r.keys) keys.add(key);
    }
    for (const key of keys) {
      const c = byKey.get(key);
      if (c && !c.coverageSkims?.includes(i)) c.coverageSkims = [...(c.coverageSkims ?? []), i];
    }
    add(skim.reason, "rule" in skim ? skim.rule : undefined, keys);
  }
  for (const f of guide.files ?? []) {
    if (f.skim)
      add(
        f.skimReason ?? "Whole-file skim",
        undefined,
        new Set((index.get(f.path) ?? []).map((u) => u.key)),
      );
  }
  const coverage = {
    topicLines: 0,
    skimmedLines: 0,
    totalLines: 0,
    uncoveredLines: 0,
    skims: rows,
  };
  const gaps: string[] = [];
  for (const [path, units] of index)
    for (const u of units) {
      coverage.totalLines += u.lines;
      if (topicKeys.has(u.key)) coverage.topicLines += u.lines;
      else if (skimKeys.has(u.key)) coverage.skimmedLines += u.lines;
      else {
        coverage.uncoveredLines += u.lines;
        gaps.push(`${path}:${Math.max(1, u.lo)}`);
      }
    }
  if (attaching && gaps.length)
    return {
      ok: false,
      reason: `guide leaves changes uncovered: ${gaps.slice(0, 20).join(", ")}${gaps.length > 20 ? `; and ${gaps.length - 20} more` : ""}`,
    };
  review.coverage = coverage;
  return { ok: true };
}

export type MovedResolution = { ok: true } | { ok: false; reason: string };

// Merge guide-declared moves (GuideFile.movedFrom) into a freshly-built review state: the
// moved-AND-edited case content-hash pairing (issue 02) can't catch, so the agent that made the
// move declares it. Restructures files/changes like issue 02's pairing but keyed by declaration —
// the merged entry is rename-CHANGED (contents differ), so the UI derives verdict-only,
// non-stageable blocks from the content re-diff (no server ChangeState, so /api/stage-change can't
// touch it). MUST run on `base` BEFORE mergeReviewState, so the merged entry's distinct old/new
// paths drive the rename migration (issue 01). `strict` (a NEW guide) REJECTS an unresolvable
// movedFrom naming the entry; a carried-forward guide re-resolves its moves against the rebuilt
// diff and DROPS one that no longer resolves, silently (the pair falls back to today's
// delete+add — a move that no longer holds deserves fresh eyes). Working repo mode only (git -M
// covers committed renames; file mode has no untracked side).
export function resolveMovedFrom(
  state: Pick<ReviewState, "mode" | "staged" | "files" | "changes">,
  guide: Guide,
  opts: { strict: boolean },
): MovedResolution {
  for (const gf of guide.files ?? []) {
    if (!gf.movedFrom) continue;
    const from = gf.movedFrom;
    const to = gf.path;
    if (state.mode !== "repo" || state.staged) {
      if (opts.strict)
        return {
          ok: false,
          reason: `guide.files["${to}"].movedFrom is only supported in working repo mode`,
        };
      continue;
    }
    // Issue 02's content-hash pairing already merged this exact (byte-identical) move — the agent
    // also declared it, redundantly. Nothing to restructure.
    if (state.files.some((f) => f.path === to && f.oldPath === from && f.newPath === to)) continue;
    const del = state.files.find((f) => f.path === from && !f.newPath); // full deletion (+++ /dev/null)
    const add = state.files.find((f) => f.path === to && f.changeKind === "added"); // untracked full-file add
    if (!del || !add) {
      if (opts.strict)
        return {
          ok: false,
          reason: `guide.files["${to}"].movedFrom "${from}" did not resolve — it must name a fully deleted file paired with the untracked addition "${to}" in the working diff`,
        };
      continue; // carried-forward guide whose move no longer holds → leave delete + add
    }
    // Merge into one rename-CHANGED entry at the new path (contents differ — moved AND edited). No
    // contents retained; the new-side OID is the untracked add's already-stamped contentHash, and the
    // tab fetches old (index :0 at `from`) / new (working at `to`) on open. Drop the deletion + its
    // (deletion-block) changes and the untracked entry; the merged entry carries no ChangeState
    // (blocks are UI-derived on open). renamePure:false so it isn't muted as a no-change move.
    state.files = state.files.filter((f) => f !== del && f !== add);
    state.changes = state.changes.filter((c) => c.path !== from);
    state.files.push({
      path: to,
      oldPath: from,
      newPath: to,
      hunks: [],
      contentHash: add.contentHash,
      changeKind: "renamed",
      renamePure: false,
      added: 0,
      removed: 0,
    });
  }
  return { ok: true };
}

export async function resolveDefaultBranch(root: string): Promise<string> {
  const sym = await git(["symbolic-ref", "--short", "refs/remotes/origin/HEAD"], root).catch(
    () => "",
  );
  if (sym) return sym; // e.g. "origin/main"
  for (const b of ["main", "master"]) {
    if (
      await git(["rev-parse", "--verify", b], root).then(
        () => true,
        () => false,
      )
    )
      return b;
  }
  return "HEAD";
}

// A path.relative() result that leaves the repo: the parent itself, a parent component, or an
// absolute result (a different drive on Windows). A name that merely starts with two dots, like
// `..foo`, is an ordinary child.
function isOutsideRoot(rel: string): boolean {
  return rel === ".." || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel);
}

// Git compares the working tree through its index, so an untracked file restored at a path
// that exists in the base otherwise looks like a deletion plus a full addition. Put those
// paths back in a temporary index with their base blob IDs. This lets the normal git diff
// compare their actual edits, name renames consistently, and leave the real index untouched.
async function diffAgainstBase(
  args: string[],
  root: string,
  base: string,
  untracked: string[],
): Promise<{ rawDiff: string; untracked: string[] }> {
  const paths = new Set(untracked);
  const tree = await git(["ls-tree", "-r", "-z", base], root);
  const restored = new Map<string, string>();
  for (const entry of tree.split("\0")) {
    const tab = entry.indexOf("\t");
    if (tab === -1) continue;
    const file = entry.slice(tab + 1);
    if (!paths.has(file)) continue;
    const [mode, type, oid] = entry.slice(0, tab).split(" ");
    if (type === "blob") restored.set(file, `${mode},${oid},${file}`);
  }
  if (!restored.size) return { rawDiff: await git(args, root), untracked };

  const original = await git(["rev-parse", "--path-format=absolute", "--git-path", "index"], root);
  const temp = await fs.mkdtemp(path.join(tmpdir(), "galley-guide-index-"));
  const indexFile = path.join(temp, "index");
  const env = { ...process.env, GIT_INDEX_FILE: indexFile };
  try {
    try {
      await fs.copyFile(original, indexFile);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    // A copied split index can read its shared base, but updates must stay in the temp dir.
    for (const info of restored.values()) {
      await git(
        ["-c", "core.splitIndex=false", "update-index", "--add", "--replace", "--cacheinfo", info],
        root,
        env,
      );
    }
    return {
      rawDiff: await git(args, root, env),
      untracked: untracked.filter((file) => !restored.has(file)),
    };
  } finally {
    await fs.rm(temp, { recursive: true, force: true });
  }
}

// Keep configured diff drivers so the check sees the same lines as the desk, but keep
// their conversion cache out of Git notes. --get-regexp returns no matches with exit 1.
async function readOnlyDiffConfig(root: string): Promise<string[]> {
  const keys = await git(
    ["config", "--name-only", "--null", "--get-regexp", "^diff\\..*\\.cachetextconv$"],
    root,
  ).catch((error: NodeJS.ErrnoException) => {
    if (Number(error.code) !== 1) throw error;
    return "";
  });
  return [
    "-c",
    "diff.autoRefreshIndex=false",
    ...keys
      .split("\0")
      .filter(Boolean)
      .flatMap((key) => ["-c", `${key}=false`]),
  ];
}

// The deep module: produce review files + changes for a given mode.
// repo  → working/staged diff (opts.path is a root-relative limit). opts.base, a commit, diffs the
//         working tree against it instead of the index (`galley guide check --base`; no desk does).
// file  → one file (opts.path is absolute); tracked+changed = diff (stageable),
//         untracked/new = full file as additions, tracked-unchanged = full file.
// pr    → opts.base..HEAD (committed), verdict-only.
export async function buildDiffSource(opts: {
  mode: ReviewMode;
  root: string;
  path?: string;
  staged?: boolean;
  base?: string;
  readOnly?: boolean;
}): Promise<DiffSource | null> {
  const { mode, root } = opts;
  // `-U3` pins git's context to the default whatever the user's `diff.context` says: the tab
  // renders these hunks (changes-derive.ts parseRawDiff), and @pierre places a zero-count side one
  // line off, so `diff.context=0`'s mid-file `@@ -2,0 +3,2 @@` hunks would break every replay.
  const DIFF = ["diff", "--no-ext-diff", "-M", "-U3"];
  if (mode === "pr") {
    const base = opts.base ?? "HEAD";
    const rawDiff = await git([...DIFF, `${base}..HEAD`], root);
    if (!rawDiff.trim()) return null;
    // The new side is HEAD (committed) — one `git diff --raw` harvests every new-side OID, so the
    // file-level key needs no per-file re-hash and assembleDiff reads no blob contents at all.
    const parsedDiff = parseUnifiedDiff(rawDiff);
    const { files, changes } = await assembleDiff(
      parsedDiff,
      (p) => fileAt(root, p, "HEAD"),
      false,
      await rawBlobOids(root, { base }),
    );
    return { files, changes, rawDiff, parsedDiff };
  }
  if (mode === "file") {
    const abs = opts.path!;
    const rel = path.relative(root, abs);
    const outside = isOutsideRoot(rel);
    const key = outside ? abs : rel;
    const tracked =
      !outside &&
      (await git(["ls-files", "--error-unmatch", "--", rel], root).then(
        () => true,
        () => false,
      ));
    const working = await fs.readFile(abs, "utf8").catch(() => "");
    if (tracked) {
      const rawDiff = await git([...DIFF, "--", rel], root);
      if (rawDiff.trim()) {
        // New side is the working tree — hashed locally (no committed OID). The UI renders these
        // hunks over old/new (fetched on open against the INDEX baseline via readFileContents).
        const parsedDiff = parseUnifiedDiff(rawDiff);
        const { files, changes } = await assembleDiff(
          parsedDiff,
          (p) => fileAt(root, p),
          true,
          undefined,
          true,
        );
        return { files, changes, rawDiff, parsedDiff };
      }
      return {
        files: [fileEntry(key, working, working)],
        changes: [],
        rawDiff: "",
        parsedDiff: [],
      }; // tracked, unchanged → full file
    }
    return { files: [fileEntry(key, "", working)], changes: [], rawDiff: "", parsedDiff: [] }; // untracked/new → full file as additions
  }
  // repo
  // -M asks git itself to detect renames, so committed/staged renames render deterministically
  // regardless of the user's `diff.renames` config (see buildDiffSource's contract).
  // A porcelain diff can refresh the index's stat cache. An offline guide check promises
  // to leave the index untouched even when a file's timestamps have changed.
  const args = opts.readOnly ? [...(await readOnlyDiffConfig(root)), ...DIFF] : [...DIFF];
  if (opts.staged) args.push("--cached");
  else if (opts.base) args.push(opts.base);
  if (opts.path) args.push("--", opts.path);
  const lsArgs = ["ls-files", "--others", "--exclude-standard", "-z"];
  if (opts.path) lsArgs.push("--", opts.path);
  const workingOnly = opts.staged ? [] : (await git(lsArgs, root)).split("\0").filter(Boolean);
  const { rawDiff, untracked } =
    opts.base && workingOnly.length
      ? await diffAgainstBase(args, root, opts.base, workingOnly)
      : { rawDiff: await git(args, root), untracked: workingOnly };
  // Each side must match what the diff was taken against, because the UI renders these hunks
  // over the old/new contents (re-diffing the two sides itself where they don't match — see
  // changes-derive.ts parseRawDiff). Unstaged diffs working tree vs INDEX, so old reads :0 — a
  // HEAD baseline would resurrect already-staged changes as pending diff on every reload.
  // Staged (--cached) diffs index vs HEAD.
  // Staged: the new side is the index (committed object) — harvest its OIDs from `git diff
  // --raw` in one process. Unstaged: the new side is the dirty working tree (`git diff --raw`
  // reports it as all-zeros), so no harvest — assembleDiff hashes the working copy instead.
  // Parse once here and reuse it for both assembleDiff and the DiffSource result (issue 06).
  const parsedDiff = rawDiff.trim() ? parseUnifiedDiff(rawDiff) : [];
  const { files, changes } = parsedDiff.length
    ? await assembleDiff(
        parsedDiff,
        // Staged: new side is the index (committed), covered by newOids → fetchNew is never called.
        // Unstaged: new side is the dirty working tree → read to hash (the one build-time read).
        (p) => (opts.staged ? fileAt(root, p, ":0") : fileAt(root, p)),
        true,
        opts.staged ? await rawBlobOids(root, { staged: true, path: opts.path }) : undefined,
        !opts.staged,
      )
    : { files: [], changes: [] };
  // `git diff` never reports untracked files (a brand-new file has no index/HEAD side to
  // diff against), so the working review would silently drop any file the agent created but
  // never `git add`ed. Surface them as full-file additions — same representation as file
  // mode. They carry no stageable hunks; whole-file Approve stages them via `git add`
  // (/api/stage), which doesn't rely on rawDiff. Staged mode is unaffected: untracked files
  // are by definition not in the index.
  if (!opts.staged) {
    const untrackedEntries: Array<{ rel: string; working: string }> = [];
    for (const rel of untracked)
      untrackedEntries.push({
        rel,
        working: await fs.readFile(path.join(root, rel), "utf8").catch(() => ""),
      });
    // Pair identical-content moves git can't see: a plain `mv` shows as a full deletion of the
    // tracked file (`+++ /dev/null`, so newPath is undefined) PLUS a full untracked addition. When a
    // deleted file's index (:0) content is byte-identical to exactly one untracked file — and that
    // untracked file matches exactly one deletion — it's an unambiguous rename. Merge the halves into
    // one rename-pure entry (issue 01's muted row / skim-group fold / progress exclusion, no new UI)
    // rather than making the reviewer re-read the whole file as a delete + re-add. Any ambiguity (2+
    // identical candidates on either side) pairs nothing and leaves today's delete+add rendering.
    // Exact bytes only — a moved-AND-edited file is deliberately NOT paired (that's guide movedFrom,
    // issue 03). This runs before the base becomes mergeReviewState's input, so a merged entry's
    // distinct old/new paths get issue 01's decision/comment migration for free.
    // Keyed by blob OID — byte-identical contents share an OID, so the map pairs a deletion with
    // an untracked file exactly when git would call it a rename (OID equality iff content equal).
    // The deletion's old side lives in the index (:0), or in opts.base; read it just to hash for
    // pairing (a read, not retained — the merged entry stores no contents; the tab fetches them on
    // open). Skip the reads entirely when there's nothing untracked to pair against.
    const deletions = files.filter((f) => !f.newPath); // full deletions (+++ /dev/null)
    const delByHash = new Map<string, ReviewFile[]>();
    if (untrackedEntries.length)
      for (const d of deletions) {
        const h = blobOid(await fileAt(root, d.oldPath ?? d.path, opts.base ?? ":0"));
        const arr = delByHash.get(h);
        if (arr) arr.push(d);
        else delByHash.set(h, [d]);
      }
    const untByHash = new Map<string, Array<{ rel: string; working: string }>>();
    for (const u of untrackedEntries) {
      const h = blobOid(u.working);
      const arr = untByHash.get(h);
      if (arr) arr.push(u);
      else untByHash.set(h, [u]);
    }
    const pairedDel = new Set<string>();
    const pairedUnt = new Set<string>();
    for (const [h, dels] of delByHash) {
      const unts = untByHash.get(h);
      if (dels.length !== 1 || !unts || unts.length !== 1) continue; // unique 1:1 match only
      const del = dels[0]!;
      const unt = unts[0]!;
      pairedDel.add(del.path);
      pairedUnt.add(unt.rel);
      // Merged entry: NEW (untracked) path with the OLD path recorded. Byte-identical content →
      // a pure rename (the muted moved row / skim-group fold). No contents retained; the new side's
      // OID is hashed from the working copy we already read.
      files.push({
        path: unt.rel,
        oldPath: del.path,
        newPath: unt.rel,
        hunks: [],
        contentHash: blobOid(unt.working),
        changeKind: "renamed",
        renamePure: true,
        added: 0,
        removed: 0,
        size: Buffer.byteLength(unt.working, "utf8"),
      });
    }
    // Drop the paired deletions + their change blocks; keep unpaired untracked as full additions.
    if (pairedDel.size) {
      for (let i = files.length - 1; i >= 0; i--)
        if (!files[i]!.newPath && pairedDel.has(files[i]!.path)) files.splice(i, 1);
      for (let i = changes.length - 1; i >= 0; i--)
        if (pairedDel.has(changes[i]!.path)) changes.splice(i, 1);
    }
    for (const u of untrackedEntries)
      if (!pairedUnt.has(u.rel)) files.push(fileEntry(u.rel, "", u.working));
  }
  if (files.length === 0) return null;
  return { files, changes, rawDiff, parsedDiff };
}

// The hash the open tab watches (its light poll refetches /api/state only when this moves) and a
// guide is stamped against (a mismatch reads as stale), so it must move whenever the review does.
// `git diff` never names an untracked file, so the raw diff alone misses a change made only in an
// untracked add, the new path of a `mv` paired into a pure rename, or file mode's hunk-less whole
// file. Each review file the raw diff doesn't name is folded in by path + contentHash. "Names" is
// the path assembleDiff gives the file it builds from a parsed entry (newPath ?? oldPath) — a
// zero-hunk pure rename is named too, so hunk count is no test. With nothing to fold in it is
// exactly hash(rawDiff), the value reviews saved by older versions carry, so their guides don't
// turn stale on upgrade. Sorted, so the same tree always hashes the same; the raw diff goes in as
// its own fixed-length hash, and "\0" never occurs in a path or a hex hash, so the encoding is
// unambiguous.
export function baseDiffHashOf(
  source: Pick<DiffSource, "rawDiff" | "parsedDiff" | "files">,
): string {
  const named = new Set(source.parsedDiff.map((f) => f.newPath ?? f.oldPath));
  const unnamed = source.files
    .filter((f) => !named.has(f.path))
    .map((f) => `${f.path}\0${f.contentHash}`)
    .sort();
  if (!unnamed.length) return hash(source.rawDiff);
  return hash([hash(source.rawDiff), ...unnamed].join("\0"));
}

// A small LRU of resolved file contents, so the tab re-opening a file (or re-fetching after a
// render) doesn't re-spawn `git show`. Keyed by root + path + contentHash + oldOid: contentHash is
// the new-side blob OID and oldOid the old side's, so a reload that rewrites the file, or one after
// a stage moved its old side (the index, in a working-tree review), changes the key and the stale
// entry falls out naturally (no explicit invalidation). Process-global — one desk per process.
const CONTENTS_CACHE_CAP = 30;
const contentsCache = new Map<string, FileContents>();

// On-demand old/new contents for one reviewed file — the state carries none (issue 04). Reads git /
// the working tree, replaying the exact per-mode ref semantics buildDiffSource built the diff
// against, so a fetch returns the bytes the diff was taken over. `changeKind` tells which sides
// exist: an added file has no old side, a deletion no new side — so we return "" for a legitimately
// absent side WITHOUT a read, and read the sides that must exist STRICTLY (committed blobs), so a
// git object dropped by a mid-session rebase throws (→ /api/file-contents 404s with a reload hint)
// instead of silently serving empty. The volatile working tree stays non-strict (missing → "").
async function resolveFileContents(state: ReviewState, file: ReviewFile): Promise<FileContents> {
  const root = state.root;
  const hasOld = file.changeKind !== "added"; // an added file has no old side
  const hasNew = file.changeKind !== "deleted"; // a deleted file has no new side
  if (state.mode === "pr") {
    const base = state.base ?? "HEAD";
    return {
      oldContents: hasOld ? await fileAt(root, file.oldPath, base, true) : "",
      newContents: hasNew ? await fileAt(root, file.newPath, "HEAD", true) : "",
    };
  }
  if (state.mode === "file") {
    const abs = path.isAbsolute(file.path) ? file.path : path.join(root, file.path);
    const working = await fs.readFile(abs, "utf8").catch(() => "");
    const tracked = await git(["ls-files", "--error-unmatch", "--", file.path], root).then(
      () => true,
      () => false,
    );
    // tracked + changed reads old from the INDEX (:0) and new from the working tree (buildDiffSource's
    // file-mode fetchers); tracked-unchanged is full-file working/working; untracked/new is ""/working.
    if (tracked && file.hunks.length)
      return { oldContents: await fileAt(root, file.oldPath, ":0"), newContents: working };
    return { oldContents: tracked ? working : "", newContents: working };
  }
  // repo: staged diffs index vs HEAD (old HEAD, new :0 — both committed objects, read strictly);
  // working diffs working tree vs index (old :0 committed → strict; new working → non-strict). An
  // untracked add is changeKind "added" → hasOld false → old "" without a (failing) `:0:path` read.
  if (state.staged)
    return {
      oldContents: hasOld ? await fileAt(root, file.oldPath, "HEAD", true) : "",
      newContents: hasNew ? await fileAt(root, file.newPath, ":0", true) : "",
    };
  return {
    oldContents: hasOld ? await fileAt(root, file.oldPath, ":0", true) : "",
    newContents: await fileAt(root, file.newPath),
  };
}

export async function readFileContents(
  state: ReviewState,
  file: ReviewFile,
): Promise<FileContents> {
  const key = `${state.root}\0${file.path}\0${file.contentHash}\0${file.oldOid ?? ""}`;
  const hit = contentsCache.get(key);
  if (hit) {
    contentsCache.delete(key); // re-insert below → most-recently-used
    contentsCache.set(key, hit);
    return hit;
  }
  const resolved = await resolveFileContents(state, file);
  contentsCache.set(key, resolved);
  while (contentsCache.size > CONTENTS_CACHE_CAP) {
    const oldest = contentsCache.keys().next().value;
    if (oldest === undefined) break;
    contentsCache.delete(oldest);
  }
  return resolved;
}

export async function buildReviewState(
  cwd: string,
  opts: {
    mode?: ReviewMode;
    path?: string;
    staged?: boolean;
    session: string;
    target?: string;
    base?: string;
    // A clean tree (repo) / branch at its base (pr) builds an empty state instead of null — the
    // UI-only desk, where the app is the whole review. File mode's null (unreadable file) stays.
    allowEmpty?: boolean;
  },
): Promise<ReviewState | null> {
  const mode = opts.mode ?? "repo";
  const emptySource: DiffSource = { files: [], changes: [], rawDiff: "", parsedDiff: [] };
  const orEmpty = (source: DiffSource | null) => source ?? (opts.allowEmpty ? emptySource : null);
  const make = async (
    root: string,
    source: DiffSource,
    extra: { staged: boolean; target?: string; base?: string },
    head: string | null,
  ): Promise<ReviewState> => {
    const [project, branch] = await Promise.all([getProjectName(root), getCheckedOutBranch(root)]);
    const state: ReviewState = {
      id: crypto.randomUUID(),
      session: sanitizeSession(opts.session),
      root,
      project,
      branch,
      repoHash: hash(root),
      mode,
      target: extra.target,
      base: extra.base,
      staged: extra.staged,
      head,
      baseDiffHash: baseDiffHashOf(source),
      createdAt: nowIso(),
      updatedAt: nowIso(),
      rawDiff: source.rawDiff,
      files: source.files,
      comments: [],
      changes: source.changes,
      reviewedFiles: [],
      reviewedFileHashes: {},
      stagedFiles: [],
      decisions: [],
      annotations: [],
    };
    // Seed the parse memo with the DiffFile[] buildDiffSource already produced, so the reload path's
    // resolveSkim reuses it (parsedDiffOf(base)) rather than re-parsing rawDiff (issue 06).
    parsedDiffCache.set(state, source.parsedDiff);
    return state;
  };

  if (mode === "file") {
    const resolved = path.isAbsolute(opts.path ?? "")
      ? opts.path!
      : path.resolve(cwd, opts.path ?? "");
    // Resolve symlinks (e.g. macOS /var → /private/var) so the path agrees with
    // getGitRoot's realpath and relative() doesn't wrongly escape the repo.
    const abs = await fs.realpath(resolved).catch(() => resolved);
    const root = await getGitRoot(path.dirname(abs)).catch(() => path.dirname(abs));
    const source = await buildDiffSource({ mode, root, path: abs });
    if (!source) return null;
    const r = path.relative(root, abs);
    return make(
      root,
      source,
      { staged: false, target: isOutsideRoot(r) ? abs : r },
      await getHead(root),
    );
  }
  if (mode === "pr") {
    const root = await getGitRoot(cwd);
    const defaultBranch = opts.base ?? (await resolveDefaultBranch(root));
    const base = await git(["merge-base", defaultBranch, "HEAD"], root).catch(() => defaultBranch);
    const source = orEmpty(await buildDiffSource({ mode, root, base }));
    if (!source) return null;
    return make(root, source, { staged: false, target: opts.target, base }, await getHead(root));
  }
  const requested = opts.path
    ? path.isAbsolute(opts.path)
      ? opts.path
      : path.resolve(cwd, opts.path)
    : cwd;
  const stat = opts.path ? await fs.stat(requested).catch(() => undefined) : undefined;
  const discovery = opts.path ? (stat?.isDirectory() ? requested : path.dirname(requested)) : cwd;
  const root = await getGitRoot(discovery);
  const rel = opts.path ? path.relative(root, requested) : undefined;
  const source = orEmpty(await buildDiffSource({ mode, root, path: rel, staged: opts.staged }));
  if (!source) return null;
  return make(root, source, { staged: !!opts.staged }, await getHead(root));
}

export async function reviewDir(root: string, session: string) {
  const home = process.env.HOME || process.env.USERPROFILE || root;
  const dir = path.join(home, ".galley", hash(root), sanitizeSession(session));
  await fs.mkdir(dir, { recursive: true });
  return dir;
}

// Global display preferences (~/.galley/settings.json) — deliberately NOT per-repo or
// per-session: these are the reviewer's, and the desk's random port makes browser
// localStorage useless for them (origin changes every launch).
export function globalSettingsPath() {
  const home = process.env.HOME || process.env.USERPROFILE || process.cwd();
  return path.join(home, ".galley", "settings.json");
}

export async function readGlobalSettings(): Promise<Record<string, unknown>> {
  try {
    const parsed = JSON.parse(await fs.readFile(globalSettingsPath(), "utf8"));
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    return {}; // missing or corrupt → client falls back to defaults
  }
}

export async function writeGlobalSettings(data: unknown) {
  const file = globalSettingsPath();
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, JSON.stringify(data, null, 2) + "\n", "utf8");
}

export function deskLockPath(dir: string) {
  return path.join(dir, "desk.lock");
}

export type DeskLock = { pid: number; url: string; session: string; startedAt: string };

export async function readDeskLock(root: string, session: string): Promise<DeskLock | null> {
  try {
    const raw = await fs.readFile(deskLockPath(await reviewDir(root, session)), "utf8");
    const lock = JSON.parse(raw) as DeskLock;
    return lock.url ? lock : null;
  } catch {
    return null;
  }
}

// Live desks for this repo (across all sessions), used to auto-target
// await/comment/reload when --session isn't given. A lock whose pid is dead is
// debris from a crash/SIGKILL (only a clean exit unlinks it) — sweep it here so
// stale locks don't accumulate under ~/.galley across sessions.
export async function findLiveDesks(root: string): Promise<DeskLock[]> {
  const home = process.env.HOME || process.env.USERPROFILE || root;
  const base = path.join(home, ".galley", hash(root));
  const sessions = await fs.readdir(base).catch(() => []);
  const out: DeskLock[] = [];
  for (const s of sessions) {
    const lock = await readDeskLock(root, s);
    if (!lock) continue;
    const alive = (() => {
      try {
        process.kill(lock.pid, 0);
        return true;
      } catch {
        return false;
      }
    })();
    if (alive) out.push(lock);
    else await fs.unlink(deskLockPath(await reviewDir(root, s))).catch(() => undefined);
  }
  return out;
}

function reviewFileName(state: ReviewState) {
  return `${state.createdAt.replace(/[:.]/g, "-")}-${state.id}.json`;
}

// The reviewer-owned fields a full copy (mergeReviewerCopy) replaces. Only these fields are
// mutated from the browser; everything else (rawDiff, files, changes, guide, desk metadata) stays
// server-authoritative. Each key is picked from whatever body arrives and replaced wholesale — a
// key absent from the body is left untouched. Picking (rather than Object.assign) is what lets a
// stale open tab keep working: it may POST the whole old ReviewState, and we simply ignore
// everything but these.
const REVIEWER_SAVE_KEYS = [
  "decisions",
  "comments",
  "reviewedFiles",
  "reviewedFileHashes",
  "signedOffBlocks",
  "decisionFiles",
] as const satisfies ReadonlyArray<keyof ReviewerSave>;
// A save's comments, from a tab still on a diff from before the latest reload or restart, onto the
// desk's. That reload re-anchored the desk's threads, which the tab never saw: a comment the desk
// has keeps the desk's anchor and takes the rest, what the reviewer can change on it, from the tab.
// Its status too, except that a stale mark the reload gave it (its file left the diff) outlasts the
// "open" the tab still shows; a resolution the reviewer made is theirs. One new in the tab was
// placed on the tab's diff, and is re-anchored onto the live one as a reload re-anchors the desk's
// own. On a file the reload removed from the diff it stays as the tab sent it: open, so a question
// or a change request made there still reaches the agent, as a question queued before the reload
// is still delivered (server.ts, stillAsked). One the tab deleted is gone.
async function mergeStaleComments(desk: ReviewComment[], sent: ReviewComment[], live: ReviewState) {
  const own = new Map(desk.map((c) => [c.id, c]));
  const renames = renamesIn(live.files);
  const inDiff = new Set(live.files.map((f) => f.path));
  const fresh = await carryComments(
    sent.filter((c) => !own.has(c.id) && inDiff.has(renames.get(c.path) ?? c.path)),
    live,
  );
  const placed = new Map(fresh.map((c) => [c.id, c]));
  return sent.flatMap((c) => {
    const d = own.get(c.id);
    if (!d) return placed.get(c.id) ?? c;
    const { path, side, lineNumber, endLine, anchorText, unanchored } = d;
    const status = d.status === "stale" && c.status === "open" ? d.status : c.status;
    return [{ ...c, path, side, lineNumber, endLine, anchorText, unanchored, status }];
  });
}

// Merge a reviewer save (/api/save, /api/send) onto the live state, raise the save number, and say
// what the answer carries (types.ts, SaveAnswer). A body with `changes` carries what one tab
// changed since the copy the desk confirmed with number `base` (applyReviewerChanges), and two tabs'
// saves both land; any other body is a full copy from a tab opened before that (mergeReviewerCopy).
// `desk`: the live desk's own stamp (types.ts, SaveStamp), to tell a save the tab made before the
// latest `galley reload` or restart. Without one, every save counts as current. `priorDiff`: the
// diff the desk held before that reload or restart, the one a tab that hasn't caught up is on.
// `unplaced`: the save's verdicts or sign-offs could not be placed. `merged`: the desk's
// reviewer-owned fields for a tab on the current diff whose save needs reconciliation.
export async function mergeReviewerSave(
  state: ReviewState,
  body: unknown,
  desk?: SaveStamp,
  priorDiff?: PriorDiff,
): Promise<{ unplaced: boolean; saveNumber: number; merged?: ReviewerSave }> {
  const latest = state.saveNumber ?? 0;
  if (!body || typeof body !== "object") return { unplaced: false, saveNumber: latest };
  const incoming = body as Record<string, unknown>;
  const changes = carriesChanges(incoming);
  const topicDelta = isObject(incoming.changes) && isObject(incoming.changes.settledTopics);
  const unplaced = changes
    ? await applyReviewerChanges(state, incoming, desk, priorDiff)
    : await mergeReviewerCopy(state, incoming, desk, priorDiff);
  state.saveNumber = latest + 1;
  const seen = incoming.seen as Partial<SaveStamp> | null | undefined;
  const needsMerge =
    (unplaced || topicDelta || (changes && incoming.base !== latest)) &&
    seen?.baseDiffHash === state.baseDiffHash;
  return {
    unplaced,
    saveNumber: state.saveNumber,
    ...(needsMerge && { merged: structuredClone(reviewerFields(state)) }),
  };
}

// A comment posted to the desk directly (/api/comment). The reviewer's raises the save number as a
// save does, so idle tabs read it with the review (ReviewRead); the agent's rides the poll, which
// adds the agent's comments only.
export function addPostedComment(state: ReviewState, comment: ReviewComment) {
  state.comments.push(comment);
  if (comment.role === "user") state.saveNumber = (state.saveNumber ?? 0) + 1;
}

// A save body that carries changes (types.ts, ReviewerDelta), not a full copy. A tab from before
// 0.6.2 posts its whole ReviewState, whose `changes` is the diff's block list, so only an object
// counts.
export const carriesChanges = (body: object) => {
  const changes = (body as { changes?: unknown }).changes;
  return !!changes && typeof changes === "object" && !Array.isArray(changes);
};

type PriorDiff = Pick<ReviewState, "baseDiffHash" | "changes" | "files" | "stagedChangeKeys">;

// The reviewer-owned fields as the desk holds them, every one present: what a merged answer carries.
export const reviewerFields = (state: ReviewState): ReviewerSave => ({
  decisions: state.decisions ?? [],
  comments: state.comments,
  reviewedFiles: state.reviewedFiles,
  reviewedFileHashes: state.reviewedFileHashes ?? {},
  signedOffBlocks: state.signedOffBlocks ?? {},
  settledTopics: state.settledTopics ?? {},
  decisionFiles: state.decisionFiles ?? [],
  annotations: state.annotations ?? [],
  lastAnnotationNumber: state.lastAnnotationNumber ?? 0,
  topicThreads: state.topicThreads ?? [],
});

// The lightweight review and save answers carry desk-owned topic warnings separately.
export function topicWarnings(state: Pick<ReviewState, "topics">): TopicWarnings | undefined {
  return (
    state.topics &&
    Object.fromEntries(
      Object.entries(state.topics).flatMap(([id, stamp]) =>
        stamp.changed ? [[id, stamp.changed]] : [],
      ),
    )
  );
}

// Whether a save was made before the desk's latest reload or restart, which reset every
// annotation's placement: its placements are older than the desk's.
const madeBeforeReload = (seen: Partial<SaveStamp> | null | undefined, desk?: SaveStamp) =>
  !!desk && (seen?.token !== desk.token || seen?.reloadGeneration !== desk.reloadGeneration);

// What the desk owns on an annotation a save sends whole (`a`), kept from its own copy (`prev`).
function keepDeskOwned(a: UiAnnotationRecord, prev: UiAnnotationRecord, beforeReload: boolean) {
  // Whether an annotation's screenshots are stored is the server's to say (the upload that
  // completes the pair sets it), so it carries over by id, whatever the tab sent.
  if (prev.screenshots) a.screenshots = true;
  else delete a.screenshots;
  // Intent belongs to creation; only a requested capture can record a later failure.
  // A stale tab cannot erase that failure or invent capture history for a legacy annotation.
  if (prev.screenshotCapture !== "requested" || a.screenshotCapture !== "failed") {
    if (prev.screenshotCapture) a.screenshotCapture = prev.screenshotCapture;
    else delete a.screenshotCapture;
  }
  // A save from before the latest reload carries placements that reload reset.
  if (beforeReload) a.placement = prev.placement;
  // An agent reply (`galley comment --ui`) lands here between the tab's polls, so a save from a
  // tab that hasn't seen it yet lacks it. The tab can't delete an agent message, so every one
  // the save lacks is kept, at the end of its thread.
  const have = new Set(a.comments.map((m) => m.id));
  a.comments.push(...prev.comments.filter((m) => m.role === "agent" && !have.has(m.id)));
}

// The number mark only goes up: past the stored mark, a stale tab's lower one, and every number
// in use, so a deleted annotation's number is never handed out again.
function raiseAnnotationMark(state: ReviewState, sent: unknown) {
  const last = Math.max(
    state.lastAnnotationNumber ?? 0,
    Number.isSafeInteger(sent) ? (sent as number) : 0,
    ...(state.annotations ?? []).map((a) => a.number),
  );
  if (last) state.lastAnnotationNumber = last;
}

// A full copy of the reviewer-owned fields, as tabs from before saves carried changes post it.
// Answers whether the save's verdicts were unplaced.
async function mergeReviewerCopy(
  state: ReviewState,
  incoming: Record<string, unknown>,
  desk?: SaveStamp,
  priorDiff?: PriorDiff,
): Promise<boolean> {
  let unplaced = false;
  const seen = incoming.seen as Partial<SaveStamp> | null | undefined;
  const stale = typeof seen?.baseDiffHash === "string" && seen.baseDiffHash !== state.baseDiffHash;
  // Comments anchor by their line's text, not by block, so a save's from any older diff merge
  // (mergeStaleComments) — before anything is written, so the poll never sees them half-placed.
  const comments =
    stale && Array.isArray(incoming.comments)
      ? await mergeStaleComments(state.comments, incoming.comments, state)
      : incoming.comments;
  const deskComments = state.comments;
  const deskVerdicts = {
    decisions: state.decisions,
    signedOffBlocks: state.signedOffBlocks,
    reviewedFiles: state.reviewedFiles,
    reviewedFileHashes: state.reviewedFileHashes,
    decisionFiles: state.decisionFiles,
  };
  for (const key of REVIEWER_SAVE_KEYS) {
    const value = key === "comments" ? comments : incoming[key];
    if (value !== undefined) (state as Record<string, unknown>)[key] = value;
  }
  if (isObject(incoming.settledTopics)) {
    // A snapshot has no evidence of which sign-offs the reviewer meant to remove.
    const changed = readTopicSignOffs(
      Object.entries(incoming.settledTopics).flatMap(([id, record]) =>
        isObject(record) ? [{ ...record, id }] : [],
      ),
    );
    const identified = changed.filter((s) => s.textHash !== undefined);
    unplaced =
      applyTopicSettlements(state, identified, [], []) || identified.length !== changed.length;
  }
  const beforeReload = madeBeforeReload(seen, desk);
  // The tab adopts a reloaded diff only once no save is draining and no composer is open (poll.ts),
  // so a save can carry decisions keyed to the blocks of an older diff. Its reload count can't tell:
  // the tab takes that from every poll, the diff only when it adopts it. Decisions made on the diff
  // before the latest reload or restart are carried onto the live one as that reload carried the
  // desk's own. Block sign-offs are keyed the same way and go the same way, and a split file whose
  // blocks all carried their sign-offs across stays signed off, as the reload kept the desk's own.
  // Verdicts made on anything older can't be placed safely, so the desk keeps all of its own:
  // decisions, block and file sign-offs, and which files were decided. Taking the tab's file
  // sign-offs without its decisions would sign off a file over a rejection the desk never got.
  if (stale) {
    const prior = seen?.baseDiffHash === priorDiff?.baseDiffHash ? priorDiff : undefined;
    if (prior) {
      if (Array.isArray(incoming.decisions))
        state.decisions = carryDecisions(state, incoming.decisions, prior);
      if (incoming.signedOffBlocks && typeof incoming.signedOffBlocks === "object")
        state.signedOffBlocks = carrySignOffs(
          state,
          incoming.signedOffBlocks as Record<string, string>,
          prior,
        );
      signOffCoveredFiles(state);
    } else {
      unplaced =
        unplaced ||
        Object.entries(deskVerdicts).some(
          ([key, own]) => key in incoming && canonical(incoming[key]) !== canonical(own),
        );
      Object.assign(state, deskVerdicts);
    }
  }
  // An agent reply (`galley comment`) lands between the tab's polls, so a save from a tab that
  // hasn't seen it yet lacks it. The tab can't delete an agent message, so every one the save
  // lacks is kept.
  if (Array.isArray(incoming.comments)) {
    const have = new Set(state.comments.map((c) => c.id));
    state.comments.push(...deskComments.filter((c) => c.role === "agent" && !have.has(c.id)));
  }
  // Annotations carry data the app page supplied, so they're validated and capped on the way in
  // (uiannotations.ts) rather than taken as sent.
  const annotations = readUiAnnotations(incoming.annotations, state.ui?.target);
  if (annotations) {
    const stored = new Map(state.annotations?.map((a) => [a.id, a]));
    for (const a of annotations) {
      const prev = stored.get(a.id);
      if (prev) keepDeskOwned(a, prev, beforeReload);
    }
    state.annotations = annotations;
  }
  const threads = readTopicThreads(incoming.topicThreads);
  if (threads)
    state.topicThreads = takeTopicThreads(threads, state.topicThreads, state.guide, state.coverage);
  raiseAnnotationMark(state, incoming.lastAnnotationNumber);
  return unplaced;
}

// The changes a save carries (types.ts, ReviewerChanges), read off the body. Records of the wrong
// shape are dropped; annotations are validated and capped as a full copy's are (uiannotations.ts).
type Keyed<T> = { changed: T[]; removed: string[] };
const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object";
const isString = (v: unknown): v is string => typeof v === "string";
function readTopicSignOffs(records: unknown[]) {
  return records.flatMap((r) =>
    isObject(r) &&
    isString(r.id) &&
    isString(r.hash) &&
    (r.revision === undefined ||
      (typeof r.revision === "number" && Number.isSafeInteger(r.revision)))
      ? [
          {
            id: r.id,
            hash: r.hash,
            ...(isString(r.textHash) && { textHash: r.textHash }),
            ...(r.revision !== undefined && { revision: r.revision }),
            ...(isString(r.settlementId) && { settlementId: r.settlementId }),
            ...(typeof r.round === "number" && { round: r.round }),
          },
        ]
      : [],
  );
}

function applyTopicSettlements(
  state: ReviewState,
  changed: ReturnType<typeof readTopicSignOffs>,
  removed: string[],
  removedSignOffs: ReturnType<typeof readTopicSignOffs>,
) {
  let unplaced = false;
  const settled = new Map(Object.entries(state.settledTopics ?? {}));
  for (const id of removed) {
    const current = settled.get(id);
    if (!current) continue;
    // Keep the tab's copy of this identity check in review-delta-derive.ts in sync.
    const seen = removedSignOffs.some(
      (s) =>
        s.id === id &&
        s.hash === current.hash &&
        s.textHash === current.textHash &&
        s.settlementId === current.settlementId &&
        (s.settlementId !== undefined || s.round === current.round),
    );
    if (seen) settled.delete(id);
    else unplaced = true;
  }
  for (const { id, ...signOff } of changed) {
    const stamp = state.topics?.[id];
    // A live write must name the occurrence it saw. Persisted legacy records migrate separately.
    if (!stamp || !matchesTopic(stamp, signOff) || signOff.revision !== stamp.revision) {
      unplaced = true;
      continue;
    }
    delete stamp.changed;
    if (!matchesTopic(stamp, settled.get(id))) {
      const settlementId = signOff.settlementId ?? (stamp.textHash && crypto.randomUUID());
      settled.set(id, {
        ...signOff,
        ...(settlementId && { settlementId }),
        round: roundOf(state),
      });
    }
  }
  state.settledTopics = Object.fromEntries(settled);
  return unplaced;
}

function readKeyed<T>(value: unknown, read: (records: unknown[]) => T[]): Keyed<T> | undefined {
  if (!isObject(value)) return undefined;
  return {
    changed: Array.isArray(value.changed) ? read(value.changed) : [],
    removed: Array.isArray(value.removed) ? value.removed.filter(isString) : [],
  };
}
type FileSignOff = { path: string; hash?: string };
type BlockSignOff = { key: string; hash: string };
type Verdicts = {
  decisions?: Keyed<Decision>;
  fileSignOffs?: Keyed<FileSignOff>;
  signedOffBlocks?: Keyed<BlockSignOff>;
  decisionFiles?: Keyed<string>;
};
function readChanges(value: unknown, app: string | undefined) {
  const c = isObject(value) ? value : {};
  const verdicts: Verdicts = {
    decisions: readKeyed(c.decisions, (rs) =>
      rs.filter(
        (r): r is Decision =>
          isObject(r) &&
          isString(r.key) &&
          isString(r.path) &&
          (r.status === "accepted" || r.status === "rejected"),
      ),
    ),
    fileSignOffs: readKeyed(c.fileSignOffs, (rs) =>
      rs.flatMap((r) =>
        isObject(r) && isString(r.path)
          ? [isString(r.hash) ? { path: r.path, hash: r.hash } : { path: r.path }]
          : [],
      ),
    ),
    signedOffBlocks: readKeyed(c.signedOffBlocks, (rs) =>
      rs.flatMap((r) =>
        isObject(r) && isString(r.key) && isString(r.hash) ? [{ key: r.key, hash: r.hash }] : [],
      ),
    ),
    decisionFiles: readKeyed(c.decisionFiles, (rs) => rs.filter(isString)),
  };
  const placements = new Set<unknown>(["placed", "unplaced", "unvisited"]);
  return {
    verdicts,
    comments: readKeyed(c.comments, (rs) =>
      rs.filter((r): r is ReviewComment => isObject(r) && isString(r.id) && isString(r.path)),
    ),
    annotations: readKeyed(c.annotations, (rs) => readUiAnnotations(rs, app) ?? []),
    topicThreads: readKeyed(c.topicThreads, (rs) => readTopicThreads(rs) ?? []),
    settledTopics: readKeyed(c.settledTopics, readTopicSignOffs),
    removedSignOffs:
      isObject(c.settledTopics) && Array.isArray(c.settledTopics.removedSignOffs)
        ? readTopicSignOffs(c.settledTopics.removedSignOffs)
        : [],
    reports: (Array.isArray(c.annotationReports) ? c.annotationReports : []).flatMap((r) =>
      isObject(r) && isString(r.id)
        ? [
            {
              id: r.id,
              placement: placements.has(r.placement)
                ? (r.placement as UiAnnotationRecord["placement"])
                : undefined,
              failed: r.screenshotCapture === "failed",
            },
          ]
        : [],
    ),
    lastAnnotationNumber: c.lastAnnotationNumber,
  };
}

// A changed record takes the place of the one with its key, or joins the end; a removed key goes,
// and one the list doesn't hold is ignored. The same changes applied twice leave what once does.
function applyKeyed<T>(list: readonly T[], changes: Keyed<T>, key: (record: T) => string): T[] {
  const gone = new Set(changes.removed);
  const changed = new Map(changes.changed.map((r) => [key(r), r]));
  const out = list.filter((r) => !gone.has(key(r))).map((r) => changed.get(key(r)) ?? r);
  const have = new Set(out.map(key));
  for (const r of changed.values()) if (!have.has(key(r))) out.push(r);
  return out;
}

// The verdict fields as keyed records, and back: a file sign-off is reviewedFiles and its
// reviewedFileHashes entry as one record, a block sign-off one signedOffBlocks entry.
type VerdictFields = Pick<
  ReviewState,
  "decisions" | "reviewedFiles" | "reviewedFileHashes" | "signedOffBlocks" | "decisionFiles"
>;
const fileSignOffsOf = (s: VerdictFields): FileSignOff[] =>
  s.reviewedFiles.map((p) => {
    const hash = s.reviewedFileHashes?.[p];
    return hash === undefined ? { path: p } : { path: p, hash };
  });
const blockSignOffsOf = (s: VerdictFields): BlockSignOff[] =>
  Object.entries(s.signedOffBlocks ?? {}).map(([key, hash]) => ({ key, hash }));
function applyVerdicts(s: VerdictFields, v: Verdicts) {
  if (v.decisions) s.decisions = applyKeyed(s.decisions ?? [], v.decisions, (d) => d.key);
  if (v.fileSignOffs) {
    const signed = applyKeyed(fileSignOffsOf(s), v.fileSignOffs, (f) => f.path);
    const hashes = { ...s.reviewedFileHashes };
    for (const p of v.fileSignOffs.removed) delete hashes[p];
    for (const f of v.fileSignOffs.changed)
      if (f.hash === undefined) delete hashes[f.path];
      else hashes[f.path] = f.hash;
    s.reviewedFiles = signed.map((f) => f.path);
    s.reviewedFileHashes = hashes;
  }
  if (v.signedOffBlocks)
    s.signedOffBlocks = Object.fromEntries(
      applyKeyed(blockSignOffsOf(s), v.signedOffBlocks, (b) => b.key).map((b) => [b.key, b.hash]),
    );
  if (v.decisionFiles)
    s.decisionFiles = applyKeyed(s.decisionFiles ?? [], v.decisionFiles, (p) => p);
}
const verdictsKey = (s: VerdictFields) =>
  canonical([s.decisions ?? [], fileSignOffsOf(s), blockSignOffsOf(s), s.decisionFiles ?? []]);

// Verdict changes made on the diff before the desk's current one (`prior`), carried onto it as a
// reload carries the desk's own (carryDecisions, carrySignOffs): only the changed records. A
// removed key goes where its block went, found by content as a record is (recordBlocks), under a
// renamed file's new path. One whose block has no home on the current diff is dropped: whatever
// sits under its key now (a block rewritten in place, decided since) is not what was withdrawn, as
// carryDecisions drops a changed record on the same collision.
function carryVerdicts(state: ReviewState, v: Verdicts, prior: PriorDiff): Verdicts {
  const renames = renamesIn(state.files);
  const movedPath = (p: string) => renames.get(p) ?? p;
  const blocksBefore = priorBlocks(prior, renames);
  const movedKeys = (keys: string[]) => {
    const migrated = keys.map((key) => {
      for (const [oldP, newP] of renames)
        if (key.startsWith(`${oldP}:`)) return `${newP}:${key.slice(oldP.length + 1)}`;
      return key;
    });
    const homes = recordBlocks(
      state,
      migrated.map((key) => ({ key, hash: blocksBefore.get(key)?.hash })),
      blocksBefore,
    );
    return migrated.flatMap((key) => homes.get(key) ?? []);
  };
  // carryDecisions restamps the blocks it is given; the desk's own are restamped from the merged
  // decisions once they're applied.
  const blocks = { files: state.files, changes: state.changes.map((c) => ({ ...c })) };
  return {
    decisions: v.decisions && {
      changed: carryDecisions(blocks, v.decisions.changed, prior),
      removed: movedKeys(v.decisions.removed),
    },
    signedOffBlocks: v.signedOffBlocks && {
      changed: Object.entries(
        carrySignOffs(
          state,
          Object.fromEntries(v.signedOffBlocks.changed.map((b) => [b.key, b.hash])),
          prior,
        ),
      ).map(([key, hash]) => ({ key, hash })),
      removed: movedKeys(v.signedOffBlocks.removed),
    },
    fileSignOffs: v.fileSignOffs && {
      changed: v.fileSignOffs.changed.map((f) => ({ ...f, path: movedPath(f.path) })),
      removed: v.fileSignOffs.removed.map(movedPath),
    },
    decisionFiles: v.decisionFiles && {
      changed: v.decisionFiles.changed.map(movedPath),
      removed: v.decisionFiles.removed.map(movedPath),
    },
  };
}

// What one tab changed since its confirmed copy, applied onto the desk's current review: a changed
// record replaces the desk's with its key (the later save wins), a removed key goes, and every
// record the tab didn't touch, another tab's work included, stays as the desk has it. Everything a
// full copy's merge protects holds here too (mergeReviewerCopy): the agent's messages are never
// removed, an annotation's screenshots, capture state and pre-reload placement stay the desk's,
// comments from an older diff are re-anchored, and verdicts from the diff before the current one
// are carried by content, while those from anything older are dropped (answering whether any
// dropped one differed from the desk's own). Records are applied whole and keyed, so the same
// save applied twice (a retry of one whose answer was lost) leaves what applying it once does.
async function applyReviewerChanges(
  state: ReviewState,
  incoming: Record<string, unknown>,
  desk?: SaveStamp,
  priorDiff?: PriorDiff,
): Promise<boolean> {
  let unplaced = false;
  const seen = incoming.seen as Partial<SaveStamp> | null | undefined;
  const stale = typeof seen?.baseDiffHash === "string" && seen.baseDiffHash !== state.baseDiffHash;
  const beforeReload = madeBeforeReload(seen, desk);
  const c = readChanges(incoming.changes, state.ui?.target);
  if (c.comments) {
    const changed = stale
      ? await mergeStaleComments(state.comments, c.comments.changed, state)
      : c.comments.changed;
    const agent = new Set(state.comments.filter((m) => m.role === "agent").map((m) => m.id));
    state.comments = applyKeyed(
      state.comments,
      { changed, removed: c.comments.removed.filter((id) => !agent.has(id)) },
      (m) => m.id,
    );
  }
  if (!stale) applyVerdicts(state, c.verdicts);
  else if (seen?.baseDiffHash === priorDiff?.baseDiffHash && priorDiff) {
    applyVerdicts(state, carryVerdicts(state, c.verdicts, priorDiff));
    signOffCoveredFiles(state);
  } else {
    const would: VerdictFields = structuredClone({
      decisions: state.decisions,
      reviewedFiles: state.reviewedFiles,
      reviewedFileHashes: state.reviewedFileHashes,
      signedOffBlocks: state.signedOffBlocks,
      decisionFiles: state.decisionFiles,
    });
    applyVerdicts(would, c.verdicts);
    unplaced = verdictsKey(would) !== verdictsKey(state);
  }
  if (c.verdicts.decisions) stampDecisions(state);
  if (c.settledTopics) {
    unplaced =
      applyTopicSettlements(
        state,
        c.settledTopics.changed,
        c.settledTopics.removed,
        c.removedSignOffs,
      ) || unplaced;
  }
  if (c.annotations) {
    const stored = new Map(state.annotations?.map((a) => [a.id, a]));
    for (const a of c.annotations.changed) {
      const prev = stored.get(a.id);
      if (prev) keepDeskOwned(a, prev, beforeReload);
    }
    state.annotations = applyKeyed(state.annotations ?? [], c.annotations, (a) => a.id);
  }
  // What the page reported by itself changes only those fields of the desk's own record.
  for (const report of c.reports) {
    const a = state.annotations?.find((x) => x.id === report.id);
    if (!a) continue;
    if (report.placement && !beforeReload) a.placement = report.placement;
    if (report.failed && a.screenshotCapture === "requested" && !a.screenshots)
      a.screenshotCapture = "failed";
  }
  // A topic thread sits where the desk placed it, on its guide, whichever diff or guide the tab
  // was on (takeTopicThread).
  if (c.topicThreads) {
    const next = applyKeyed(state.topicThreads ?? [], c.topicThreads, (t) => t.id);
    state.topicThreads = takeTopicThreads(next, state.topicThreads, state.guide, state.coverage);
  }
  raiseAnnotationMark(state, c.lastAnnotationNumber);
  return unplaced;
}

// Each block's status and reviewed hash from its decision record, the source of truth: pending
// where it has none.
function stampDecisions(state: ReviewState) {
  const byKey = new Map((state.decisions ?? []).map((d) => [d.key, d]));
  for (const c of state.changes) {
    const d = byKey.get(`${c.path}:${c.stableKey}`);
    c.status = d?.status ?? "pending";
    if (d?.reviewedHash) c.reviewedHash = d.reviewedHash;
    else delete c.reviewedHash;
  }
}

// JSON with object keys sorted, so the same records compare equal whatever order a tab wrote them.
function canonical(value: unknown): string {
  return JSON.stringify(value, (_key, v: unknown) =>
    v && typeof v === "object" && !Array.isArray(v)
      ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))
      : v,
  );
}

// Write via a same-directory temp file + rename so a desk killed mid-write never leaves a truncated
// review behind: the rename is atomic on one filesystem, so a reader sees either the whole old file
// or the whole new one, never a half. Same dir keeps source and target on the same filesystem.
export async function writeFileAtomic(file: string, data: string | Uint8Array) {
  const tmp = `${file}.${crypto.randomUUID()}.tmp`;
  await fs.writeFile(tmp, data, "utf8");
  await fs.rename(tmp, file);
}

// The private commit marker shares the agent queue's atomic write. Reads of a staged
// review can promote its Send only if that write committed, even after a crash.
export const REVIEW_QUEUE_FILE = "undelivered-reviews.queue";

// Startup and Send recovery agree on what counts as a valid queue. Only an absent
// file is equivalent to a desk whose queue has never been written.
export async function readReviewQueue(file: string) {
  type Queue = { reviews: Extract<AwaitEvent, { kind: "review" }>[]; lastSendId?: unknown };
  const raw = await fs.readFile(file, "utf8").catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return;
    throw error;
  });
  if (raw === undefined) return;
  const queue = JSON.parse(raw) as Queue | null;
  if (
    !Array.isArray(queue?.reviews) ||
    queue.reviews.some(
      (ev) => !ev || ev.kind !== "review" || !ev.result || typeof ev.result !== "object",
    )
  )
    throw new Error("invalid undelivered reviews");
  return queue;
}

type PendingSend = Pick<ReviewState, "sentTopics"> & { id: string; round: number };

export async function persistReview(state: ReviewState, pendingSend?: PendingSend) {
  const dir = await reviewDir(state.root, state.session);
  state.updatedAt = nowIso();
  const file = path.join(dir, state.persistFile ?? reviewFileName(state));
  state.persistFile = path.basename(file);
  await writeFileAtomic(file, JSON.stringify({ ...state, pendingSend }, null, 2) + "\n");
  return file;
}

export async function loadLatestReview(root: string, session: string) {
  const dir = await reviewDir(root, session);
  const entries = await fs.readdir(dir).catch(() => []);
  for (const name of entries
    .filter((n) => n.endsWith(".json"))
    .sort()
    .reverse()) {
    const full = path.join(dir, name);
    const { pendingSend, ...state } = JSON.parse(await fs.readFile(full, "utf8")) as ReviewState & {
      pendingSend?: PendingSend;
    };
    if (state.root !== root) continue;
    if (pendingSend) {
      // Propagate indeterminate reads before startup can overwrite the staged transaction.
      const queue = await readReviewQueue(path.join(dir, REVIEW_QUEUE_FILE));
      if (queue?.lastSendId !== undefined && typeof queue.lastSendId !== "string")
        throw new Error("invalid Send marker");
      if (queue?.lastSendId === pendingSend.id) {
        state.round = pendingSend.round;
        state.sentTopics = pendingSend.sentTopics;
      }
    }
    state.persistFile = name;
    state.comments ??= [];
    state.changes ??= [];
    state.reviewedFiles ??= [];
    state.stagedFiles ??= [];
    return state;
  }
  return null;
}

function decisionFromChange(c: ChangeState): Decision {
  return {
    key: `${c.path}:${c.stableKey}`,
    status: c.status as "accepted" | "rejected",
    reviewedHash: c.reviewedHash,
    path: c.path,
    lineNumber: c.lineNumber,
    side: c.side,
    title: c.title,
  };
}

// Decisions[] is the source of truth. For reviews persisted before it existed,
// derive decisions from any decided changes so the handoff/summary stay correct.
function effectiveDecisions(state: ReviewState): Decision[] {
  if (state.decisions) return state.decisions;
  return state.changes.filter((c) => c.status !== "pending").map(decisionFromChange);
}

// The exact text of the line a comment anchors to, from the file's on-demand contents (additions
// side = new file, deletions side = old file). Pure — the caller fetches the one file's contents
// (readFileContents) since the state no longer embeds them. Captured at comment creation;
// re-anchoring matches against it after the agent's edits move things around.
export function anchorTextFor(
  contents: FileContents | undefined,
  side: "additions" | "deletions",
  lineNumber: number,
): string | undefined {
  const text = side === "deletions" ? contents?.oldContents : contents?.newContents;
  return text?.split("\n")[lineNumber - 1];
}

// Sørensen–Dice similarity on character bigrams (whitespace-normalized), 0..1. Cheap and good
// at "same line, lightly edited" — the case a comment loses its exact anchor to.
function lineSimilarity(a: string, b: string): number {
  const na = a.trim().replace(/\s+/g, " ");
  const nb = b.trim().replace(/\s+/g, " ");
  if (na === nb) return 1;
  if (na.length < 2 || nb.length < 2) return 0;
  const grams = (s: string) => {
    const m = new Map<string, number>();
    for (let i = 0; i < s.length - 1; i++) {
      const g = s.slice(i, i + 2);
      m.set(g, (m.get(g) ?? 0) + 1);
    }
    return m;
  };
  const A = grams(na);
  const B = grams(nb);
  let inter = 0;
  let total = na.length - 1 + (nb.length - 1);
  for (const [g, ca] of A) {
    const cb = B.get(g);
    if (cb) inter += Math.min(ca, cb);
  }
  return total > 0 ? (2 * inter) / total : 0;
}

// Best-effort fallback when a comment's anchor text no longer appears verbatim: the most similar
// surviving line (Dice ≥ 0.6), preferring the closest to the old position on a near-tie. Returns
// the 1-based line, or undefined when nothing is similar enough (then the thread detaches cleanly).
function nearestSimilarLine(
  lines: string[],
  anchorText: string,
  oldLine: number,
): number | undefined {
  if (anchorText.trim() === "") return undefined;
  let best: { line: number; sim: number } | undefined;
  for (let i = 0; i < lines.length; i++) {
    const sim = lineSimilarity(lines[i]!, anchorText);
    if (sim < 0.6) continue;
    const line = i + 1;
    if (
      !best ||
      sim > best.sim + 0.05 ||
      (Math.abs(sim - best.sim) <= 0.05 && Math.abs(line - oldLine) < Math.abs(best.line - oldLine))
    )
      best = { line, sim };
  }
  return best?.line;
}

// Recover comment anchors after the diff is rebuilt. Open comments only (resolved threads
// are done — they only render if their line still does). Exact text at the recorded line →
// anchored; else the unique nearest line with exactly that text → move the anchor there; else a
// best-effort fuzzy match keeps a lightly-edited line's thread near its old spot; only when
// nothing is similar enough do we flag `unanchored` so the desk shows the thread in its
// file-level strip rather than silently dropping it (an open change request blocks approval, so
// it must stay reachable). Legacy comments without anchorText can only be flagged when their
// line is provably out of range.
//
// `contentsOf` resolves a present file's on-demand contents (the state no longer embeds them). The
// caller fetches only the files carrying an open comment — the same set this processes — so a file
// with no resolved contents is treated as empty (matching a missing embedded side before issue 04).
export function reanchorComments(
  comments: ReviewComment[],
  files: ReviewFile[],
  contentsOf: (path: string) => FileContents | undefined,
) {
  for (const c of comments) {
    if (c.status !== "open") continue;
    const file = files.find((f) => f.path === c.path);
    if (!file) continue; // file-level staleness is handled by the caller
    const co = contentsOf(c.path);
    const contents = c.side === "deletions" ? co?.oldContents : co?.newContents;
    const lines = (contents ?? "").split("\n");
    if (!c.anchorText) {
      c.unanchored = c.lineNumber > lines.length;
      continue;
    }
    if (lines[c.lineNumber - 1] === c.anchorText) {
      c.unanchored = false;
      continue;
    }
    const matches: number[] = [];
    for (let i = 0; i < lines.length; i++) if (lines[i] === c.anchorText) matches.push(i + 1);
    let best: number | undefined;
    if (matches.length === 1) best = matches[0];
    else if (matches.length > 1) {
      matches.sort((a, b) => Math.abs(a - c.lineNumber) - Math.abs(b - c.lineNumber));
      // A tie between equally-near lines is ambiguous — don't guess.
      if (Math.abs(matches[0] - c.lineNumber) !== Math.abs(matches[1] - c.lineNumber))
        best = matches[0];
    }
    // Best-effort: the anchor text appears NOWHERE now (the line was edited, not merely moved), so
    // try the nearest similar surviving line before giving up — a comment on a line the agent only
    // tweaked should stay put, not fall to the strip. (An ambiguous exact-match tie stays
    // unanchored: the text still exists verbatim, just in >1 equally-near places — don't guess.)
    if (best === undefined && matches.length === 0)
      best = nearestSimilarLine(lines, c.anchorText, c.lineNumber);
    if (best !== undefined && c.anchorText.trim() !== "") {
      const delta = best - c.lineNumber;
      c.lineNumber = best;
      if (c.endLine !== undefined) c.endLine += delta;
      c.unanchored = false;
    } else {
      c.unanchored = true;
    }
  }
  return comments;
}

// After `galley reload` or a desk restart the app may have changed under every annotation, so none
// counts as found until its page loads in the desk again and the bridge looks for it.
export const unvisitedAnnotations = (list: UiAnnotationRecord[] | undefined) =>
  list?.map((a) => ({ ...a, placement: "unvisited" as const }));

// Old path → new path for each file the diff shows as a git-native rename.
function renamesIn(files: ReviewFile[]) {
  const renames = new Map<string, string>();
  for (const f of files)
    if (f.oldPath && f.newPath && f.oldPath !== f.newPath) renames.set(f.oldPath, f.newPath);
  return renames;
}

// Each change block's place by `path:stableKey`, off the hunks a review's files carry, with a
// renamed path keyed at its new path.
function blockRangesByKey(files: DiffFile[], renames = new Map<string, string>()) {
  const ranges = new Map<string, BlockRange>();
  for (const [filePath, inFile] of blockRangesByPath(files))
    for (const r of inFile) ranges.set(`${renames.get(filePath) ?? filePath}:${r.stableKey}`, r);
  return ranges;
}

// A block of the diff the reviewer's records were made on: its path (the new one, if the rebuilt
// diff shows the file renamed), content, base line and net growth (BlockRange), and whether the
// desk had staged it by the time the diff was rebuilt (stagedChangeKeys).
type PriorBlock = { path: string; hash?: string; base?: number; grows: number; staged: boolean };

// The blocks of `before`, keyed as the rebuilt diff names them (see PriorBlock).
function priorBlocks(
  before: Pick<ReviewState, "files" | "changes" | "stagedChangeKeys">,
  renames: Map<string, string>,
) {
  const ranges = blockRangesByKey(before.files, renames);
  const migrate = (key: string) => {
    for (const [oldP, newP] of renames)
      if (key.startsWith(`${oldP}:`)) return `${newP}:${key.slice(oldP.length + 1)}`;
    return key;
  };
  const staged = new Set(before.stagedChangeKeys?.map(migrate));
  const blocks = new Map<string, PriorBlock>();
  for (const c of before.changes) {
    const filePath = renames.get(c.path) ?? c.path;
    const key = `${filePath}:${c.stableKey}`;
    const at = ranges.get(key);
    blocks.set(key, {
      path: filePath,
      hash: c.contentHash,
      base: at?.base,
      grows: at?.grows ?? 0,
      staged: staged.has(key),
    });
  }
  return blocks;
}

// Where each of the reviewer's records (a decision, a sign-off) finds its block in the rebuilt
// diff: record key → the key of the block holding the content the record was made on. A block
// still under the key and content it had in `prior`, the diff the records were made on, keeps its
// records. A block's key embeds its first line, though, so an edit above an unchanged block re-keys
// it; such a block takes a record when it sits on the same path at the same base line as the
// record's block in `prior` — the same place in the file the diff is taken against, which an edit
// above it doesn't move. So a block that only shifted is found again, even under a key the shift
// handed to a different block, while code moved elsewhere in the file sits at another base line and
// its records find no block: a re-review, but never a verdict on the wrong lines. Nor does a record
// whose block wasn't in `prior` (an accept staged out of it), even if a new block with its content
// now sits under its key. In a working-tree review the base is the index, and the desk's own staging
// (approving a part) moves it under every block below: each block it staged out of the diff since
// `prior` moves the base line expected of the blocks below it by its net growth. A block the agent
// reverted leaves the base as it was, and one staged outside the desk isn't known here, so the
// records of blocks below it that also moved find none. Only a new or re-keyed block takes a record
// that moved: one that sat under the same key with the same content in `prior` stays put.
function recordBlocks(
  rebuilt: Pick<ReviewState, "files" | "changes">,
  records: Array<{ key: string; hash?: string }>,
  prior: Map<string, PriorBlock>,
) {
  const ranges = blockRangesByKey(rebuilt.files);
  const hashAt = new Map(rebuilt.changes.map((c) => [`${c.path}:${c.stableKey}`, c.contentHash]));
  const stagedOut = [...prior].flatMap(([key, b]) =>
    b.staged && b.base !== undefined && !hashAt.has(key) ? [{ ...b, base: b.base }] : [],
  );
  // Where a block of `prior` at base line `base` sits in the rebuilt diff's base file.
  const baseNow = (path: string, base: number) =>
    stagedOut.reduce((at, s) => (s.path === path && s.base < base ? at + s.grows : at), base);
  const homes = new Map<string, string>();
  // Each record whose block moved, by its path, content and base line. No two blocks of a file
  // share a base line, so a slot holds at most one.
  const waiting = new Map<string, string>();
  for (const r of records) {
    if (!r.hash) continue;
    const was = prior.get(r.key);
    const base = was?.base === undefined ? undefined : baseNow(was.path, was.base);
    // Unchanged: its block was in `prior` under its key with its content, and still is, whatever
    // its base line did (staging by hand above it moves that). A review saved before blocks were
    // (no `prior`) can't say otherwise.
    const unchanged = prior.size === 0 || (!!was && (was.hash ?? r.hash) === r.hash);
    if (hashAt.get(r.key) === r.hash && unchanged) homes.set(r.key, r.key);
    else if (was?.hash === r.hash && base !== undefined)
      waiting.set(`${was.path}\0${r.hash}\0${base}`, r.key);
  }
  const held = new Set(homes.values());
  for (const c of rebuilt.changes) {
    const key = `${c.path}:${c.stableKey}`;
    const base = ranges.get(key)?.base;
    if (held.has(key) || !c.contentHash || base === undefined) continue;
    if (prior.get(key)?.hash === c.contentHash) continue;
    const slot = `${c.path}\0${c.contentHash}\0${base}`;
    const from = waiting.get(slot);
    if (from === undefined) continue;
    homes.set(from, key);
    waiting.delete(slot);
  }
  return homes;
}

// Decisions are explicit and durable: carry them onto a rebuilt diff as the source of truth, and
// stamp every block's status from them. Decisions keyed to a path the diff now shows renamed move
// to the new path first; a decision whose block only moved (lines shifted above it) follows it to
// its new key. A decision whose block is gone from the diff (e.g. accepting it staged the hunk out
// of the working tree) is *kept* — that's the whole point — while no other block holds its key. A
// decision whose key another block holds now (its own rewritten, or a new one) is dropped as stale.
// `before`: the diff the decisions were made on (recordBlocks).
function carryDecisions(
  rebuilt: Pick<ReviewState, "files" | "changes">,
  saved: Decision[],
  before: Pick<ReviewState, "files" | "changes" | "stagedChangeKeys">,
) {
  const renames = renamesIn(rebuilt.files);
  const migrated = saved.map((d) => {
    const newPath = renames.get(d.path);
    // key is `${path}:${stableKey}` — swap the path prefix, keep the stableKey intact.
    if (!newPath) return d;
    return { ...d, path: newPath, key: `${newPath}:${d.key.slice(d.path.length + 1)}` };
  });
  const homes = recordBlocks(
    rebuilt,
    migrated.map((d) => ({ key: d.key, hash: d.reviewedHash })),
    priorBlocks(before, renames),
  );
  const changeAt = new Map(rebuilt.changes.map((c) => [`${c.path}:${c.stableKey}`, c]));
  for (const c of rebuilt.changes) {
    c.status = "pending";
    delete c.reviewedHash;
  }
  const carried: Decision[] = [];
  for (const d of migrated) {
    const key = homes.get(d.key);
    const change = key === undefined ? undefined : changeAt.get(key);
    if (key === undefined || !change) {
      // Another block holds its key now: the agent rewrote this block since it was reviewed
      // (→ re-review), or a new one, even with its content, took its place. Drop it — kept, it would
      // read as that block's verdict in the tab and the agent's result, which look decisions up by
      // key. An accept staged out of the diff already lives in the index.
      if (changeAt.has(d.key)) continue;
      // An accepted decision whose change vanished is kept (accepting may have staged the
      // hunk out of the diff). A REJECTED decision whose change vanished means the agent
      // reworked the block away — the rejection was honored, and keeping it would leave an
      // invisible objection that blocks approval forever. Drop it; whatever replaced the
      // block shows up as a fresh pending change anyway.
      if (d.status === "accepted") carried.push(d);
      continue;
    }
    change.status = d.status;
    change.reviewedHash = d.reviewedHash;
    carried.push(key === d.key ? d : { ...d, key, lineNumber: change.lineNumber });
  }
  return carried;
}

// Block sign-offs (ReviewState.signedOffBlocks) carried onto a rebuilt diff: an entry stays while
// its block is there with the content it was signed off on, under a renamed path's new key. An
// entry whose block only moved follows it to its new key, as a decision does (carryDecisions).
// `before`: the diff the sign-offs were made on.
function carrySignOffs(
  rebuilt: Pick<ReviewState, "files" | "changes">,
  saved: Record<string, string>,
  before: Pick<ReviewState, "files" | "changes" | "stagedChangeKeys">,
) {
  const renames = renamesIn(rebuilt.files);
  const migrated = Object.entries(saved).map(([key, hash]) => {
    for (const [oldP, newP] of renames)
      if (key.startsWith(`${oldP}:`)) return { key: `${newP}:${key.slice(oldP.length + 1)}`, hash };
    return { key, hash };
  });
  const homes = recordBlocks(rebuilt, migrated, priorBlocks(before, renames));
  const carried: Record<string, string> = {};
  for (const { key, hash } of migrated) {
    const at = homes.get(key);
    if (at !== undefined) carried[at] = hash;
  }
  return carried;
}

// The file sign-off (reviewedFiles and its hash) of each file whose every block carries a sign-off
// for its current content, written against the file's current content, as the tab writes it on the
// sign-off that leaves no block of a file unsigned (decisions-derive.ts signOffStep). Only for a
// file the guide splits into parts: run once block sign-offs are carried onto a rebuilt diff, so an
// edit that only moved a split file's blocks (one reverted above them, say), which changes the
// file's hash, doesn't lapse the approval of a file whose every part is still signed off. An
// unsplit file's approval lapses on any content change, as it always has. A file with no block of
// its own here (an untracked add) is left to its hash.
function signOffCoveredFiles(
  state: Pick<
    ReviewState,
    "files" | "changes" | "signedOffBlocks" | "reviewedFiles" | "reviewedFileHashes" | "guide"
  >,
) {
  const split = new Set(state.guide?.files?.filter((g) => g.part).map((g) => g.path));
  const signed = state.signedOffBlocks ?? {};
  const covered = new Map<string, boolean>();
  for (const c of state.changes) {
    const current = !!c.contentHash && signed[`${c.path}:${c.stableKey}`] === c.contentHash;
    covered.set(c.path, current && covered.get(c.path) !== false);
  }
  for (const f of state.files) {
    if (!split.has(f.path) || !covered.get(f.path)) continue;
    if (!state.reviewedFiles.includes(f.path)) state.reviewedFiles.push(f.path);
    (state.reviewedFileHashes ??= {})[f.path] = f.contentHash;
  }
}

type Lines = { lo: number; hi: number };

// A guide carried across a reload or restart keeps each block's part (ChangeState.part) and skim
// (ChangeState.skim) by content, not by its spans: a block's lines move with every edit above it,
// so re-running the spans would hand it to whichever part or skim now claims those lines. A
// rebuilt block holding the content of a block of the previous diff (`before`) on the same path,
// or the path the file was renamed from, is carried over with that block's part, or with none
// (Rest), and its skim, paired as decisions are (recordBlocks). Every other block, rewritten or
// new, is not skimmed — when unsure the desk shows more, not less — and joins the part its nearest
// carried-over blocks above and below in the file both belong to. Failing that, it joins the part
// of one of those two neighbours whose former extent it overlaps, when exactly one does: the
// new-side lines from that part's first block to its last in `before`, moved as far as the
// neighbour moved. That keeps an in-place fix to a part's first or last block in its part even
// where another part borders it, while a block landing clear of both parts around it goes to Rest.
// A part left with no block has no step.
export function carryGuideStamps(
  rebuilt: Pick<ReviewState, "files" | "changes">,
  before: Pick<ReviewState, "files" | "changes" | "stagedChangeKeys">,
) {
  for (const c of rebuilt.changes) {
    delete c.part;
    delete c.skim;
    delete c.topics;
    delete c.coverageSkims;
  }
  if (!before.changes.some((c) => c.part !== undefined || c.skim || c.topics || c.coverageSkims))
    return;
  const keyOf = (c: ChangeState) => `${c.path}:${c.stableKey}`;
  // A previous block's key, at its file's new path when this rebuild shows the file renamed.
  const renames = renamesIn(rebuilt.files);
  const priorKey = (c: ChangeState) => `${renames.get(c.path) ?? c.path}:${c.stableKey}`;
  const priorAt = new Map(before.changes.map((c) => [priorKey(c), c]));
  const prior = priorBlocks(before, renames);
  const records = [...prior].map(([key, b]) => ({ key, hash: b.hash }));
  // New key → the key of the block it was in `before`.
  const carriedFrom = new Map(
    [...recordBlocks(rebuilt, records, prior)].map(([from, to]) => [to, from]),
  );
  const nowLines = blockRangesByKey(rebuilt.files);
  const priorLines = blockRangesByKey(before.files, renames);
  const extent = new Map<number, Lines>();
  for (const c of before.changes) {
    const at = priorLines.get(priorKey(c));
    if (c.part === undefined || !at) continue;
    const e = extent.get(c.part) ?? at;
    extent.set(c.part, { lo: Math.min(e.lo, at.lo), hi: Math.max(e.hi, at.hi) });
  }
  // Each file's blocks in document order, a carried-over one with the block it was in `before`.
  type Block = { change: ChangeState; from?: ChangeState };
  const blocksByPath = new Map<string, Block[]>();
  for (const change of rebuilt.changes) {
    const fromKey = carriedFrom.get(keyOf(change));
    const from = fromKey === undefined ? undefined : priorAt.get(fromKey);
    if (from?.part !== undefined) change.part = from.part;
    if (from?.skim) change.skim = from.skim;
    if (from?.topics) change.topics = from.topics;
    if (from?.coverageSkims) change.coverageSkims = from.coverageSkims;
    const blocks = blocksByPath.get(change.path) ?? [];
    blocks.push({ change, from });
    blocksByPath.set(change.path, blocks);
  }
  // The part of a carried-over neighbour whose former extent, moved with it, overlaps `lines`.
  const reaches = (lines: Lines | undefined, n: Block | undefined) => {
    const part = n?.from?.part;
    if (!lines || !n?.from || part === undefined) return [];
    const e = extent.get(part);
    const was = priorLines.get(priorKey(n.from));
    const now = nowLines.get(keyOf(n.change));
    if (!e || !was || !now) return [];
    const shift = now.lo - was.lo;
    return lines.lo <= e.hi + shift && lines.hi >= e.lo + shift ? [part] : [];
  };
  // A block not carried over, between its nearest carried-over neighbours `up` and `down`.
  const place = ({ change }: Block, up: Block | undefined, down: Block | undefined) => {
    if (up?.from?.part !== undefined && up.from.part === down?.from?.part) {
      change.part = up.from.part;
      return;
    }
    const lines = nowLines.get(keyOf(change));
    const parts = new Set([...reaches(lines, up), ...reaches(lines, down)]);
    if (parts.size === 1) change.part = [...parts][0];
  };
  for (const blocks of blocksByPath.values()) {
    const above: Array<Block | undefined> = [];
    let last: Block | undefined;
    for (const b of blocks) {
      above.push(last);
      if (b.from) last = b;
    }
    blocks.reduceRight<Block | undefined>((below, b, i) => {
      if (b.from) return b;
      place(b, above[i], below);
      return below;
    }, undefined);
  }
}

// Comments carried onto a rebuilt diff: moved to a renamed file's new path, marked stale (a change
// request) or dropped (anything else) once their file is gone from the diff, and re-anchored onto
// the lines their anchor text now sits on (reanchorComments).
async function carryComments(comments: ReviewComment[], rebuilt: ReviewState) {
  const currentFiles = new Set(rebuilt.files.map((file) => file.path));
  const renameMap = renamesIn(rebuilt.files);
  const carried = comments
    .map((comment) => {
      const newPath = renameMap.get(comment.path);
      return newPath ? { ...comment, path: newPath } : comment;
    })
    .map((comment) =>
      currentFiles.has(comment.path) ? comment : { ...comment, status: "stale" as const },
    )
    .filter((comment) => currentFiles.has(comment.path) || comment.intent === "action");
  // Re-anchoring reads each commented file's contents on demand (the state embeds none). Fetch only
  // the files carrying an OPEN comment — the set reanchorComments actually processes — so a reload
  // spawns at most one content read per commented file, not per file in the diff. A read that fails
  // (a git object dropped mid-reload) is swallowed to no-contents: the thread just falls to the
  // file-level unanchored strip rather than crashing the whole reload.
  const openPaths = new Set(carried.filter((c) => c.status === "open").map((c) => c.path));
  const contentsByPath = new Map<string, FileContents>();
  // Read every commented file concurrently — each is an independent `git show` spawn, so awaiting
  // them one at a time serialized the whole set behind the slowest read on every reload.
  await Promise.all(
    rebuilt.files
      .filter((f) => openPaths.has(f.path))
      .map(async (f) => {
        const resolved = await readFileContents(rebuilt, f).catch(() => undefined);
        if (resolved) contentsByPath.set(f.path, resolved);
      }),
  );
  return reanchorComments(carried, rebuilt.files, (p) => contentsByPath.get(p));
}

// `stampSource`: the diff to carry the guide's part, skim and topic stamps and its line spans from,
// when it isn't `saved`'s own — the last diff with blocks, after a round that reverted everything
// (carryGuideStamps, stampTopics).
export async function mergeReviewState(
  base: ReviewState,
  saved: ReviewState | null,
  stampSource?: Pick<ReviewState, "files" | "changes" | "stagedChangeKeys" | "topics">,
) {
  if (!saved) return base;
  const currentFiles = new Set(base.files.map((file) => file.path));
  // A file that became a git-native rename on THIS reload arrives at its new path, but every
  // decision/comment/sign-off the reviewer recorded before the rename is keyed to the old path.
  // That mismatch is guaranteed on every rename (unlike ordinary content staleness), so without
  // remapping, those records silently drop (comment path miss) or reset to pending (decision key
  // miss) the moment the rename appears. Remap old→new up front; the stableKey/contentHash/anchor
  // checks below then judge staleness on the real content as usual. (Reused by issues 02/03 for
  // working-mode move pairing and guide-declared merges.)
  const renameMap = renamesIn(base.files);
  const migratePath = (p: string) => renameMap.get(p) ?? p;
  // A `path:stableKey` key whose path prefix was renamed — swap the prefix, keep the stableKey.
  const migrateKey = (key: string) => {
    for (const [oldP, newP] of renameMap)
      if (key.startsWith(`${oldP}:`)) return `${newP}:${key.slice(oldP.length + 1)}`;
    return key;
  };
  const movedCovers = (covers: Cover[]) =>
    covers.map((c) => (renameMap.has(c.path) ? { ...c, path: migratePath(c.path) } : c));
  const decisions = carryDecisions(base, effectiveDecisions(saved), saved);
  // The guide is carried forward below, and its part and skim stamps with it. A new guide given
  // with this reload or restart re-resolves them from its own spans afterwards (resolveGuide).
  carryGuideStamps(base, stampSource ?? saved);
  // A file's approval/sign-off survives reload only if the file is still present AND its
  // content hash is unchanged. A file whose content the agent rewrote (or that has no
  // recorded hash — e.g. an old "viewed" session) drops back to pending for re-review, unless
  // every block of it is still signed off (signOffCoveredFiles, below).
  const fileHashes = new Map(base.files.map((file) => [file.path, file.contentHash]));
  // Sign-off + its hash also migrate old→new (a pure rename keeps the content hash, so approval
  // survives; a rename+edit fails the hash check below and re-reviews, as any content change does).
  const savedHashes = Object.fromEntries(
    Object.entries(saved.reviewedFileHashes ?? {}).map(([p, h]) => [migratePath(p), h]),
  );
  const reviewedFiles = saved.reviewedFiles
    .map(migratePath)
    .filter(
      (file) =>
        currentFiles.has(file) && savedHashes[file] && savedHashes[file] === fileHashes.get(file),
    );
  const reviewedFileHashes = Object.fromEntries(
    reviewedFiles.map((file) => [file, savedHashes[file]!]),
  );
  const merged = {
    ...base,
    id: saved.id,
    createdAt: saved.createdAt,
    saveNumber: saved.saveNumber,
    comments: await carryComments(saved.comments, base),
    reviewedFiles,
    reviewedFileHashes,
    signedOffBlocks: carrySignOffs(base, saved.signedOffBlocks ?? {}, saved),
    stagedFiles: saved.stagedFiles,
    // Migrate staged-hunk keys old→new too, so a working-mode pair's pre-rename key doesn't linger
    // stale after the rename appears (syncGitState later prunes keys whose file isn't staged).
    stagedChangeKeys: (saved.stagedChangeKeys ?? []).map(migrateKey),
    decisionFiles: (saved.decisionFiles ?? []).map(migratePath),
    decisions,
    // Carry the attached guide forward across reload/restart (the rebuilt base has none), its
    // entries at the paths renamed files moved to, as their blocks' parts are (carryGuideStamps).
    // A topic's or a skim's cover of a renamed file moves with it too: its carried blocks are found
    // by content either way, but a file cover takes the new blocks under its path (stampTopics,
    // stampCoverage), and the old path names no file in the diff.
    guide: saved.guide
      ? {
          ...saved.guide,
          ...(saved.guide.files && {
            files: saved.guide.files.map((g) =>
              renameMap.has(g.path) ? { ...g, path: migratePath(g.path) } : g,
            ),
          }),
          ...(renameMap.size > 0 &&
            saved.guide.stages && {
              stages: saved.guide.stages.map((stage) => ({
                ...stage,
                groups: stage.groups.map((group) => ({
                  ...group,
                  topics: group.topics.map((t) => ({ ...t, covers: movedCovers(t.covers) })),
                })),
              })),
            }),
          ...(renameMap.size > 0 &&
            saved.guide.skims && {
              skims: saved.guide.skims.map((s) => ({ ...s, covers: movedCovers(s.covers) })),
            }),
        }
      : base.guide,
    // Same for the UI target; a `--ui` at restart replaces it after the merge (runDesk).
    ui: saved.ui ?? base.ui,
    // Annotations are the reviewer's, on the app rather than the diff: a re-diff never touches them,
    // but none has been looked for on the changed app yet.
    annotations: unvisitedAnnotations(saved.annotations ?? base.annotations),
    lastAnnotationNumber: saved.lastAnnotationNumber,
    // On the guide, not the diff: a re-diff never moves them. A new guide does (carryTopicThreads).
    topicThreads: saved.topicThreads ?? base.topicThreads,
    round: saved.round,
    sentTopics: saved.sentTopics,
    persistFile: saved.persistFile,
  } satisfies ReviewState;
  signOffCoveredFiles(merged);
  // Line spans follow the guide stamps from the last diff that held their blocks.
  stampTopics(
    merged,
    stampSource ? { ...stampSource, topics: stampSource.topics ?? saved.topics } : saved,
  );
  stampCoverage(merged, merged.guide);
  // A new guide given with this reload or restart carries them again once it is resolved.
  carryTopicSignOffs(merged, saved);
  return merged;
}

export async function syncGitState(state: ReviewState) {
  const staged = await git(["diff", "--cached", "--name-only"], state.root).catch(() => "");
  const stagedFiles = new Set(staged.split(/\r?\n/).filter(Boolean));
  const reviewFiles = new Set(state.files.map((file) => file.path));
  state.stagedFiles = [...stagedFiles].filter((file) => reviewFiles.has(file));
  state.stagedChangeKeys = (state.stagedChangeKeys ?? []).filter((key) =>
    stagedFiles.has(key.split(":")[0]),
  );
}

// Files the reviewer signed off as-is: finished (in reviewedFiles, content hash still current)
// AND with no objections — no rejected hunk and no open requested-change comment (questions and
// agent replies don't count). Guarantees approvedFiles is disjoint from rejected/codeChangeRequests.
export function computeApprovedFiles(state: ReviewState): string[] {
  const hashes = state.reviewedFileHashes ?? {};
  const fileHash = new Map(state.files.map((f) => [f.path, f.contentHash]));
  const decisions = effectiveDecisions(state);
  const hasReject = (p: string) => decisions.some((d) => d.path === p && d.status === "rejected");
  const hasOpenChange = (p: string) =>
    state.comments.some(
      (c) => c.path === p && c.status === "open" && c.role !== "agent" && c.intent !== "question",
    );
  return (state.reviewedFiles ?? []).filter(
    (p) => hashes[p] && hashes[p] === fileHash.get(p) && !hasReject(p) && !hasOpenChange(p),
  );
}

export async function appendComment(
  root: string,
  session: string,
  input: {
    path: string;
    side: "additions" | "deletions";
    lineNumber: number;
    body: string;
    role: "user" | "agent";
  },
): Promise<ReviewComment> {
  const saved = await loadLatestReview(root, session);
  if (!saved)
    throw new Error(`No saved review for session "${session}" in ${root}. Open the desk first.`);
  const now = nowIso();
  // Fetch just this file's contents (the state embeds none) to capture the anchor line.
  const file = saved.files.find((f) => f.path === input.path);
  const contents = file ? await readFileContents(saved, file) : undefined;
  const comment: ReviewComment = {
    id: crypto.randomUUID(),
    path: input.path,
    side: input.side,
    lineNumber: input.lineNumber,
    body: input.body,
    createdAt: now,
    updatedAt: now,
    status: "open",
    intent: "note",
    role: input.role,
    anchorText: anchorTextFor(contents, input.side, input.lineNumber),
  };
  saved.comments.push(comment);
  await persistReview(saved);
  return comment;
}

// The agent's reply in a UI annotation's thread (`galley comment --ui`), added to `state`. Null when
// the review has no annotation with that id.
export function replyToAnnotation(
  state: Pick<ReviewState, "annotations">,
  id: string,
  body: string,
): ThreadMessage | null {
  const a = state.annotations?.find((x) => x.id === id);
  if (!a) return null;
  const now = nowIso();
  const reply: ThreadMessage = {
    id: crypto.randomUUID(),
    role: "agent",
    intent: "note",
    body,
    createdAt: now,
    updatedAt: now,
  };
  a.comments.push(reply);
  return reply;
}

// replyToAnnotation on the saved review, for when no desk is live (as appendComment is).
export async function appendAnnotationReply(
  root: string,
  session: string,
  id: string,
  body: string,
): Promise<ThreadMessage | null> {
  const saved = await loadLatestReview(root, session);
  if (!saved)
    throw new Error(`No saved review for session "${session}" in ${root}. Open the desk first.`);
  const reply = replyToAnnotation(saved, id, body);
  if (reply) await persistReview(saved);
  return reply;
}

// The agent's reply in a topic thread on the saved review, for when no desk is live (as
// appendComment is). Null when the review has no thread with that id.
export async function appendTopicReply(
  root: string,
  session: string,
  id: string,
  body: string,
): Promise<ThreadMessage | null> {
  const saved = await loadLatestReview(root, session);
  if (!saved)
    throw new Error(`No saved review for session "${session}" in ${root}. Open the desk first.`);
  const reply = replyToTopicThread(saved, id, body, nowIso());
  if (reply) await persistReview(saved);
  return reply;
}

// The single QuestionPayload constructors — shared by /api/ask (live question event) and
// computeOpenQuestions (questions folded into a Send) so the two payload shapes can't drift.
export function questionPayload(
  state: Pick<ReviewState, "mode" | "session">,
  q: { path: string; lineNumber: number; side: "additions" | "deletions"; body: string },
): QuestionPayload {
  return {
    lane: "code",
    path: q.path,
    lineNumber: q.lineNumber,
    side: q.side,
    body: q.body,
    mode: state.mode,
    session: state.session,
  };
}

// `question` is a message in annotation `a`'s thread.
export function uiQuestionPayload(
  state: Pick<ReviewState, "mode" | "session" | "root">,
  a: UiAnnotationRecord,
  question: ThreadMessage,
): QuestionPayload {
  return {
    lane: "ui",
    annotationId: a.id,
    number: a.number,
    route: a.page.route,
    body: question.body,
    target: questionTarget(a.target, state.root),
    mode: state.mode,
    session: state.session,
  };
}

// A question is answered once an agent reply lands after it was asked, in its thread.
const answered = (question: ThreadMessage, thread: readonly ThreadMessage[]) =>
  thread.some(
    (r) =>
      r.role === "agent" &&
      +new Date(r.createdAt) > +new Date(question.askedAt ?? question.createdAt),
  );

// Questions the reviewer asked but the agent hasn't answered yet. Mirrors the UI's "answered"
// heuristic (src/ui/uilane-derive.ts): an open question is unanswered until a later agent reply
// lands in the same thread — the comments on its path/side/line, or its UI annotation's or topic
// thread's messages.
// These ride out on the Send's ReviewResult so an agent that never saw the live await still owes
// each an answer.
export function computeOpenQuestions(state: ReviewState): QuestionPayload[] {
  const asked = (m: ThreadMessage) => m.intent === "question" && m.role !== "agent";
  const code = state.comments
    .filter(
      (c) =>
        asked(c) &&
        c.status === "open" &&
        !answered(
          c,
          state.comments.filter(
            (r) => r.path === c.path && r.side === c.side && r.lineNumber === c.lineNumber,
          ),
        ),
    )
    .map((c) => questionPayload(state, c));
  const ui = (state.annotations ?? [])
    .filter((a) => a.status === "open")
    .flatMap((a) =>
      a.comments
        .filter((m) => asked(m) && !answered(m, a.comments))
        .map((m) => uiQuestionPayload(state, a, m)),
    );
  const topic = (state.topicThreads ?? [])
    .filter((t) => t.status === "open")
    .flatMap((t) =>
      t.comments
        .filter((m) => asked(m) && !answered(m, t.comments))
        .map((m) => topicQuestionPayload(state, t, m)),
    );
  return [...code, ...ui, ...topic];
}

// The guide's topic ids, settled and still to do, in the guide's order; absent without topics.
function topicsResult(state: ReviewState): ReviewResult["topics"] {
  const topics = guideTopics(state.guide);
  if (!topics.length) return undefined;
  const settled = topics.filter((t) => topicSettled(state, t.id)).map((t) => t.id);
  const todo = topics.filter((t) => !topicSettled(state, t.id)).map((t) => t.id);
  return { settled, todo };
}

export function buildReviewResult(
  state: ReviewState,
  artifacts: { resultJson: string; sessionDir: string },
  overallNote?: string,
): ReviewResult {
  const decisions = effectiveDecisions(state);
  const pick = (status: Decision["status"]) =>
    decisions
      .filter((d) => d.status === status)
      .map((d) => ({ path: d.path, lineNumber: d.lineNumber, side: d.side, title: d.title }));
  const note = overallNote?.trim();
  return {
    session: state.session,
    repoRoot: state.root,
    mode: state.mode,
    target: state.target,
    base: state.base,
    staged: state.staged,
    head: state.head,
    baseDiffHash: state.baseDiffHash,
    accepted: pick("accepted"),
    rejected: pick("rejected"),
    codeChangeRequests: state.comments
      .filter((c) => c.status === "open" && c.role !== "agent" && c.intent !== "question")
      .map((c) => ({ path: c.path, lineNumber: c.lineNumber, side: c.side, body: c.body })),
    uiAnnotations: uiAnnotationsForAgent(
      state.annotations ?? [],
      state.root,
      shotDir(artifacts.sessionDir),
    ),
    uiTarget: state.ui?.target,
    overallNote: note || undefined,
    stagedFiles: state.stagedFiles,
    approvedFiles: computeApprovedFiles(state),
    topics: topicsResult(state),
    topicChangeRequests: topicChangeRequests(state),
    openQuestions: computeOpenQuestions(state),
    artifacts,
  };
}
