import { execFile } from "node:child_process";
import crypto from "node:crypto";
import { promises as fs } from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

import { resolveEditorCommand } from "./editor.js";
import {
  blobOid,
  changeBlockContent,
  getCheckedOutBranch,
  getProjectName,
  git,
  gitBytes,
  listProjectTree,
  pendingChange,
  spliceLines,
  stagedChange,
  worktreeAnchor,
  writeBlob,
} from "./git.js";
import { validateGuide } from "./guide.js";
import { createSerializer } from "./mutex.js";
import { parseUiTarget, startUiProxy, tryListen } from "./proxy.js";
import { carryTopicThreads, replyToTopicThread, topicQuestionPayload } from "./topicthreads.js";
import type { UiProxy } from "./proxy.js";
import {
  addPostedComment,
  anchorTextFor,
  buildReviewResult,
  buildReviewState,
  carryTopicSignOffs,
  hash,
  inPortRange,
  carriesChanges,
  mergeReviewerSave,
  mergeReviewState,
  parsedDiffOf,
  nowIso,
  persistReview,
  portRangeWalk,
  questionPayload,
  readFileContents,
  readGlobalSettings,
  readReviewQueue,
  replyToAnnotation,
  resolveMovedFrom,
  resolveGuide,
  reviewDir,
  reviewerFields,
  roundOf,
  REVIEW_QUEUE_FILE,
  stampTopics,
  stampCoverage,
  topicWarnings,
  syncGitState,
  uiQuestionPayload,
  unvisitedAnnotations,
  writeFileAtomic,
  writeGlobalSettings,
} from "./state.js";
import type { PortRange } from "./state.js";
import type {
  AgentActivity,
  AwaitEvent,
  DeskStatus,
  DiffLine,
  IndexEntry,
  PollPayload,
  QuestionPayload,
  ReviewRead,
  ReviewState,
  SaveAnswer,
  SaveStamp,
  ThreadMessage,
} from "./types.js";
import {
  SHOT_CAP,
  SHOT_KINDS,
  isPng,
  pruneShots,
  readShotName,
  shotDir,
  shotFile,
} from "./uishots.js";

const execFileAsync = promisify(execFile);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DOCS = "Run `galley spec` for the full agent contract.";

// Sent (as "1") by the CLI on agent actions and /api/await-send, the one GET that changes something: whoever parks
// on it takes the agent's next event. An unrelated page can't send it. An <img> or <script> sets no headers,
// and a fetch from another origin that adds one needs a CORS preflight the desk never grants. This
// holds where fetch metadata doesn't reach: browsers send it only to secure contexts, and a
// plain-http `GALLEY_HOST` desk (the devbox) isn't one. It marks CLI provenance, not authentication.
export const AGENT_HEADER = "x-galley-agent";

export type ServerOptions = {
  state: ReviewState;
  // The diff of the review this desk resumed, which a tab left open across the restart is still on
  // (mergeReviewerSave). Absent for a fresh review.
  priorDiff?: Pick<ReviewState, "baseDiffHash" | "changes" | "files" | "stagedChangeKeys">;
  port?: number;
  // GALLEY_PORT_RANGE: when `port` lies inside it, a taken port falls back to the next free one in
  // the range (wrapping) rather than a random one, and the UI proxy's walk stays inside it too.
  portRange?: PortRange;
  // Bind address. Defaults to 127.0.0.1 (loopback-only) — the desk stays local unless explicitly
  // opted into a broader bind (--host / GALLEY_HOST). See resolveBinding for how this shapes the
  // origin guard, the printed URL, and the lock-file URL.
  host?: string;
  // Extra host names (beyond the machine's hostname/bound address) whose authority the origin guard
  // trusts when bound non-loopback — GALLEY_ALLOWED_HOSTS, for exotic names like a MagicDNS FQDN.
  allowedHosts?: string[];
  // Preferred port for the UI proxy (stableUiPort), started once the state has a UI target.
  // Default: a random port.
  uiPort?: number;
  // Open the browser URL once listening (--open). Default: don't — an agent usually starts the
  // desk in the background, so an uninvited tab gets in the way; the reviewer opens the printed URL.
  open?: boolean;
  // Test seam: lets server.test.ts assert the resolved editor invocation without
  // actually launching anything.
  runEditorCommand?: (command: string, args: string[]) => Promise<void>;
  // Test seam: TTL for ephemeral agent activity and recent presence (default 90s).
  statusTtlMs?: number;
  // Auto-exit after this long with no HTTP activity (default 2h; 0 disables). An open
  // tab polls /api/state and a waiting agent holds /api/await-send, so "idle" really
  // means abandoned — no tab, no agent. State is persisted on every save and the desk
  // is idempotent on a stable port, so restarting later restores everything.
  idleTimeoutMs?: number;
  // Test seam: called instead of process.exit(0) when the desk shuts itself down
  // (idle timeout or POST /api/shutdown).
  onShutdown?: (reason: "idle" | "stop") => void;
};

export type ServerHandle = {
  server: http.Server;
  // The URL to open/print — reachable from the reviewer's browser (hostname-based when bound
  // non-loopback). Equals lockUrl for the default loopback bind.
  url: string;
  // The URL the same-machine agent CLI reaches the desk at (recorded in the desk lock) — loopback
  // for a loopback/wildcard bind, the bound address for a specific non-loopback bind.
  lockUrl: string;
};

async function readBytes(req: http.IncomingMessage, limit: number) {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk));
    size += buf.length;
    if (size > limit) throw new Error("Request body too large");
    chunks.push(buf);
  }
  return Buffer.concat(chunks);
}

// 50 MB: pre-0.6.2 tabs post the entire multi-MB ReviewState on /api/send, and a big PR desk
// crosses 5 MB — the old cap made Send fail on exactly the largest reviews (readBody threw
// before the result was built, so no artifact and no event, while slice-only auto-saves kept
// succeeding). The server is localhost-only, so a generous cap is safe.
async function readBody(req: http.IncomingMessage, limit = 50_000_000) {
  return (await readBytes(req, limit)).toString("utf8");
}

function json(res: http.ServerResponse, status: number, body: unknown) {
  res.writeHead(status, { "content-type": "application/json; charset=utf-8" });
  res.end(JSON.stringify(body));
}

function fail(res: http.ServerResponse, status: number, code: string, error: string, fix: string) {
  json(res, status, { error, code, fix, docs: DOCS });
}

// A save or Send that carries changes names the save number they're relative to (types.ts,
// ReviewerDelta): without it the desk can't tell what the tab's copy had, so the body is refused
// rather than read as an old tab's full copy, which it isn't.
function saveNumbered(body: unknown) {
  if (!body || typeof body !== "object" || !carriesChanges(body)) return true;
  return Number.isSafeInteger((body as { base?: unknown }).base);
}
function failUnnumbered(res: http.ServerResponse) {
  fail(
    res,
    400,
    "INVALID_SAVE",
    "A save that carries changes must name the save number they are relative to (base).",
    "Reload the review tab.",
  );
}

// Wrap a bare IPv6 literal in brackets for use as a URL/authority host; leave names and IPv4
// (and already-bracketed literals) untouched. An IPv6 address is the only host that needs it.
function urlHost(host: string): string {
  return host.includes(":") && !host.startsWith("[") ? `[${host}]` : host;
}

// The loopback authorities #51 has always trusted. A non-loopback bind EXTENDS this set (never
// replaces it) so the same-machine agent CLI, which talks to 127.0.0.1 regardless of bind address,
// keeps working.
const LOOPBACK_HOSTS = ["127.0.0.1", "localhost", "[::1]"] as const;
// Host strings that mean "this machine's loopback" (no widening) and "every interface" (a wildcard
// bind has no single address to advertise, so loopback still reaches it).
const LOOPBACK_BINDS = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);
const WILDCARD_BINDS = new Set(["0.0.0.0", "::", "[::]"]);

export type Binding = {
  // The URL a browser (possibly on another device) uses — printed and opened.
  browserHost: string;
  // The URL the same-machine agent CLI reaches the desk at, recorded in the desk lock.
  lockHost: string;
  // The host names whose `name:port` authority the origin guard accepts, beyond the port.
  allowedHosts: string[];
};

// Derive the browser URL host, the lock-file URL host, and the origin-guard authority names from
// the bind address. Pure (hostname + env injected) so it's unit-testable without binding exotic
// addresses. The default (loopback) path adds NOTHING to the loopback authority set and keeps both
// URLs on 127.0.0.1 — byte-for-byte the pre-flag behavior. A wildcard bind (0.0.0.0/::) advertises
// the machine's hostname to the browser but keeps the lock on loopback (still reachable). A specific
// non-loopback bind can't be reached over loopback, so both URLs use that exact address. os.hostname()
// and any GALLEY_ALLOWED_HOSTS (a MagicDNS FQDN differs from the short hostname) widen the guard.
export function resolveBinding(host: string, hostname: string, allowedHostsEnv: string[]): Binding {
  if (LOOPBACK_BINDS.has(host))
    return { browserHost: "127.0.0.1", lockHost: "127.0.0.1", allowedHosts: [...LOOPBACK_HOSTS] };
  const wildcard = WILDCARD_BINDS.has(host);
  const extra = [hostname, ...(wildcard ? [] : [urlHost(host)]), ...allowedHostsEnv].filter(
    Boolean,
  );
  return {
    browserHost: wildcard ? hostname : urlHost(host),
    lockHost: wildcard ? "127.0.0.1" : urlHost(host),
    allowedHosts: [...LOOPBACK_HOSTS, ...extra],
  };
}

// Lock the desk to its own trusted origin. stablePort binds a *deterministic* port, so the origin is
// guessable — without this, any page the reviewer has open in the same browser could POST to the
// state-changing routes (CSRF: /api/reset wipes the review, /api/shutdown kills the desk) or read the
// diff off-machine (the dropped wildcard CORS). The Host check defeats DNS-rebinding — a rebinding
// attack arrives with the attacker's hostname in Host — so only the desk's own authorities pass.
// `allowedHosts` is the loopback set by default (a loopback bind), EXTENDED with the machine's
// hostname / bound address / GALLEY_ALLOWED_HOSTS when bound beyond loopback (see resolveBinding),
// never widened otherwise. The Origin check blocks cross-site POSTs; header-less callers (curl and
// the `galley await`/`comment`/`reload`/`status` CLI, which target 127.0.0.1 and send no Origin) stay
// allowed. Fetch metadata closes what Origin leaves open, since a GET carries no Origin and the
// proxied app knows the desk's origin. The browser marks another page's requests `same-site` (the
// proxy is another port on the same host) or `cross-site`, on every method; the desk tab's own are
// `same-origin`, a typed or opened URL is `none`, and the CLI sends none at all. The one request
// from another site let through is a link followed to the desk page: a top-level navigation, which
// lands on the desk's own page and can't frame it (frame-ancestors). Browsers send fetch metadata
// only to a secure context (loopback counts), so over a plain-http `GALLEY_HOST` bind this check
// is absent, and the GET that matters most is guarded on its own (AGENT_HEADER). Returns false
// once it has answered 403.
function originAllowed(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  port: number,
  allowedHosts: readonly string[],
): boolean {
  const authorities = allowedHosts.map((h) => `${h}:${port}`);
  const host = req.headers.host;
  if (!host || !authorities.includes(host)) {
    fail(
      res,
      403,
      "FORBIDDEN_HOST",
      `Host "${host ?? ""}" is not this desk.`,
      "Reach the desk at its 127.0.0.1 origin.",
    );
    return false;
  }
  const site = req.headers["sec-fetch-site"];
  const openedPage =
    req.method === "GET" &&
    new URL(req.url ?? "/", "http://127.0.0.1").pathname === "/" &&
    req.headers["sec-fetch-mode"] === "navigate" &&
    req.headers["sec-fetch-dest"] === "document";
  if ((site === "same-site" || site === "cross-site") && !openedPage) {
    fail(
      res,
      403,
      "FORBIDDEN_SITE",
      `A ${site} request from another page is not allowed.`,
      "Open the desk's URL directly.",
    );
    return false;
  }
  if (req.method === "POST") {
    const origin = req.headers.origin;
    if (origin && !authorities.some((a) => origin === `http://${a}`)) {
      fail(
        res,
        403,
        "FORBIDDEN_ORIGIN",
        `Cross-site request from origin "${origin}" is not allowed.`,
        "The desk only accepts same-origin requests.",
      );
      return false;
    }
  }
  return true;
}

// Resolve a UI asset against the built location first (__dirname is dist/ in a
// real install), then a dev fallback. Under `pnpm dev` the server runs from
// source via tsx, so __dirname is src/ — the served bundle lives in dist/ and
// the page markup in src/ui/.
async function firstExisting(...candidates: string[]) {
  for (const p of candidates)
    if (
      await fs.stat(p).then(
        () => true,
        () => false,
      )
    )
      return p;
  return candidates[0];
}

// The UI bundle esbuild emits: ui.js and, beside it, the ui.css its stylesheet import produces.
async function uiBundlePath(file: "ui.js" | "ui.css" | "diagrams.js") {
  return firstExisting(path.join(__dirname, file), path.join(process.cwd(), "dist", file));
}

// The bridge bundle the UI proxy injects into every proxied page (dist/bridge.js); null if unbuilt.
async function bridgeJs() {
  const file = await firstExisting(
    path.join(__dirname, "bridge.js"),
    path.join(process.cwd(), "dist", "bridge.js"),
  );
  return fs.readFile(file, "utf8").catch(() => null);
}

async function html() {
  const file = await firstExisting(
    path.join(__dirname, "index.html"),
    path.join(process.cwd(), "src", "ui", "index.html"),
  );
  return fs.readFile(file, "utf8");
}

// Stage (or, with `stage` false, unstage) one change block, rewriting the file's index entry with
// exactly that block's lines in or out (spliceLines). A stage places the block of the reviewed
// working-tree diff off a fresh diff of the file (pendingChange): the index may have moved since
// the review's diff was taken, as blocks staged above this one shift its lines. An unstage finds
// the block among what is staged by its content and place (stagedChange), whatever diff the tab
// keyed it on, and puts HEAD's lines back. "skipped": the index already had it that way. Throws,
// writing nothing, when the file moved on from the block, when a staged block can't be told
// apart in the index, or when the index entry changed meanwhile.
async function moveChangeInIndex(
  state: ReviewState,
  filePath: string,
  change: { stableKey: string; contentHash: string },
  stage: boolean,
): Promise<"applied" | "skipped"> {
  const { root } = state;
  const entry = await readIndexEntry(root, filePath);
  // Only a regular file's lines can be edited one block at a time.
  if (!entry || !/^100(644|755)$/.test(entry.mode))
    throw new Error(`${filePath} is not a regular file in the index`);
  const [index, fresh] = await Promise.all([
    gitBytes(["cat-file", "blob", entry.oid], root),
    git(["diff", "--no-ext-diff", "--", filePath], root),
  ]);
  let next: Buffer | null;
  if (stage) {
    const worktree = await worktreeToStage(root, filePath, index);
    const text = worktree.toString("utf8");
    const place = pendingChange(state.rawDiff, fresh, text, filePath, change.stableKey);
    if (!place) throw new Error(`${filePath} changed since the desk loaded its diff`);
    if (place === "staged") return "skipped";
    next = spliceLines(index, place.at, place.deleted, worktree, place.before, place.added);
  } else {
    // A file new to the index has no HEAD lines to put back, and unstages only as a whole file.
    const head = await gitBytes(["show", `HEAD:${filePath}`], root).catch(() => null);
    if (!head) throw new Error(`${filePath} isn't in HEAD, so it unstages only as a whole file`);
    const cached = await git(["diff", "--cached", "--no-ext-diff", "--", filePath], root);
    const isBlock = (block: DiffLine[]) => hash(changeBlockContent(block)) === change.contentHash;
    // The reviewed diff places the block while it holds it; a reload drops a staged block from it.
    const reviewed = state.changes.some(
      (c) =>
        c.path === filePath &&
        c.stableKey === change.stableKey &&
        c.contentHash === change.contentHash,
    );
    const anchor = worktreeAnchor(reviewed ? state.rawDiff : null, filePath, change.stableKey);
    const found = stagedChange(cached, fresh, filePath, isBlock, anchor);
    if (found === "unstaged") return "skipped";
    if (found === "unlocatable")
      throw new Error(
        `Couldn't find ${filePath}:${change.stableKey} on its own in the index; unstage it with git`,
      );
    const { indexBefore, added, headBefore, deleted } = found;
    next = spliceLines(index, indexBefore, added, head, headBefore, deleted);
  }
  if (!next) throw new Error(`${filePath} doesn't hold the block as the desk's diff has it`);
  if (
    !(await swapIndexEntry(root, filePath, entry, {
      mode: entry.mode,
      oid: await writeBlob(next, root),
    }))
  )
    throw new Error(`${filePath}'s index entry changed while the desk was writing it`);
  return "applied";
}

// The working tree's bytes as `git add` would stage them: line-ending conversion applies (git's own
// hash-object runs the file's clean filters). The exception is automatic conversion (core.autocrlf
// or `text=auto`) of a file whose index blob already has CRLF lines: git leaves those as they are
// rather than normalize a file committed with them. An explicit `text` or `eol` attribute still
// normalizes it.
async function worktreeToStage(root: string, filePath: string, index: Buffer): Promise<Buffer> {
  const attrs = await git(["check-attr", "text", "eol", "--", filePath], root);
  const attr = (name: string) => new RegExp(`: ${name}: (.*)$`, "m").exec(attrs)?.[1];
  const auto =
    attr("text") === "auto" || (attr("text") === "unspecified" && attr("eol") === "unspecified");
  if (auto && index.includes("\r\n")) return fs.readFile(path.join(root, filePath));
  const cleaned = await git(["hash-object", "-w", "--", filePath], root);
  return gitBytes(["cat-file", "blob", cleaned], root);
}

// Replace a path's index entry with `next` only while it is still `prior`: a write since (a
// `git add -p`, say) is left alone rather than undone. Resolves to whether it replaced it.
export async function swapIndexEntry(
  root: string,
  filePath: string,
  prior: { mode: string; oid: string },
  next: { mode: string; oid: string },
): Promise<boolean> {
  const now = await readIndexEntry(root, filePath);
  if (now?.oid !== prior.oid || now.mode !== prior.mode) return false;
  await writeIndexEntry(root, filePath, next);
  return true;
}

// A path's index entry as an unstage found it, so a Reset's Undo puts back exactly what was staged:
// re-adding the working tree would stage edits the reviewer never saw (a staged-mode desk reviews
// the index, not the working tree). undefined: a conflicted path, which Undo can't restore this way.
async function readIndexEntry(root: string, filePath: string): Promise<IndexEntry | undefined> {
  const out = await git(["ls-files", "--stage", "--", filePath], root);
  if (!out) return null;
  const m = /^(\d+) ([0-9a-f]+) 0\t[^\n]*$/.exec(out);
  return m ? { mode: m[1]!, oid: m[2]! } : undefined;
}
async function writeIndexEntry(root: string, filePath: string, entry: IndexEntry) {
  await git(
    entry
      ? ["update-index", "--add", "--cacheinfo", `${entry.mode},${entry.oid},${filePath}`]
      : ["update-index", "--force-remove", "--", filePath],
    root,
  );
}

async function openUrl(url: string) {
  const command =
    process.platform === "darwin" ? "open" : process.platform === "win32" ? "cmd" : "xdg-open";
  const args = process.platform === "win32" ? ["/c", "start", "", url] : [url];
  await execFileAsync(command, args).catch(() => undefined);
}

// Resolve a repo-relative path to an absolute one that provably stays inside the repo
// AFTER symlinks are followed. The plain startsWith check runs on the UNRESOLVED path,
// so an in-repo symlink pointing outside the repo passes it and readFile then follows
// the link off-tree. Mirror state.ts's working-tree read: realpath the target and the
// root, then re-check containment. "missing" (realpath ENOENT) stays distinct from
// "escape" so a route can 404 a nonexistent file while /api/file-contents still serves
// a file whose bytes come from git (deleted / index-only), not the working tree.
async function resolveContained(
  root: string,
  rel: string,
): Promise<{ abs: string } | { error: "escape" | "missing" }> {
  const resolvedRoot = await fs.realpath(root).catch(() => path.resolve(root));
  const abs = path.resolve(resolvedRoot, rel);
  if (abs !== resolvedRoot && !abs.startsWith(resolvedRoot + path.sep)) return { error: "escape" };
  const real = await fs.realpath(abs).catch(() => null);
  if (real === null) return { error: "missing" };
  if (real !== resolvedRoot && !real.startsWith(resolvedRoot + path.sep))
    return { error: "escape" };
  return { abs: real };
}

export async function startServer(options: ServerOptions): Promise<ServerHandle> {
  const { state } = options;
  const host = options.host ?? "127.0.0.1";
  const binding = resolveBinding(host, os.hostname(), options.allowedHosts ?? []);
  // The desk is a living surface: it keeps serving across rounds. `galley await` is a
  // tagged event stream — a "question" (reviewer clicked Ask, wants an answer now) or a
  // "review" (Send). Events hand to a parked waiter, else queue (FIFO) until one arms.
  const eventWaiters: Array<(ev: AwaitEvent) => void> = [];
  type ReviewEvent = Extract<AwaitEvent, { kind: "review" }>;
  // Separate from ReviewState: a result belongs to the agent, never to the polling tabs.
  // The non-.json suffix also keeps loadLatestReview from treating this as a saved review.
  const pendingFile = path.join(await reviewDir(state.root, state.session), REVIEW_QUEUE_FILE);
  let undelivered: ReviewEvent[] = [];
  let lastSendId: string | undefined;
  try {
    const saved = await readReviewQueue(pendingFile);
    if (saved) {
      undelivered = saved.reviews;
      // A finalized review needs only the events. A damaged optional marker cannot erase them.
      if (typeof saved.lastSendId === "string") lastSendId = saved.lastSendId;
    }
  } catch (error) {
    console.error(
      `Galley: could not read undelivered reviews: ${String(error).replace(/[\r\n]+/g, " ")}`,
    );
  }
  const eventQueue: AwaitEvent[] = [...undelivered];
  const writeUndelivered = (reviews: ReviewEvent[], sendId = lastSendId) =>
    writeFileAtomic(pendingFile, JSON.stringify({ reviews, lastSendId: sendId }) + "\n");
  // Hand over first, then retire the durable copy. A crash in between may replay a review,
  // but cannot silently lose it. Share the Send serializer so retirements cannot undo appends.
  const delivered = (ev: AwaitEvent) => {
    if (ev.kind !== "review") return;
    void serialize(async () => {
      const remaining = undelivered.filter((review) => review !== ev);
      await writeUndelivered(remaining);
      undelivered = remaining;
    }).catch((error) => console.error(`Galley: could not retire delivered review: ${error}`));
  };
  const emitEvent = (ev: AwaitEvent) => {
    const waiter = eventWaiters.shift();
    if (waiter) waiter(ev);
    else eventQueue.push(ev);
  };
  // The reviewer's open questions, by message id: a code comment, or a message in an open UI
  // annotation's or topic thread. /api/ask builds each question event from the stored copy.
  const isAsked = (m: ThreadMessage) => m.role !== "agent" && m.intent === "question";
  const codeQuestion = (id: unknown) =>
    state.comments.find((c) => c.id === id && c.status === "open" && isAsked(c));
  const uiQuestion = (annotationId: unknown, id: unknown) => {
    const a = state.annotations?.find((x) => x.id === annotationId && x.status === "open");
    const m = a?.comments.find((x) => x.id === id && isAsked(x));
    return a && m ? { a, m } : undefined;
  };
  const topicQuestion = (threadId: unknown, id: unknown) => {
    const t = state.topicThreads?.find((x) => x.id === threadId && x.status === "open");
    const m = t?.comments.find((x) => x.id === id && isAsked(x));
    return t && m ? { t, m } : undefined;
  };
  // The message each question was asked in. A queued question the reviewer takes back (its message
  // turned into a change request, resolved or deleted by a save or a reset) has nothing left to
  // answer, so it's withdrawn. Only the reviewer's own change withdraws: a reload that drops a
  // thread along with its file leaves its question queued, and it's still delivered. One asked by
  // its path and body alone names no message, and stays.
  const askedIn = new WeakMap<QuestionPayload, string>();
  const stillAsked = (q: QuestionPayload) => {
    const id = askedIn.get(q);
    if (id === undefined) return true;
    if (q.lane === "code") return !!codeQuestion(id);
    return q.lane === "ui" ? !!uiQuestion(q.annotationId, id) : !!topicQuestion(q.id, id);
  };
  // Taken just before the reviewer's change: withdrawQuestions drops the ones it took back.
  const askedQuestions = () =>
    new Set(eventQueue.filter((ev) => ev.kind === "question" && stillAsked(ev.question)));
  const withdrawQuestions = (askedBefore: Set<AwaitEvent>) => {
    for (let i = eventQueue.length - 1; i >= 0; i--) {
      const ev = eventQueue[i];
      if (ev.kind === "question" && askedBefore.has(ev) && !stillAsked(ev.question))
        eventQueue.splice(i, 1);
    }
  };

  // Ephemeral "what the agent is doing now" line (`galley status`). Lives only in
  // this process — never on `state`, which persistReview serializes verbatim.
  // Staleness is checked on read (no timers): a crashed agent's last line must not
  // show as live activity forever.
  const statusTtlMs = options.statusTtlMs ?? 90_000;
  let agentActivity: AgentActivity | null = null;
  // Delivery or a marked CLI action proves recent activity, independently of a status line.
  // A reply clears that line but renews this bounded lease. Never persisted or timer-driven.
  let agentActiveUntil = 0;
  const markAgentActive = () => {
    agentActiveUntil = Date.now() + statusTtlMs;
  };
  const markAgentRequest = (req: http.IncomingMessage) => {
    if (req.headers[AGENT_HEADER] === "1") markAgentActive();
  };
  const liveActivity = () => {
    if (agentActivity && Date.now() - Date.parse(agentActivity.at) > statusTtlMs)
      agentActivity = null;
    return agentActivity;
  };
  // The UI proxy: started lazily once the state has a UI target (at launch, or by POST /api/ui),
  // then kept for the desk's lifetime — `galley ui` only swaps the target it reads per request.
  // A separate listener, so its traffic never touches lastActivity/activeRequests: the app's own
  // polling and live-reload socket must not keep an abandoned desk alive.
  const uiToken = crypto.randomBytes(16).toString("hex");
  let uiProxy: UiProxy | null = null;
  let uiProxyStart: Promise<UiProxy> | null = null;
  const ensureUiProxy = () =>
    (uiProxyStart ??= startUiProxy({
      host,
      port: options.uiPort ?? 0,
      portRange: options.portRange,
      allowedHosts: binding.allowedHosts,
      deskPort: boundPort(),
      token: uiToken,
      target: () => state.ui?.target,
      bridgeJs,
    }).then(
      (proxy) => (uiProxy = proxy),
      (error: unknown) => {
        uiProxyStart = null; // let a later call retry the bind
        throw error;
      },
    ));
  let reloadGeneration = 0;
  let uiRefreshGeneration = 0;
  // The diff before the latest reload or restart that moved it, for saves from a tab still on it.
  // Held in memory only: a tab's verdicts carry from one diff back at most, while its comments,
  // anchored by their lines' text, merge from any older diff (mergeReviewerSave).
  let priorDiff = options.priorDiff;
  // The last diff with blocks, kept while a reload that reverted every edit leaves the desk with
  // none: the next reload carries guide stamps from it (mergeReviewState).
  // Held in memory only: after a restart in that window, every block comes back in Rest.
  let stampSource: Pick<ReviewState, "files" | "changes" | "topics"> | undefined;

  // Whether a `galley await` is parked. Agent replies and status lines carry it too, so the CLI can
  // tell an agent that answered without re-arming that the reviewer's next message has nowhere to go.
  const listening = () => ({ agentListening: eventWaiters.length > 0 });
  const deskStatus = (): DeskStatus => ({
    agentActivity: liveActivity(),
    ...listening(),
    agentRecentlyActive: Date.now() < agentActiveUntil,
    queuedQuestions: eventQueue.filter((e) => e.kind === "question").length,
    queuedReviews: eventQueue.filter((e) => e.kind === "review").length,
    uiProxy: uiProxy ? { port: uiProxy.port, token: uiToken } : null,
    reloadGeneration,
    uiRefreshGeneration,
  });
  // The desk as a tab that has adopted its latest status stamps its saves (types.ts, SaveStamp).
  const saveStamp = (): SaveStamp => ({ token: uiProxy ? uiToken : null, reloadGeneration });

  // Desk lifecycle: without this, an abandoned desk (tab closed, agent gone) serves
  // forever and desks accumulate across repos/sessions. Any request marks activity;
  // an in-flight request (the await-send long-poll especially) pins the desk alive
  // via activeRequests, so only a desk nobody is connected to can idle out.
  const shutdown =
    options.onShutdown ??
    ((reason: "idle" | "stop") => {
      console.error(
        reason === "idle"
          ? `Desk idle — shutting down. Restart with: galley --session ${state.session}`
          : "Desk stopped via galley stop.",
      );
      process.exit(0);
    });
  const idleMs = options.idleTimeoutMs ?? 2 * 60 * 60 * 1000;
  let lastActivity = Date.now();
  let activeRequests = 0;
  let idleTimer: NodeJS.Timeout | undefined;
  if (idleMs > 0) {
    // Check often enough that tests can use tiny timeouts, rarely enough to be free.
    idleTimer = setInterval(
      () => {
        if (activeRequests === 0 && Date.now() - lastActivity >= idleMs) {
          clearInterval(idleTimer); // one-shot: never re-fire while shutdown runs
          stop("idle");
        }
      },
      Math.min(60_000, Math.max(idleMs / 4, 10)),
    );
    idleTimer.unref();
  }

  // Serialize every state/git-index-mutating route through one promise-chain mutex. Both
  // /api/send and /api/reload walk `state` across several awaits (send: mergeReviewerSave →
  // syncGitState → persistReview → buildReviewResult; reload: buildReviewState → mergeReviewState
  // → Object.assign(state) → syncGitState → persistReview). With no mutual exclusion a reload's
  // Object.assign landing mid-send emits a ReviewResult (and persists a file) stitched from two
  // snapshots — a baseDiffHash that no longer agrees with the decisions/changes beside it, or a
  // reviewer save silently overwritten by a reload built from a pre-save snapshot. This is the
  // exact window the two-actor design opens (an agent calls `galley reload` while the reviewer
  // hits Send). Read-only routes (/api/state, /api/poll, /api/file*, /api/tree) stay OUTSIDE the
  // queue, and the /api/await-send long-poll MUST stay out — it parks for the length of a round,
  // so serializing it would wedge every mutation behind a waiter that only a mutation releases.
  // A rejected fn settles the chain without poisoning it (chain swallows the error), while the
  // caller still sees the rejection and the outer handler turns it into a 500. (createSerializer
  // is unit-tested in mutex.test.ts; the ordering/non-poisoning guarantees live there.)
  const serialize = createSerializer();
  // An orderly stop (`galley stop`, the idle timer) first lets every write queued before it land:
  // a delivered review's retirement above all, or a restart hands the agent a review it already
  // has. Only a kill skips it, and a crash's replay is what the contract allows (spec.ts).
  const stop = (reason: "idle" | "stop") =>
    void serialize(async () => {}).then(() => shutdown(reason));

  // Screenshots belong to their annotation: once a save or Send has dropped it, its files go too.
  const pruneScreenshots = (sessionDir: string) =>
    pruneShots(shotDir(sessionDir), new Set((state.annotations ?? []).map((a) => a.id)));

  // server.address() is populated once listening — always true by the time requests arrive.
  const boundPort = () => {
    const bound = server.address();
    return typeof bound === "object" && bound ? bound.port : 0;
  };

  const server = http.createServer(async (req, res) => {
    lastActivity = Date.now();
    activeRequests++;
    res.on("close", () => {
      activeRequests--;
      lastActivity = Date.now();
    });
    try {
      // No page may frame the desk (the proxied app included) and dress it up to steer the
      // reviewer's clicks. Set on every response: it only matters on the HTML, and is inert elsewhere.
      res.setHeader("x-frame-options", "DENY");
      res.setHeader("content-security-policy", "frame-ancestors 'none'");
      // Guard every route (current and future) before dispatch: the desk answers only its own
      // loopback origin.
      if (!originAllowed(req, res, boundPort(), binding.allowedHosts)) return;
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      if (req.method === "GET" && url.pathname === "/") {
        res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
        res.end(await html());
        return;
      }
      if (req.method === "GET" && ["/ui.js", "/ui.css", "/diagrams.js"].includes(url.pathname)) {
        const name = url.pathname.slice(1) as "ui.js" | "ui.css" | "diagrams.js";
        const file = await uiBundlePath(name);
        const stat = await fs.stat(file).catch(() => null);
        const etag = stat ? `"${stat.size}-${Math.round(stat.mtimeMs)}"` : "";
        if (etag && req.headers["if-none-match"] === etag) {
          res.writeHead(304);
          res.end();
          return;
        }
        const body = await fs.readFile(file, "utf8").catch(() => "");
        res.writeHead(200, {
          "content-type": `${name === "ui.css" ? "text/css" : "text/javascript"}; charset=utf-8`,
          ...(etag ? { etag, "cache-control": "no-cache" } : {}),
        });
        res.end(body);
        return;
      }
      if (req.method === "GET" && url.pathname === "/favicon.ico") {
        res.writeHead(204);
        res.end();
        return;
      }
      if (req.method === "GET" && url.pathname === "/api/poll") {
        // The tab's 1.5s heartbeat. Deliberately tiny and git-free: the full ReviewState
        // carries the contents of every file in the diff (>100 MB on a big monorepo PR),
        // and re-serializing it every tick pegged both the desk process and the tab.
        // Ship only what pollState diffs — hash, guide, comments, the names the title shows,
        // liveness, the save number; the tab fetches /api/state exactly once per baseDiffHash
        // change, and /api/review when another tab's save moved the number.
        const poll: PollPayload = {
          baseDiffHash: state.baseDiffHash,
          guide: state.guide,
          comments: state.comments,
          ui: state.ui,
          annotations: state.annotations,
          topicThreads: state.topicThreads,
          topicRevision: state.topicRevision,
          sentTopicsRound: state.sentTopics?.round,
          project: state.project,
          branch: state.branch,
          round: state.round,
          saveNumber: state.saveNumber ?? 0,
        };
        return json(res, 200, { ...poll, ...deskStatus() });
      }
      if (req.method === "GET" && url.pathname === "/api/review") {
        // What an idle tab takes when another tab saved: reviewer-owned fields and topic warnings,
        // git-free like the poll. A save applies its changes and raises the number with
        // no I/O between, so a read here never sees one without the other.
        const read: ReviewRead = {
          saveNumber: state.saveNumber ?? 0,
          baseDiffHash: state.baseDiffHash,
          review: reviewerFields(state),
          topicWarnings: topicWarnings(state),
        };
        return json(res, 200, read);
      }
      if (req.method === "GET" && url.pathname === "/api/state") {
        await syncGitState(state);
        return json(res, 200, { ...state, ...deskStatus() });
      }
      if (req.method === "POST" && url.pathname === "/api/shutdown") {
        // `galley stop`: exit after the response flushes so the caller gets its ack.
        // The process exit handler removes the desk lock.
        res.on("finish", () => stop("stop"));
        return json(res, 200, { ok: true, stopping: true });
      }
      // Display preferences, stored globally in ~/.galley/settings.json — the desk's
      // random port makes browser localStorage (per-origin) useless for them.
      if (req.method === "GET" && url.pathname === "/api/settings")
        return json(res, 200, await readGlobalSettings());
      if (req.method === "POST" && url.pathname === "/api/settings") {
        await writeGlobalSettings(JSON.parse(await readBody(req)));
        return json(res, 200, { ok: true });
      }
      if (req.method === "GET" && url.pathname === "/api/tree") {
        await syncGitState(state);
        return json(res, 200, { files: await listProjectTree(state.root) });
      }
      if (req.method === "GET" && url.pathname === "/api/file") {
        // Read an arbitrary repo file (for previewing/commenting on unchanged files).
        const rel = url.searchParams.get("path") || "";
        const resolved = await resolveContained(state.root, rel);
        if ("error" in resolved && resolved.error === "escape")
          return fail(res, 400, "BAD_PATH", "Path escapes the repo.", "Use a repo-relative path.");
        const contents =
          "abs" in resolved ? await fs.readFile(resolved.abs, "utf8").catch(() => null) : null;
        if (contents === null)
          return fail(
            res,
            404,
            "NOT_FOUND",
            `Cannot read "${rel}".`,
            "Check the path is a readable text file in the repo.",
          );
        return json(res, 200, { path: rel, contents });
      }
      if (req.method === "GET" && url.pathname === "/api/file-contents") {
        // One reviewed file's old/new contents, fetched on demand so the full contents never
        // have to ride /api/state. Same strict path boundary as /api/file (repo-relative, no
        // escapes). Resolves from git/the working tree via readFileContents — not the embedded copies.
        const rel = url.searchParams.get("path") || "";
        const resolved = await resolveContained(state.root, rel);
        // Only an ESCAPE is fatal here: a "missing" working-tree file is legitimate because the
        // old/new bytes may come from git (a deleted or index-only file has no working-tree path).
        if ("error" in resolved && resolved.error === "escape")
          return fail(res, 400, "BAD_PATH", "Path escapes the repo.", "Use a repo-relative path.");
        const file = state.files.find((f) => f.path === rel);
        if (!file)
          return fail(
            res,
            404,
            "NOT_FOUND",
            `"${rel}" is not part of this review.`,
            "Reload the desk (GET /api/state) if the diff changed.",
          );
        try {
          const { oldContents, newContents } = await readFileContents(state, file);
          // newOid is the file-level staleness key (the new-side blob OID); oldOid is hashed locally
          // from the resolved old side. Carried for a future client cache — the tab ignores them now.
          return json(res, 200, {
            path: rel,
            oldContents,
            newContents,
            oldOid: blobOid(oldContents),
            newOid: file.contentHash || blobOid(newContents),
          });
        } catch (error) {
          // A git object that can't be read (e.g. rewritten/dropped by a rebase mid-session).
          return fail(
            res,
            404,
            "NOT_FOUND",
            `Could not read contents for "${rel}": ${error instanceof Error ? error.message : String(error)}`,
            "The desk may be stale after a rebase — reload it (GET /api/state).",
          );
        }
      }
      if (req.method === "POST" && url.pathname === "/api/open-editor") {
        const body = JSON.parse(await readBody(req)) as { path?: unknown; lineNumber?: number };
        // The path can come from the app page (a UI annotation's source), and it is handed to a
        // local process: it must be repo-relative and name a file that exists inside the repo
        // once symlinks are followed.
        const rel = typeof body.path === "string" ? body.path : "";
        const resolved =
          rel && !path.isAbsolute(rel)
            ? await resolveContained(state.root, rel)
            : { error: "escape" as const };
        if ("error" in resolved && resolved.error === "escape")
          return fail(res, 400, "BAD_PATH", "Path escapes the repo.", "Use a repo-relative path.");
        const abs = "abs" in resolved ? resolved.abs : null;
        const isFile =
          !!abs &&
          (await fs.stat(abs).then(
            (s) => s.isFile(),
            () => false,
          ));
        if (!abs || !isFile)
          return fail(
            res,
            404,
            "NOT_FOUND",
            `"${rel}" is not a file in the repo.`,
            "Open a file that exists in the working tree.",
          );
        // The editor command is a reviewer/machine preference, so it lives in the global
        // ~/.galley/settings.json with the rest of them (deliberately not per-repo).
        const prefs = (await readGlobalSettings()) as { settings?: { editorCommand?: unknown } };
        let cmd;
        try {
          cmd = resolveEditorCommand(String(prefs.settings?.editorCommand ?? ""), {
            repo: path.resolve(state.root),
            file: abs,
            line: body.lineNumber,
          });
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          if (message.includes("File path"))
            return fail(res, 400, "BAD_PATH", message, "Open the file from your editor instead.");
          const code = message.includes("not allowed")
            ? "EDITOR_NOT_ALLOWED"
            : "BAD_EDITOR_COMMAND";
          return fail(res, 422, code, message, "Update the editor command in Settings.");
        }
        try {
          if (options.runEditorCommand) await options.runEditorCommand(cmd.command, cmd.args);
          else await execFileAsync(cmd.command, cmd.args, { timeout: 5000 });
        } catch (error) {
          return fail(
            res,
            500,
            "EDITOR_FAILED",
            error instanceof Error ? error.message : String(error),
            "Check the editor command in Settings and try again.",
          );
        }
        return json(res, 200, { ok: true });
      }
      if (req.method === "POST" && url.pathname === "/api/save") {
        // Merge only the reviewer's changes (or an old tab's full copy of the reviewer-owned
        // slice); the diff, file contents, changes, and desk metadata stay authoritative here.
        // A stale open tab still posting the old full-state body keeps working (extra fields
        // ignored).
        return await serialize(async () => {
          const body: unknown = JSON.parse(await readBody(req));
          if (!saveNumbered(body)) return failUnnumbered(res);
          const asked = askedQuestions();
          const { unplaced, saveNumber, merged } = await mergeReviewerSave(
            state,
            body,
            saveStamp(),
            priorDiff,
          );
          withdrawQuestions(asked);
          const file = await persistReview(state);
          await pruneScreenshots(path.dirname(file));
          const answer: SaveAnswer = {
            ok: true,
            file,
            saveNumber,
            topicWarnings: topicWarnings(state),
          };
          if (unplaced) answer.unplaced = true;
          if (merged) answer.merged = merged;
          return json(res, 200, answer);
        });
      }
      if (req.method === "POST" && url.pathname === "/api/send") {
        return await serialize(async () => {
          const body = JSON.parse(await readBody(req));
          // A reload and Send share this lock. Refuse an old receipt before merging any
          // review edits, pruning screenshots or writing either Send artifact.
          if (
            body.confirmedTopicRevision !== undefined &&
            body.confirmedTopicRevision !== (state.topicRevision ?? null)
          )
            return fail(
              res,
              409,
              "STALE_TOPIC_SEND",
              "The topics changed after this Send receipt opened.",
              "Review the updated topics and confirm Send again.",
            );
          // overallNote is an ephemeral, per-Send instruction threaded straight into the result —
          // mergeReviewerSave never copies it onto `state`, so it is never persisted.
          const overallNote = typeof body.overallNote === "string" ? body.overallNote.trim() : "";
          // Merge only the reviewer's work (same contract as /api/save): the UI posts its changes
          // with the note (types.ts, SendBody), and a stale open tab still posting the old full
          // ReviewState keeps working because everything else in the body is ignored.
          if (!saveNumbered(body)) return failUnnumbered(res);
          const { unplaced, saveNumber, merged } = await mergeReviewerSave(
            state,
            body,
            saveStamp(),
            priorDiff,
          );
          await syncGitState(state);
          const sessionDir = await reviewDir(state.root, state.session);
          await pruneScreenshots(sessionDir);
          const resultJson = path.join(sessionDir, `${state.id}-result.json`);
          const payload = buildReviewResult(state, { resultJson, sessionDir }, overallNote);
          const round = roundOf(state);
          const topics = (state.guide?.stages ?? [])
            .flatMap((stage) => stage.groups)
            .flatMap((group) => group.topics)
            .map(({ id, title, body }) => [id, { title, body }] as const);
          const send = {
            id: crypto.randomUUID(),
            round: round + 1,
            sentTopics: topics.length ? { round, topics: Object.fromEntries(topics) } : undefined,
          };
          const event: ReviewEvent = { kind: "review", result: payload };
          const pending = [...undelivered, event];
          // Stage the next round and snapshot in the saved review. The queue write commits
          // both, so a failed Send needs no rollback write and cannot publish either to tabs.
          await persistReview(state, send);
          await fs.writeFile(resultJson, JSON.stringify(payload, null, 2) + "\n", "utf8");
          await writeUndelivered(pending, send.id);
          lastSendId = send.id;
          state.round = send.round;
          state.sentTopics = send.sentTopics;
          undelivered = pending;
          // The review goes to the agent once the tab's answer is over, written or not: a tab
          // that closed, dropped or gave up before it never sees "finish", only "close", and
          // "close" has already passed when the tab left while the desk was still working.
          let handed = false;
          const handOver = () => {
            if (handed) return;
            handed = true;
            // Drop any still-queued questions: the review supersedes them (their unanswered ones
            // ride out in result.openQuestions), so stale question events never dribble in after
            // the round lands. This is also the invariant the await-send batch drain relies on.
            for (let i = eventQueue.length - 1; i >= 0; i--)
              if (eventQueue[i].kind === "question") eventQueue.splice(i, 1);
            emitEvent(event);
          };
          res.once("close", handOver);
          const answer: SaveAnswer = {
            ok: true,
            sent: true,
            resultJson,
            saveNumber,
            round: state.round,
            topicWarnings: topicWarnings(state),
          };
          if (unplaced) answer.unplaced = true;
          if (merged) answer.merged = merged;
          json(res, 200, answer);
          if (res.closed) handOver();
          return;
        });
      }
      if (req.method === "POST" && url.pathname === "/api/ask") {
        // Reviewer clicked Ask: push a question to the agent now (out of band from Send).
        const b = JSON.parse(await readBody(req)) as {
          id?: string;
          path?: string;
          lineNumber?: number;
          side?: string;
          body?: string;
          annotationId?: string;
          topicThreadId?: string;
          messageId?: string;
        };
        let question: QuestionPayload;
        let asked: string | undefined;
        // A question the tab saved first names its message (a code comment, or a UI annotation or a
        // topic thread and a message in it): the event is built from the stored copy, as
        // openQuestions is.
        if (b.topicThreadId !== undefined) {
          const found = topicQuestion(b.topicThreadId, b.messageId);
          if (!found)
            return fail(
              res,
              404,
              "NOT_FOUND",
              `No question "${b.messageId}" in topic thread "${b.topicThreadId}" in this review.`,
              "Save the thread before asking.",
            );
          question = topicQuestionPayload(state, found.t, found.m);
          asked = found.m.id;
        } else if (b.annotationId !== undefined) {
          const found = uiQuestion(b.annotationId, b.messageId);
          if (!found)
            return fail(
              res,
              404,
              "NOT_FOUND",
              `No question "${b.messageId}" on annotation "${b.annotationId}" in this review.`,
              "Save the annotation before asking.",
            );
          question = uiQuestionPayload(state, found.a, found.m);
          asked = found.m.id;
        } else if (b.id !== undefined) {
          const c = codeQuestion(b.id);
          if (!c)
            return fail(
              res,
              404,
              "NOT_FOUND",
              `No question "${b.id}" in this review.`,
              "Save the comment before asking.",
            );
          question = questionPayload(state, c);
          asked = c.id;
        } else {
          const text = (b.body ?? "").trim();
          if (!b.path || !text)
            return fail(
              res,
              422,
              "INVALID_QUESTION",
              "ask requires path and body",
              "Send { path, lineNumber, side, body } as JSON.",
            );
          question = questionPayload(state, {
            path: b.path,
            lineNumber: Number(b.lineNumber ?? 1),
            side: b.side === "deletions" ? "deletions" : "additions",
            body: text,
          });
        }
        if (asked !== undefined) {
          // Asked again while its question is still queued (turned into a change request and back
          // before the save in between landed): this ask replaces the queued one.
          for (let i = eventQueue.length - 1; i >= 0; i--) {
            const ev = eventQueue[i];
            if (ev.kind === "question" && askedIn.get(ev.question) === asked)
              eventQueue.splice(i, 1);
          }
          askedIn.set(question, asked);
        }
        // Bake the singular into a one-element `questions` here so a question handed straight
        // to a parked waiter already carries the array — batching only has to merge on drain.
        emitEvent({ kind: "question", question, questions: [question] });
        return json(res, 200, { ok: true });
      }
      if (req.method === "GET" && url.pathname === "/api/await-send") {
        if (req.headers[AGENT_HEADER] !== "1")
          return fail(
            res,
            403,
            "AGENT_ONLY",
            "Only the galley CLI can wait on the desk's events.",
            "Run `galley await`.",
          );
        // Long-poll the tagged event stream: resolves with the next queued event
        // ({kind:"question"|"review"}). Lets the agent learn of questions and Sends
        // without the desk process exiting.
        // When the head is a question, drain ALL queued questions into one event (the reviewer
        // can fire several before the agent returns) — singular `question` is the oldest,
        // `questions` holds them in arrival order. Safe because a Send flushes every queued
        // question before enqueuing its review (see /api/send), so a review can never sit
        // between two queued questions; draining all questions can't skip past a review.
        if (eventQueue[0]?.kind === "question") {
          const batched: QuestionPayload[] = [];
          for (let i = eventQueue.length - 1; i >= 0; i--) {
            const ev = eventQueue[i];
            if (ev.kind === "question") {
              batched.unshift(...ev.questions);
              eventQueue.splice(i, 1);
            }
          }
          markAgentActive();
          return json(res, 200, { kind: "question", question: batched[0], questions: batched });
        }
        const queued = eventQueue.shift();
        if (queued) {
          markAgentActive();
          json(res, 200, queued);
          delivered(queued);
          return;
        }
        let settled = false;
        const waiter = (ev: AwaitEvent) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          markAgentActive();
          json(res, 200, ev);
          delivered(ev);
        };
        const drop = () => {
          const i = eventWaiters.indexOf(waiter);
          if (i >= 0) eventWaiters.splice(i, 1);
        };
        // Bounded long-poll for harnesses that pass --timeout; otherwise hold for an hour.
        const timeoutSec = Number(url.searchParams.get("timeout"));
        const holdMs =
          Number.isFinite(timeoutSec) && timeoutSec > 0 ? timeoutSec * 1000 : 60 * 60 * 1000;
        const timer = setTimeout(() => {
          if (settled) return;
          settled = true;
          drop();
          res.writeHead(204);
          res.end();
        }, holdMs);
        req.on("close", () => {
          if (!settled) {
            settled = true;
            clearTimeout(timer);
            drop();
          }
        });
        eventWaiters.push(waiter);
        return;
      }
      if (req.method === "POST" && url.pathname === "/api/reload") {
        // Re-diff and fold it into the live state so the open desk reflects the
        // agent's edits without a restart. Rebuilds using the stored mode params.
        // An optional { guide } in the body swaps the attached guide in the same
        // round-trip — the multi-round path: regenerate the guide, reload, same tab.
        return await serialize(async () => {
          let newGuide: unknown;
          let refreshUi: unknown;
          try {
            const raw = await readBody(req);
            const body = raw ? (JSON.parse(raw) as { guide?: unknown; refreshUi?: unknown }) : {};
            newGuide = body?.guide;
            refreshUi = body?.refreshUi;
          } catch {
            newGuide = undefined; // tolerate empty/non-JSON bodies (legacy callers)
          }
          if (refreshUi !== undefined && typeof refreshUi !== "boolean")
            return fail(
              res,
              422,
              "INVALID_REFRESH_UI",
              "refreshUi must be a boolean.",
              "Use `galley reload --refresh-ui` for immediate UI iteration.",
            );
          let validatedGuide;
          if (newGuide !== undefined) {
            const result = validateGuide(newGuide);
            if (!result.ok)
              return fail(
                res,
                422,
                "INVALID_GUIDE",
                `Invalid guide: ${result.reason}.`,
                "Run `galley spec` for the guided-review schema.",
              );
            validatedGuide = result.guide;
          }
          markAgentRequest(req);
          if (state.changes.length)
            stampSource = { files: state.files, changes: state.changes, topics: state.topics };
          const base = await buildReviewState(state.root, {
            mode: state.mode,
            session: state.session,
            staged: state.staged,
            path: state.mode === "file" ? state.target : undefined,
            target: state.mode === "pr" ? state.target : undefined,
            base: state.mode === "pr" ? state.base : undefined,
          });
          if (!base) {
            const saved = {
              topics: state.topics,
              topicRevision: state.topicRevision,
              guide: state.guide,
              settledTopics: state.settledTopics,
            };
            state.files = [];
            state.changes = [];
            state.rawDiff = "";
            state.baseDiffHash = hash("");
            state.annotations = unvisitedAnnotations(state.annotations);
            if (state.guide?.stages) {
              stampTopics(state);
              stampCoverage(state, state.guide);
              carryTopicSignOffs(state, saved);
            }
            // No rebuild to take them from, but the agent may have switched branches.
            [state.project, state.branch] = await Promise.all([
              getProjectName(state.root),
              getCheckedOutBranch(state.root),
            ]);
            await persistReview(state);
            reloadGeneration++;
            if (refreshUi) uiRefreshGeneration++;
            return json(res, 200, { ok: true, empty: true, baseDiffHash: state.baseDiffHash });
          }
          // Guide-declared moves (movedFrom) must merge into `base` BEFORE reconciliation, so a
          // merged pair's distinct paths drive mergeReviewState's rename migration (issue 01). A new
          // guide is strict (reject the reload naming the entry, desk untouched — nothing committed
          // yet); a carried-forward guide is lenient (an unresolvable move drops to delete+add).
          const moveGuide = validatedGuide ?? state.guide;
          if (moveGuide) {
            const moved = resolveMovedFrom(base, moveGuide, { strict: !!validatedGuide });
            if (!moved.ok)
              return fail(
                res,
                422,
                "INVALID_GUIDE",
                `Invalid guide: ${moved.reason}.`,
                "Run `galley spec` for the guided-review schema.",
              );
          }
          // The merge carries the old guide forward, and its part and skim stamps by content
          // (carryGuideStamps) — from the last diff with blocks when this desk has none. A
          // provided guide replaces it, stamped against the just-rebuilt diff so it isn't born
          // stale. Resolve skim + part spans and reject a bad NEW guide (strict) BEFORE committing
          // the merge onto the live state, so a rejected reload leaves the desk untouched.
          const merged = await mergeReviewState(
            base,
            state,
            state.changes.length || !stampSource
              ? undefined
              : { ...stampSource, stagedChangeKeys: state.stagedChangeKeys },
          );
          // merged.rawDiff shares identity with base.rawDiff, so the parse seeded on `base` (via
          // buildReviewState) is the one resolveGuide needs — pass it so the reload parses once (06).
          const parsed = parsedDiffOf(base);
          if (validatedGuide) {
            merged.guide = { ...validatedGuide, baseDiffHash: merged.baseDiffHash };
            const resolved = resolveGuide(merged, merged.guide, parsed);
            if (!resolved.ok)
              return fail(
                res,
                422,
                "INVALID_GUIDE",
                `Invalid guide: ${resolved.reason}.`,
                "Run `galley spec` for the guided-review schema.",
              );
            // Topic sign-offs are judged by this guide's stamps, not the old guide's, and topic
            // threads follow their parts onto it.
            carryTopicSignOffs(merged, state);
            carryTopicThreads(merged);
            // The carry source's stamps index the old guide's entries: never carry them under this one.
            stampSource = undefined;
          }
          if (merged.baseDiffHash !== state.baseDiffHash)
            priorDiff = {
              baseDiffHash: state.baseDiffHash,
              changes: state.changes,
              files: state.files,
              stagedChangeKeys: state.stagedChangeKeys,
            };
          Object.assign(state, merged, { topics: merged.topics });
          await syncGitState(state);
          await persistReview(state);
          reloadGeneration++;
          if (refreshUi) uiRefreshGeneration++;
          return json(res, 200, { ok: true, empty: false, baseDiffHash: state.baseDiffHash });
        });
      }
      if (req.method === "POST" && url.pathname === "/api/ui") {
        // `galley ui <url>` on a live desk: set or replace the UI target. The open tab picks it up
        // from the poll and reloads its UI view; the proxy starts on first use and then just reads
        // the new target per request.
        return await serialize(async () => {
          const body = JSON.parse(await readBody(req)) as { target?: unknown };
          const parsed = parseUiTarget(typeof body.target === "string" ? body.target : "");
          if (!parsed.ok)
            return fail(
              res,
              422,
              "INVALID_UI_TARGET",
              `Invalid UI target: ${parsed.reason}.`,
              "Pass the running dev server's loopback http:// URL, e.g. http://localhost:3000.",
            );
          state.ui = { target: parsed.url };
          await persistReview(state);
          const proxy = await ensureUiProxy();
          return json(res, 200, { ok: true, target: parsed.url, proxyPort: proxy.port });
        });
      }
      if (req.method === "POST" && url.pathname === "/api/ui-shot") {
        // One of a UI annotation's screenshots (?kind=crop|viewport), as the PNG the bridge
        // rendered: the tab uploads it once the annotation's save has landed. It's stored as a file
        // beside the review, never in the state, and the upload that completes the pair marks the
        // annotation (UiAnnotationRecord.screenshots).
        const name = readShotName(url.searchParams.get("annotation"), url.searchParams.get("kind"));
        if (!name)
          return fail(
            res,
            400,
            "BAD_SCREENSHOT",
            "A screenshot needs an annotation id and a kind (crop or viewport).",
            "POST /api/ui-shot?annotation=<id>&kind=crop|viewport with the PNG as the body.",
          );
        // A refused image leaves its annotation without screenshots, so the other one goes too if
        // it was stored: nothing would ever complete the pair, or delete it before the annotation.
        const refuse = (status: number, code: string, error: string, fix: string) =>
          serialize(async () => {
            if (!state.annotations?.find((x) => x.id === name.id)?.screenshots) {
              const dir = shotDir(await reviewDir(state.root, state.session));
              await Promise.all(
                SHOT_KINDS.map((kind) => fs.rm(shotFile(dir, name.id, kind), { force: true })),
              );
            }
            fail(res, status, code, error, fix);
          });
        const tooLarge = () =>
          refuse(
            413,
            "SCREENSHOT_TOO_LARGE",
            `A screenshot is capped at ${SHOT_CAP / 1024 / 1024} MB.`,
            "Capture a smaller viewport.",
          );
        // A declared length over the cap is refused before a byte is read.
        if (Number(req.headers["content-length"]) > SHOT_CAP) return await tooLarge();
        let bytes: Buffer;
        try {
          bytes = await readBytes(req, SHOT_CAP);
        } catch {
          return await tooLarge();
        }
        if (!isPng(bytes))
          return await refuse(
            415,
            "NOT_PNG",
            "A screenshot must be a PNG.",
            "Upload the PNG the bridge rendered.",
          );
        return await serialize(async () => {
          const a = state.annotations?.find((x) => x.id === name.id);
          if (!a)
            return fail(
              res,
              404,
              "NOT_FOUND",
              `No annotation "${name.id}" in this review.`,
              "Save the annotation before uploading its screenshots.",
            );
          const dir = shotDir(await reviewDir(state.root, state.session));
          await fs.mkdir(dir, { recursive: true });
          await writeFileAtomic(shotFile(dir, name.id, name.kind), bytes);
          const stored = await Promise.all(
            SHOT_KINDS.map((kind) =>
              fs.stat(shotFile(dir, name.id, kind)).then(
                () => true,
                () => false,
              ),
            ),
          );
          if (!a.screenshots && stored.every(Boolean)) {
            a.screenshots = true;
            await persistReview(state);
          }
          return json(res, 200, { ok: true, screenshots: !!a.screenshots });
        });
      }
      if (req.method === "GET" && url.pathname === "/api/ui-shot") {
        // A stored screenshot, for the desk's enlarged view: only a file inside the session's
        // ui-shots/ once symlinks are followed.
        const name = readShotName(url.searchParams.get("annotation"), url.searchParams.get("kind"));
        if (!name)
          return fail(
            res,
            400,
            "BAD_SCREENSHOT",
            "A screenshot needs an annotation id and a kind (crop or viewport).",
            "GET /api/ui-shot?annotation=<id>&kind=crop|viewport.",
          );
        const dir = shotDir(await reviewDir(state.root, state.session));
        const resolved = await resolveContained(
          dir,
          path.basename(shotFile(dir, name.id, name.kind)),
        );
        if ("error" in resolved && resolved.error === "escape")
          return fail(
            res,
            400,
            "BAD_PATH",
            "That screenshot is outside the review's screenshots.",
            "Request a screenshot by annotation id and kind.",
          );
        const png = "abs" in resolved ? await fs.readFile(resolved.abs).catch(() => null) : null;
        if (!png)
          return fail(
            res,
            404,
            "NOT_FOUND",
            `No ${name.kind} screenshot for annotation "${name.id}".`,
            "Its capture may have failed; the annotation stands without screenshots.",
          );
        res.writeHead(200, {
          "content-type": "image/png",
          "cache-control": "no-store",
          "x-content-type-options": "nosniff",
        });
        res.end(png);
        return;
      }
      if (req.method === "POST" && url.pathname === "/api/comment") {
        return await serialize(async () => {
          const body = JSON.parse(await readBody(req)) as {
            path?: string;
            side?: string;
            lineNumber?: number;
            body?: string;
            role?: string;
          };
          const text = (body.body ?? "").trim();
          if (!body.path || !text)
            return fail(
              res,
              422,
              "INVALID_COMMENT",
              "comment requires path and body",
              "Send { path, lineNumber, side, body } as JSON.",
            );
          const now = nowIso();
          const side = body.side === "deletions" ? ("deletions" as const) : ("additions" as const);
          const lineNumber = Number(body.lineNumber ?? 1);
          // Fetch just this file's contents (the state embeds none) to capture the anchor line — works
          // for a file the tab never opened, since the resolver reads git/the working tree directly.
          const file = state.files.find((f) => f.path === body.path);
          const contents = file
            ? await readFileContents(state, file).catch(() => undefined)
            : undefined;
          const comment = {
            id: crypto.randomUUID(),
            path: body.path,
            side,
            lineNumber,
            body: text,
            createdAt: now,
            updatedAt: now,
            status: "open" as const,
            intent: "note" as const,
            role: body.role === "user" ? ("user" as const) : ("agent" as const),
            anchorText: anchorTextFor(contents, side, lineNumber),
          };
          addPostedComment(state, comment);
          // The reply the reviewer was waiting on has landed — the "what I'm doing
          // now" line is obsolete the moment a real agent message exists.
          if (comment.role === "agent") {
            agentActivity = null;
            markAgentRequest(req);
          }
          await persistReview(state);
          return json(res, 200, { ok: true, commentId: comment.id, ...listening() });
        });
      }
      if (req.method === "POST" && url.pathname === "/api/ui-comment") {
        // `galley comment --ui <id>`: the agent's reply in a UI annotation's thread. The tab adds it
        // to its copy on the next poll, and a save from a tab that hasn't yet keeps it
        // (mergeReviewerSave).
        return await serialize(async () => {
          const body = JSON.parse(await readBody(req)) as {
            annotationId?: unknown;
            body?: unknown;
          };
          const id = typeof body.annotationId === "string" ? body.annotationId : "";
          const text = typeof body.body === "string" ? body.body.trim() : "";
          if (!text)
            return fail(
              res,
              422,
              "INVALID_COMMENT",
              "comment --ui requires a body",
              "Send { annotationId, body } as JSON.",
            );
          const reply = replyToAnnotation(state, id, text);
          if (!reply)
            return fail(
              res,
              404,
              "NOT_FOUND",
              `No annotation "${id}" in this review.`,
              "Reply with a question's annotationId, or an id from uiAnnotations[].",
            );
          // As with a code reply: the answer has landed, so the "doing X now" line is obsolete.
          agentActivity = null;
          markAgentRequest(req);
          await persistReview(state);
          return json(res, 200, { ok: true, commentId: reply.id, ...listening() });
        });
      }
      if (req.method === "POST" && url.pathname === "/api/topic-comment") {
        // `galley comment --topic <id>`: the agent's reply in a topic thread. The tab adds it to its
        // copy on the next poll, and a save from a tab that hasn't yet keeps it (takeTopicThread).
        return await serialize(async () => {
          const body = JSON.parse(await readBody(req)) as { threadId?: unknown; body?: unknown };
          const id = typeof body.threadId === "string" ? body.threadId : "";
          const text = typeof body.body === "string" ? body.body.trim() : "";
          if (!text)
            return fail(
              res,
              422,
              "INVALID_COMMENT",
              "comment --topic requires a body",
              "Send { threadId, body } as JSON.",
            );
          const reply = replyToTopicThread(state, id, text, nowIso());
          if (!reply)
            return fail(
              res,
              404,
              "NOT_FOUND",
              `No topic thread "${id}" in this review.`,
              "Reply with a topic question's id, or an id from topicChangeRequests[].",
            );
          // As with a code reply: the answer has landed, so the "doing X now" line is obsolete.
          agentActivity = null;
          markAgentRequest(req);
          await persistReview(state);
          return json(res, 200, { ok: true, commentId: reply.id, ...listening() });
        });
      }
      if (req.method === "POST" && url.pathname === "/api/status") {
        // Ephemeral agent activity (`galley status`): a one-line "what I'm doing
        // now" while the agent works on a question or review. Never persisted.
        const body = JSON.parse(await readBody(req)) as { body?: string };
        const text = (body.body ?? "").trim().slice(0, 200);
        if (!text)
          return fail(
            res,
            422,
            "INVALID_STATUS",
            "status requires a non-empty body",
            'Send { body: "what you are doing" } as JSON.',
          );
        agentActivity = { body: text, at: nowIso() };
        markAgentRequest(req);
        return json(res, 200, { ok: true, ...listening() });
      }
      if (req.method === "POST" && url.pathname === "/api/reset") {
        return await serialize(async () => {
          // Unstage everything the review touched in one spawn — `git restore --staged` takes many
          // pathspecs, so we don't fork per file. PR mode has no working-tree index to restore
          // (staging is disabled there), so skip the git work entirely and only clear review state.
          if (state.mode !== "pr" && state.files.length) {
            const paths = state.files.map((file) => file.path);
            await git(["restore", "--staged", "--", ...paths], state.root).catch(async () =>
              git(["reset", "HEAD", "--", ...paths], state.root),
            );
          }
          const asked = askedQuestions();
          state.comments = [];
          state.annotations = [];
          state.topicThreads = [];
          withdrawQuestions(asked);
          state.lastAnnotationNumber = 0;
          state.reviewedFiles = [];
          state.reviewedFileHashes = {};
          state.signedOffBlocks = {};
          state.settledTopics = {};
          state.sentTopics = undefined;
          state.stagedFiles = [];
          state.stagedChangeKeys = [];
          state.decisionFiles = [];
          state.decisions = [];
          state.saveNumber = (state.saveNumber ?? 0) + 1;
          state.changes = state.changes.map((change) => ({
            ...change,
            status: "pending",
            reviewedHash: undefined,
          }));
          const file = await persistReview(state);
          await fs.rm(shotDir(path.dirname(file)), { recursive: true, force: true });
          return json(res, 200, { ok: true, state });
        });
      }
      if (req.method === "POST" && url.pathname === "/api/stage") {
        if (state.mode === "pr")
          return fail(
            res,
            409,
            "STAGING_DISABLED",
            "Staging is unavailable in PR review mode.",
            "PR changes are committed; accept/reject are approve/request-changes verdicts.",
          );
        // `{ path }` stages one file (back-compat); `{ paths }` stages several in one `git add`
        // — used for a working-mode move pair, where `git add`-ing both the old (deleted) and new
        // path records the rename in the index. stagedFiles records the review file's path once:
        // the caller's `path`, else the last of `paths` (approveCurrentFile sends [old, new]).
        return await serialize(async () => {
          const body = JSON.parse(await readBody(req)) as { path?: string; paths?: string[] };
          const paths = body.paths ?? (body.path ? [body.path] : []);
          if (paths.length) await git(["add", "--", ...paths], state.root);
          const recorded = body.path ?? paths.at(-1);
          if (recorded && !state.stagedFiles.includes(recorded)) state.stagedFiles.push(recorded);
          await persistReview(state);
          return json(res, 200, { ok: true });
        });
      }
      // One change block into or out of the index: approving a guide part stages its blocks, and
      // resetting the part unstages the ones that approval staged (stagedChangeKeys records only a
      // stage this desk made), which the Reset's Undo stages again. The tab names the block by key
      // and content hash.
      const blockRoute =
        url.pathname === "/api/stage-change" || url.pathname === "/api/unstage-change";
      if (req.method === "POST" && blockRoute) {
        const stage = url.pathname === "/api/stage-change";
        if (state.mode === "pr")
          return fail(
            res,
            409,
            "STAGING_DISABLED",
            "Staging is unavailable in PR review mode.",
            "PR changes are committed; accept/reject are approve/request-changes verdicts.",
          );
        return await serialize(async () => {
          const {
            path: filePath,
            stableKey,
            contentHash,
          } = JSON.parse(await readBody(req)) as {
            path?: unknown;
            stableKey?: unknown;
            contentHash?: unknown;
          };
          if (
            typeof filePath !== "string" ||
            typeof stableKey !== "string" ||
            typeof contentHash !== "string"
          )
            return fail(
              res,
              422,
              "INVALID_CHANGE",
              "a block route requires the file's path and the block's stableKey and contentHash",
              "Send { path, stableKey, contentHash } as JSON.",
            );
          if (!state.files.some((f) => f.path === filePath))
            return fail(
              res,
              404,
              "NOT_FOUND",
              `"${filePath}" is not part of this review.`,
              "Reload the desk (GET /api/state) if the diff changed.",
            );
          // A stage takes the block as the tab saw it, by key and content, or nothing: a key from a
          // diff the desk has since reloaded may name another block now. An unstage looks among
          // what is staged, which a reload drops from the diff.
          const change = state.changes.find(
            (c) => c.path === filePath && c.stableKey === stableKey,
          );
          if (stage && (!change?.contentHash || change.contentHash !== contentHash))
            return fail(
              res,
              409,
              "STALE_CHANGE",
              `${filePath}:${stableKey} is not in the desk's diff with that content.`,
              "Reload the desk (GET /api/state) and retry with the block's contentHash.",
            );
          // A staged desk reviews the index itself: its blocks are staged already, and taking one
          // out would drop it from the review.
          if (state.staged) {
            if (stage) return json(res, 200, { ok: true, skipped: true });
            return fail(
              res,
              409,
              "STAGING_DISABLED",
              "A staged review's blocks can't be unstaged from the desk.",
              "Unstage with git if you mean to drop the block from the review.",
            );
          }
          let result: "applied" | "skipped";
          try {
            result = await moveChangeInIndex(state, filePath, { stableKey, contentHash }, stage);
          } catch (error) {
            return fail(
              res,
              409,
              "PATCH_CONFLICT",
              error instanceof Error ? error.message : String(error),
              "The working tree changed since the desk loaded. Reload it (GET /api/state) and retry.",
            );
          }
          const key = `${filePath}:${stableKey}`;
          state.stagedChangeKeys ??= [];
          if (!stage) state.stagedChangeKeys = state.stagedChangeKeys.filter((k) => k !== key);
          else if (result === "applied" && !state.stagedChangeKeys.includes(key))
            state.stagedChangeKeys.push(key);
          await persistReview(state);
          return json(res, 200, { ok: true, skipped: result === "skipped" });
        });
      }
      if (req.method === "POST" && url.pathname === "/api/unstage") {
        return await serialize(async () => {
          const { path: filePath } = JSON.parse(await readBody(req)) as { path: string };
          const index = await readIndexEntry(state.root, filePath).catch(() => undefined);
          await git(["restore", "--staged", "--", filePath], state.root).catch(async () =>
            git(["reset", "HEAD", "--", filePath], state.root),
          );
          state.stagedFiles = state.stagedFiles.filter((p) => p !== filePath);
          state.stagedChangeKeys = (state.stagedChangeKeys ?? []).filter(
            (key) => !key.startsWith(`${filePath}:`),
          );
          await persistReview(state);
          // The entry it replaced, for /api/restage (a Reset's Undo); absent when unrestorable.
          return json(res, 200, { ok: true, index });
        });
      }
      if (req.method === "POST" && url.pathname === "/api/restage") {
        // A Reset's Undo: put back the index entry /api/unstage reported, and the staging records
        // the Reset dropped.
        return await serialize(async () => {
          const b = JSON.parse(await readBody(req)) as {
            path: string;
            index: IndexEntry;
            staged?: boolean;
            stagedChangeKeys?: string[];
          };
          const valid =
            b.index === null ||
            (typeof b.index?.mode === "string" &&
              /^\d+$/.test(b.index.mode) &&
              typeof b.index.oid === "string" &&
              /^[0-9a-f]+$/.test(b.index.oid));
          if (typeof b.path !== "string" || !valid)
            return fail(
              res,
              422,
              "INVALID_INDEX_ENTRY",
              "restage requires the path and the index entry /api/unstage returned",
              "Send { path, index } as JSON.",
            );
          await writeIndexEntry(state.root, b.path, b.index);
          if (b.staged && !state.stagedFiles.includes(b.path)) state.stagedFiles.push(b.path);
          state.stagedChangeKeys ??= [];
          for (const key of b.stagedChangeKeys ?? [])
            if (key.startsWith(`${b.path}:`) && !state.stagedChangeKeys.includes(key))
              state.stagedChangeKeys.push(key);
          await persistReview(state);
          return json(res, 200, { ok: true });
        });
      }
      fail(res, 404, "NOT_FOUND", "Not found", `See ${DOCS} for the route list.`);
    } catch (error) {
      fail(
        res,
        500,
        "INTERNAL",
        error instanceof Error ? error.message : String(error),
        "Unexpected server error; retry once, then reload the desk.",
      );
    }
  });

  // Prefer the requested (stable per-session) port; if a foreign process holds it, try the rest
  // of GALLEY_PORT_RANGE when the port is one of its own, else (or once the range is exhausted) a
  // random port — never fail the launch.
  const preferred = options.port ?? 0;
  const range =
    options.portRange && inPortRange(preferred, options.portRange) ? options.portRange : undefined;
  const candidates = range ? portRangeWalk(preferred, range) : preferred ? [preferred] : [];
  let bound = false;
  for (const candidate of candidates) {
    bound = await tryListen(server, candidate, host);
    if (bound) break;
  }
  if (!bound) {
    if (range)
      console.error(
        `GALLEY_PORT_RANGE: every port in ${range.lo}-${range.hi} is taken — falling back to a random port.`,
      );
    else if (preferred)
      console.error(`Port ${preferred} is taken — falling back to a random port.`);
    if (!(await tryListen(server, 0, host)))
      throw new Error("no port to bind, not even a random one");
  }
  server.on("close", () => {
    if (idleTimer) clearInterval(idleTimer);
    uiProxy?.close();
  });
  if (state.ui) await ensureUiProxy();
  const port = boundPort();
  const url = `http://${binding.browserHost}:${port}/`;
  const lockUrl = `http://${binding.lockHost}:${port}/`;
  if (options.open) await openUrl(url);
  return { server, url, lockUrl };
}
