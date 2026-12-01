import { mock, test } from "node:test";
import assert from "node:assert/strict";
import { promises as fs, readFileSync } from "node:fs";
import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { execFileSync } from "node:child_process";
import http from "node:http";
import net from "node:net";
import { hostname, tmpdir } from "node:os";
import path from "node:path";
import { AGENT_HEADER, resolveBinding, startServer, swapIndexEntry } from "./server.js";
import {
  buildReviewState,
  hash,
  loadLatestReview,
  mergeReviewState,
  reviewDir,
  writeGlobalSettings,
} from "./state.js";
import type {
  AwaitEvent,
  Guide,
  ReviewComment,
  ReviewFile,
  ReviewResult,
  ReviewState,
  SaveStamp,
} from "./types.js";
import { isGuideBaseStale } from "./ui/guide-derive.js";
import { agentPresence, unansweredAsks } from "./ui/topbar-derive.js";
import { pendingAnswer } from "./ui/thread-derive.js";
import { SHOT_CAP } from "./uishots.js";

function state(root: string): ReviewState {
  return {
    id: "id",
    session: "s",
    root,
    repoHash: "h",
    mode: "repo",
    staged: false,
    head: null,
    baseDiffHash: "base",
    createdAt: "t",
    rawDiff: "",
    files: [
      { path: "a.ts", hunks: [], contentHash: "H", changeKind: "added", added: 1, removed: 0 },
    ],
    comments: [],
    changes: [],
    reviewedFiles: [],
    stagedFiles: [],
  };
}

// Each test points HOME at a temp dir so the global ~/.galley/settings.json the
// open-editor handler reads is isolated from the developer's real one.
async function withServer(
  run: (
    handle: Awaited<ReturnType<typeof startServer>>,
    root: string,
    st: ReviewState,
  ) => Promise<void>,
  options: {
    runEditorCommand?: (command: string, args: string[]) => Promise<void>;
    statusTtlMs?: number;
    idleTimeoutMs?: number;
    onShutdown?: (reason: "idle" | "stop") => void;
    host?: string;
    allowedHosts?: string[];
  } = {},
) {
  const root = await mkdtemp(path.join(tmpdir(), "galley-server-"));
  const oldHome = process.env.HOME;
  process.env.HOME = root;
  const st = state(root);
  const handle = await startServer({ state: st, open: false, ...options });
  try {
    await run(handle, root, st);
  } finally {
    handle.server.close();
    process.env.HOME = oldHome;
    await rm(root, { recursive: true, force: true });
  }
}

test("open-editor rejects paths outside the repo", async () => {
  await withServer(async (handle) => {
    const res = await fetch(`${handle.url}api/open-editor`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ path: "../x.ts", lineNumber: 2 }),
    });
    const body = (await res.json()) as { code?: string };
    assert.equal(res.status, 400);
    assert.equal(body.code, "BAD_PATH");
  });
});

test("open-editor rejects absolute paths", async () => {
  await withServer(async (handle, root) => {
    const res = await fetch(`${handle.url}api/open-editor`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ path: path.join(root, "a.ts"), lineNumber: 2 }),
    });
    const body = (await res.json()) as { code?: string };
    assert.equal(res.status, 400);
    assert.equal(body.code, "BAD_PATH");
  });
});

test("open-editor opens only a file that exists inside the repo, symlinks followed", async () => {
  const calls: string[][] = [];
  const outside = await mkdtemp(path.join(tmpdir(), "galley-outside-"));
  try {
    await withServer(
      async (handle, root) => {
        await writeFile(path.join(outside, "secret.ts"), "x\n", "utf8");
        await symlink(path.join(outside, "secret.ts"), path.join(root, "link.ts"));
        await mkdir(path.join(root, "src"));
        // A UI annotation's source names whatever the app page said: here, a file that isn't there.
        for (const [rel, status] of [
          ["src/x&calc.vue", 404],
          ["link.ts", 400],
          ["src", 404],
        ] as const) {
          const res = await fetch(`${handle.url}api/open-editor`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ path: rel, lineNumber: 1 }),
          });
          assert.equal(res.status, status, rel);
        }
        assert.deepEqual(calls, [], "the editor never ran");
      },
      { runEditorCommand: async (command, args) => void calls.push([command, ...args]) },
    );
  } finally {
    await rm(outside, { recursive: true, force: true });
  }
});

test("open-editor rejects a non-allowlisted editor command", async () => {
  await withServer(async (handle, root) => {
    await writeFile(path.join(root, "a.ts"), "hello\n", "utf8");
    await writeGlobalSettings({ settings: { editorCommand: "node {file}" } });
    const res = await fetch(`${handle.url}api/open-editor`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ path: "a.ts", lineNumber: 2 }),
    });
    const body = (await res.json()) as { code?: string };
    assert.equal(res.status, 422);
    assert.equal(body.code, "EDITOR_NOT_ALLOWED");
  });
});

test("open-editor runs the editor command from global settings", async () => {
  const calls: Array<{ command: string; args: string[] }> = [];
  await withServer(
    async (handle, root) => {
      await writeFile(path.join(root, "a.ts"), "hello\n", "utf8");
      await writeGlobalSettings({ settings: { editorCommand: "code -g {file}:{line}" } });
      const body = await fetch(`${handle.url}api/open-editor`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ path: "a.ts", lineNumber: 9 }),
      }).then((r) => r.json() as Promise<{ ok: boolean }>);
      assert.equal(body.ok, true);
      assert.equal(calls[0]!.command, "code");
      // The file as resolved, symlinks followed (macOS's tmpdir is under one).
      assert.deepEqual(calls[0]!.args, ["-g", `${await realpath(path.join(root, "a.ts"))}:9`]);
    },
    {
      runEditorCommand: async (command, args) => {
        calls.push({ command, args });
      },
    },
  );
});

type StatePayload = ReviewState & {
  agentActivity: { body: string; at: string } | null;
  agentListening: boolean;
  agentRecentlyActive: boolean;
  queuedQuestions: number;
  queuedReviews: number;
};

const getState = (url: string) =>
  fetch(`${url}api/state`).then((r) => r.json() as Promise<StatePayload>);

const post = (url: string, pathname: string, body: unknown) =>
  fetch(`${url}${pathname}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });

// The long-poll as `galley await` makes it, with the header only the CLI sends.
const awaitEvent = (url: string, query = "") =>
  fetch(`${url}api/await-send${query}`, { headers: { [AGENT_HEADER]: "1" } });

const agentPost = (url: string, pathname: string, body: unknown) =>
  fetch(`${url}${pathname}`, {
    method: "POST",
    headers: { "content-type": "application/json", [AGENT_HEADER]: "1" },
    body: JSON.stringify(body),
  });

test("recent presence follows mixed-lane consecutive asks, including after the first reply clears activity", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-10-23T12:00:00Z") });
  for (const withStatus of [false, true]) {
    await withServer(
      async (handle, _root, st) => {
        st.ui = { target: "http://localhost:3000/" };
        const code = { ...requested, intent: "question", body: "Why code?" };
        const app = uiQuestion();
        app.comments[0]!.createdAt = code.createdAt;
        app.comments[0]!.updatedAt = code.createdAt;
        await post(handle.url, "api/save", { comments: [code], annotations: [app] });
        const signals = async () => {
          const status = await getState(handle.url);
          const input = {
            awaitingAgent: false,
            queuedReviews: status.queuedReviews,
            queuedQuestions: status.queuedQuestions,
            agentListening: status.agentListening,
            agentRecentlyActive: status.agentRecentlyActive,
            activity: status.agentActivity?.body ?? null,
          };
          return {
            status,
            input,
            header: agentPresence({
              ...input,
              unansweredAsks: unansweredAsks(status.comments, status.annotations ?? []),
            }),
          };
        };
        assert.equal((await signals()).status.agentRecentlyActive, false);
        // Enroll the long-poll before asking; transport scheduling is not a presence assertion.
        const enrolled = new Promise<void>((resolve) =>
          handle.server.once("request", () => resolve()),
        );
        const first = awaitEvent(handle.url).then((r) => r.json());
        await enrolled;
        assert.equal((await signals()).status.agentListening, true);
        assert.equal(
          (await signals()).status.agentRecentlyActive,
          false,
          "parking alone is instantaneous listening",
        );
        assert.equal((await post(handle.url, "api/ask", { id: code.id })).status, 200);
        const delivered = (await first) as {
          kind: string;
          questions: { lane: string; body: string }[];
        };
        assert.equal(delivered.kind, "question");
        assert.deepEqual(
          delivered.questions.map((q) => [q.lane, q.body]),
          [["code", "Why code?"]],
        );
        assert.equal((await signals()).status.agentRecentlyActive, true);
        if (withStatus) await agentPost(handle.url, "api/status", { body: "Reading both threads" });
        t.mock.timers.tick(60_000);
        await post(handle.url, "api/ask", { annotationId: "q1", messageId: "q1-m1" });
        let current = await signals();
        assert.equal(current.status.queuedQuestions, 1);
        assert.notEqual(current.header.kind, "notAttached");
        assert.equal(
          pendingAnswer(current.input, [], code.createdAt).queued,
          false,
          "both lanes share active presence",
        );
        assert.equal(
          (
            await agentPost(handle.url, "api/comment", {
              path: "a.ts",
              lineNumber: 1,
              body: "Code answer",
            })
          ).status,
          200,
        );
        current = await signals();
        assert.equal(current.status.agentActivity, null, "first reply clears activity");
        assert.equal(current.status.agentRecentlyActive, true);
        assert.equal(unansweredAsks(current.status.comments, current.status.annotations ?? []), 1);
        assert.equal(current.header.line, "Waiting for agent…");
        assert.equal(pendingAnswer(current.input, [], code.createdAt).label, current.header.line);
        t.mock.timers.tick(60_000);
        assert.equal(
          (await signals()).status.agentRecentlyActive,
          true,
          "reply renewed the 90s window",
        );
        t.mock.timers.tick(30_000);
        current = await signals();
        assert.equal(current.status.agentRecentlyActive, false, "expiry is checked on read");
        assert.equal(current.header.line, "No agent attached — question queued");
        assert.equal(pendingAnswer(current.input, [], code.createdAt).label, current.header.line);
        const second = (await awaitEvent(handle.url).then((r) => r.json())) as {
          questions: { lane: string; body: string }[];
        };
        assert.deepEqual(
          second.questions.map((q) => [q.lane, q.body]),
          [["ui", "Why is this a draft?"]],
        );
        assert.equal(
          (await signals()).status.agentRecentlyActive,
          true,
          "queue drain renews presence without a status line",
        );
        await agentPost(handle.url, "api/ui-comment", { annotationId: "q1", body: "App answer" });
        assert.equal(unansweredAsks(st.comments, st.annotations ?? []), 0);
        assert.deepEqual(
          st.comments.filter((c) => c.role === "agent").map((c) => c.body),
          ["Code answer"],
        );
        assert.deepEqual(
          st.annotations![0]!.comments.filter((c) => c.role === "agent").map((c) => c.body),
          ["App answer"],
        );
        assert.equal((await signals()).status.queuedQuestions, 0);
        assert.equal((await signals()).header.kind, "hidden");
        const saved = await loadLatestReview(st.root, st.session);
        assert.ok(saved && !("agentRecentlyActive" in saved));
        const restarted = await startServer({ state: saved!, idleTimeoutMs: 0 });
        try {
          assert.equal(
            (await getState(restarted.url)).agentRecentlyActive,
            false,
            "restart drops the lease",
          );
        } finally {
          restarted.server.close();
        }
        t.mock.timers.tick(90_000);
        assert.equal((await signals()).status.agentRecentlyActive, false);
      },
      { idleTimeoutMs: 0 },
    );
  }
});

test("recent presence renews only on agent evidence, never reviewer polls, saves, asks, or reloads", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-10-23T12:00:00Z") });
  await withServer(
    async (handle, root, st) => {
      st.ui = { target: "http://localhost:3000/" };
      execFileSync("git", ["init", "-q"], { cwd: root });
      const recent = async () => (await getState(handle.url)).agentRecentlyActive;
      assert.equal(await recent(), false);
      await post(handle.url, "api/ask", { path: "a.ts", body: "Unattended" });
      assert.equal(await recent(), false, "no agent ever attached: queue immediately");
      for (const [route, body] of [
        ["api/status", { body: "Reading" }],
        ["api/comment", { path: "a.ts", body: "Answer" }],
        ["api/ui-comment", { annotationId: "q1", body: "App answer" }],
        ["api/reload", {}],
      ] as const) {
        await post(handle.url, "api/save", { annotations: [uiQuestion()] });
        assert.equal((await post(handle.url, route, body)).status, 200);
        assert.equal(
          await recent(),
          false,
          "unmarked requests cannot establish recent CLI presence",
        );
        assert.equal((await agentPost(handle.url, route, body)).status, 200);
        assert.equal(await recent(), true, route);
        t.mock.timers.tick(60_000);
        await post(handle.url, "api/save", { annotations: [uiQuestion()] });
        await post(handle.url, "api/ask", { annotationId: "q1", messageId: "q1-m1" });
        await post(handle.url, "api/comment", {
          path: "a.ts",
          body: "Reviewer note",
          role: "user",
        });
        await post(handle.url, "api/reload", {});
        await fetch(`${handle.url}api/poll`);
        t.mock.timers.tick(30_000);
        assert.equal(await recent(), false, "reviewer traffic never extends the lease");
      }
      await post(handle.url, "api/send", {});
      assert.equal(await recent(), false);
      const event = (await awaitEvent(handle.url).then((r) => r.json())) as { kind: string };
      assert.equal(event.kind, "review");
      assert.equal(await recent(), true, "queued review delivery is agent evidence too");
      t.mock.timers.tick(90_000);
      assert.equal(await recent(), false);
    },
    { idleTimeoutMs: 0 },
  );
});

test("status posts ephemeral agent activity into the state payload", async () => {
  await withServer(async (handle) => {
    const res = await post(handle.url, "api/status", { body: "Reading a.ts…" });
    assert.equal(res.status, 200);
    const st = await getState(handle.url);
    assert.equal(st.agentActivity?.body, "Reading a.ts…");
    assert.equal(st.agentListening, false);
    assert.equal(st.queuedQuestions, 0);
    assert.equal(st.queuedReviews, 0);
  });
});

test("status rejects an empty body", async () => {
  await withServer(async (handle) => {
    const res = await post(handle.url, "api/status", { body: "  " });
    const body = (await res.json()) as { code?: string };
    assert.equal(res.status, 422);
    assert.equal(body.code, "INVALID_STATUS");
  });
});

test("an agent comment clears the activity line", async () => {
  await withServer(async (handle) => {
    await post(handle.url, "api/status", { body: "Running tests…" });
    await post(handle.url, "api/comment", { path: "a.ts", lineNumber: 1, body: "Done — answer." });
    const st = await getState(handle.url);
    assert.equal(st.agentActivity, null);
  });
});

test("activity goes stale past the TTL (checked on read, no timers)", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-10-23T12:00:00Z") });
  await withServer(
    async (handle) => {
      await post(handle.url, "api/status", { body: "Reading…" });
      assert.equal((await getState(handle.url)).agentActivity?.body, "Reading…");
      t.mock.timers.tick(90_001);
      assert.equal((await getState(handle.url)).agentActivity, null);
    },
    { idleTimeoutMs: 0 },
  );
});

test("/api/poll ships the lite slice plus desk status — never the heavy state", async () => {
  await withServer(async (handle, _root, st) => {
    st.rawDiff = "HEAVY DIFF THAT MUST NOT RIDE THE POLL";
    await post(handle.url, "api/status", { body: "Working…" });
    await post(handle.url, "api/comment", { path: "a.ts", lineNumber: 1, body: "a reply" });
    const poll = (await fetch(`${handle.url}api/poll`).then((r) => r.json())) as Record<
      string,
      unknown
    >;
    // Everything pollState diffs per tick…
    assert.equal(poll.baseDiffHash, st.baseDiffHash);
    assert.equal((poll.comments as unknown[]).length, 1);
    assert.equal(typeof poll.agentListening, "boolean");
    assert.equal(poll.queuedQuestions, 0);
    // …and none of the payload that made polling the full state melt big desks.
    assert.ok(!("rawDiff" in poll), "rawDiff must not ride the poll");
    assert.ok(!("files" in poll), "file contents must not ride the poll");
    assert.ok(!("changes" in poll), "changes must not ride the poll");
  });
});

test("UI annotations ride the save slice into the poll and the Send result; reset clears them", async () => {
  await withServer(async (handle, _root, st) => {
    // A UI-only desk: an app and no diff.
    st.files = [];
    st.ui = { target: "http://localhost:3000/" };
    const annotation = {
      id: "a1",
      number: 1,
      intent: "change",
      status: "open",
      placement: "placed",
      page: {
        url: "http://localhost:3000/app",
        route: "/app",
        title: "App",
        viewport: { width: 1280, height: 800, dpr: 1 },
      },
      target: {
        kind: "element",
        elements: [
          {
            selector: "#save",
            tag: "button",
            text: "y".repeat(5000),
            rect: { x: 1, y: 2, width: 3, height: 4 },
          },
        ],
      },
      comments: [
        {
          id: "m1",
          role: "user",
          intent: "action",
          body: "Rename to Save",
          createdAt: "t",
          updatedAt: "t",
        },
      ],
    };
    const malformed = { ...annotation, id: "a2", page: { ...annotation.page, route: "//evil" } };
    await post(handle.url, "api/save", { annotations: [annotation, malformed] });
    const poll = (await fetch(`${handle.url}api/poll`).then((r) => r.json())) as {
      annotations?: Array<{ id: string; target: { elements: Array<{ text: string }> } }>;
    };
    assert.deepEqual(
      poll.annotations?.map((a) => a.id),
      ["a1"],
      "the malformed entry was dropped on save",
    );
    assert.equal(poll.annotations![0]!.target.elements[0]!.text.length, 300, "text capped");
    const sent = (await post(handle.url, "api/send", {}).then((r) => r.json())) as {
      resultJson: string;
    };
    const result = JSON.parse(await readFile(sent.resultJson, "utf8")) as {
      uiTarget?: string;
      uiAnnotations: Array<{ id: string; body: string }>;
      codeChangeRequests: unknown[];
    };
    assert.equal(result.uiTarget, "http://localhost:3000/");
    assert.deepEqual(
      result.uiAnnotations.map((a) => [a.id, a.body]),
      [["a1", "Rename to Save"]],
    );
    assert.deepEqual(result.codeChangeRequests, []);
    assert.equal(st.lastAnnotationNumber, 1, "the save raised the number mark");
    await post(handle.url, "api/reset", {});
    assert.deepEqual(st.annotations, [], "reset clears annotations along with comments");
    assert.equal(st.lastAnnotationNumber, 0, "and starts the numbers over");
  });
});

test("a Send reports settled and to-do topics and starts the next round; reset clears the sign-offs", async () => {
  await withServer(async (handle, _root, st) => {
    // No files: a reset has no git work to do in this repo-less temp dir.
    st.files = [];
    const topic = (id: string) => ({ id, title: id, recorded: "r", body: "b", covers: [] });
    st.guide = {
      overview: "o",
      stages: [
        {
          id: "s",
          label: "S",
          groups: [{ id: "g", title: "G", topics: [topic("t1"), topic("t2")] }],
        },
      ],
    };
    st.topics = {
      t1: { blocks: [], blockLines: [], lines: 1, coverHash: "H1", changed: "text" },
      t2: { blocks: [], blockLines: [], lines: 1, coverHash: "H2" },
    };
    const seen = { token: null, reloadGeneration: 0, baseDiffHash: "base" };
    const poll = async () =>
      (await fetch(`${handle.url}api/poll`).then((r) => r.json())) as { round?: number };
    const read = async () => fetch(`${handle.url}api/review`).then((r) => r.json());
    assert.equal((await poll()).round, undefined, "a new review is in round 1");
    assert.deepEqual((await read()).topicWarnings, { t1: "text" });
    const saved = await post(handle.url, "api/save", {
      base: 0,
      changes: { settledTopics: { changed: [{ id: "t1", hash: "H1", round: 1 }], removed: [] } },
      seen,
    });
    assert.deepEqual((await saved.json()).topicWarnings, {});
    assert.deepEqual((await read()).topicWarnings, {});
    const sent = (await post(handle.url, "api/send", {
      base: 1,
      changes: {},
      seen,
      overallNote: "",
    }).then((r) => r.json())) as { resultJson: string; round?: number };
    const result = JSON.parse(await readFile(sent.resultJson, "utf8")) as ReviewResult;
    assert.deepEqual(result.topics, { settled: ["t1"], todo: ["t2"] });
    assert.equal(st.round, 2);
    assert.equal(sent.round, 2, "the Send's answer names the round it started");
    assert.equal((await poll()).round, 2, "other tabs learn the round from the poll");
    assert.deepEqual(st.settledTopics, { t1: { hash: "H1", round: 1 } });
    await post(handle.url, "api/reset", {});
    assert.deepEqual(st.settledTopics, {});
    assert.equal(st.round, 2, "a reset keeps the round: the Send happened");
  });
});

test("a Send that fails leaves the round where it was, so a retry sends the same round", async () => {
  await withServer(async (handle, root, st) => {
    const seen = { token: null, reloadGeneration: 0, baseDiffHash: "base" };
    const send = () =>
      post(handle.url, "api/send", {
        base: st.saveNumber ?? 0,
        changes: {},
        seen,
        overallNote: "",
      });
    // The result file can't be written where a folder stands.
    const blocker = path.join(await reviewDir(root, st.session), `${st.id}-result.json`);
    await mkdir(blocker);
    assert.equal((await send()).status, 500);
    assert.equal(st.round, undefined, "still round 1");
    assert.equal((await loadLatestReview(root, st.session))?.round, undefined, "on disk too");
    await rm(blocker, { recursive: true });
    const sent = (await send().then((r) => r.json())) as { round?: number };
    assert.equal(sent.round, 2, "the retry ends round 1");
    assert.equal(st.round, 2);
  });
});

// ── Annotation screenshots ──────────────────────────────────────────────────────────────────────
// A 1×1 PNG, the smallest real image.
const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
  "base64",
);

function uiAnnotation(id: string) {
  return {
    id,
    number: 1,
    intent: "change",
    status: "open",
    placement: "placed",
    page: { route: "/app", viewport: { width: 1280, height: 800, dpr: 1 } },
    target: {
      kind: "element",
      elements: [{ selector: "#save", tag: "button", rect: { x: 1, y: 2, width: 3, height: 4 } }],
    },
    comments: [
      {
        id: `${id}-m1`,
        role: "user",
        intent: "action",
        body: "Rename",
        createdAt: "t",
        updatedAt: "t",
      },
    ],
  };
}

// A UI-only desk with annotations a1 and a2 saved, as the tab saves them before it uploads.
async function withShotDesk(
  run: (
    handle: Awaited<ReturnType<typeof startServer>>,
    st: ReviewState,
    shots: string,
  ) => Promise<void>,
) {
  await withServer(async (handle, root, st) => {
    st.files = [];
    st.ui = { target: "http://localhost:3000/" };
    await post(handle.url, "api/save", { annotations: [uiAnnotation("a1"), uiAnnotation("a2")] });
    await run(handle, st, path.join(await reviewDir(root, st.session), "ui-shots"));
  });
}

const upload = (base: string, query: string, body: Uint8Array<ArrayBuffer>) =>
  fetch(`${base}api/ui-shot?${query}`, {
    method: "POST",
    headers: { "content-type": "image/png" },
    body,
  });

test("screenshot upload stores a PNG pair beside the review, never in the state, and the Send gives its paths", async () => {
  await withShotDesk(async (handle, st, shots) => {
    const crop = await upload(handle.url, "annotation=a1&kind=crop", PNG);
    assert.equal(crop.status, 200);
    assert.deepEqual(await crop.json(), { ok: true, screenshots: false });
    assert.equal(st.annotations![0]!.screenshots, undefined, "half a pair isn't marked");
    const viewport = await upload(handle.url, "annotation=a1&kind=viewport", PNG);
    assert.deepEqual(await viewport.json(), { ok: true, screenshots: true });
    assert.deepEqual(await readFile(path.join(shots, "a1-crop.png")), PNG);
    assert.deepEqual(await readFile(path.join(shots, "a1-viewport.png")), PNG);

    // The stored review and the poll carry the mark, never the bytes.
    const stateFile = await readFile(path.join(path.dirname(shots), st.persistFile!), "utf8");
    const poll = await fetch(`${handle.url}api/poll`).then((r) => r.text());
    for (const text of [stateFile, poll]) {
      assert.ok(text.includes('"screenshots":'));
      assert.ok(!text.includes("PNG") && !text.includes(PNG.toString("base64").slice(0, 12)));
    }

    // A later save from the tab (which never sends the mark) keeps it.
    await post(handle.url, "api/save", { annotations: [uiAnnotation("a1"), uiAnnotation("a2")] });
    const sent = (await post(handle.url, "api/send", {}).then((r) => r.json())) as {
      resultJson: string;
    };
    const result = JSON.parse(await readFile(sent.resultJson, "utf8")) as {
      uiAnnotations: Array<{ id: string; screenshots?: Record<string, unknown> }>;
    };
    const [a1, a2] = result.uiAnnotations;
    assert.deepEqual(a1!.screenshots, {
      crop: path.join(shots, "a1-crop.png"),
      viewport: path.join(shots, "a1-viewport.png"),
      exact: false,
    });
    assert.equal(a2!.screenshots, undefined);

    const served = await fetch(`${handle.url}api/ui-shot?annotation=a1&kind=viewport`);
    assert.equal(served.status, 200);
    assert.equal(served.headers.get("content-type"), "image/png");
    assert.deepEqual(Buffer.from(await served.arrayBuffer()), PNG);
  });
});

test("screenshot upload takes a PNG up to the cap and refuses a bigger, non-PNG, unknown or escaping one", async () => {
  await withShotDesk(async (handle, _st, shots) => {
    const atCap = Buffer.alloc(SHOT_CAP);
    PNG.copy(atCap);
    assert.equal((await upload(handle.url, "annotation=a1&kind=crop", atCap)).status, 200);
    const over = Buffer.alloc(SHOT_CAP + 1);
    PNG.copy(over);
    const cases: Array<[string, Uint8Array<ArrayBuffer>, number]> = [
      ["annotation=a2&kind=crop", over, 413],
      ["annotation=a2&kind=crop", Buffer.from("<svg onload=alert(1)>"), 415],
      ["annotation=nope&kind=crop", PNG, 404],
      ["annotation=..%2F..%2Fx&kind=crop", PNG, 400],
      ["annotation=a2&kind=..%2Fx", PNG, 400],
      ["annotation=a2&kind=thumb", PNG, 400],
      ["kind=crop", PNG, 400],
    ];
    for (const [query, body, status] of cases)
      assert.equal((await upload(handle.url, query, body)).status, status, query);
    assert.deepEqual(await readdir(shots), ["a1-crop.png"], "nothing else was written");
  });
});

test("the screenshot cap fits a 4K HiDPI viewport even as raw pixels", () => {
  assert.ok(SHOT_CAP >= 3840 * 2160 * 4);
});

test("a refused second screenshot takes the stored first one with it, so no half pair is left", async () => {
  await withShotDesk(async (handle, st, shots) => {
    const over = Buffer.alloc(SHOT_CAP + 1);
    PNG.copy(over);
    for (const [id, viewport, status] of [
      ["a1", over, 413],
      ["a2", Buffer.from("not a png"), 415],
    ] as const) {
      assert.equal((await upload(handle.url, `annotation=${id}&kind=crop`, PNG)).status, 200);
      assert.equal(
        (await upload(handle.url, `annotation=${id}&kind=viewport`, viewport)).status,
        status,
      );
    }
    assert.deepEqual(await readdir(shots), []);
    assert.ok(st.annotations!.every((a) => !a.screenshots));
    // A complete pair stays whatever a later upload does.
    for (const kind of ["crop", "viewport"])
      await upload(handle.url, `annotation=a1&kind=${kind}`, PNG);
    assert.equal((await upload(handle.url, "annotation=a1&kind=crop", over)).status, 413);
    assert.deepEqual((await readdir(shots)).sort(), ["a1-crop.png", "a1-viewport.png"]);
  });
});

test("screenshots are served only from the session's screenshot directory", async () => {
  const outside = await mkdtemp(path.join(tmpdir(), "galley-outside-"));
  try {
    await withShotDesk(async (handle, _st, shots) => {
      await upload(handle.url, "annotation=a1&kind=crop", PNG);
      await writeFile(path.join(outside, "secret.png"), PNG);
      // A link planted in the directory still can't reach outside it.
      await symlink(path.join(outside, "secret.png"), path.join(shots, "a2-crop.png"));
      const get = (query: string) => fetch(`${handle.url}api/ui-shot?${query}`);
      assert.equal((await get("annotation=a1&kind=crop")).status, 200);
      assert.equal((await get("annotation=a2&kind=crop")).status, 400, "symlink out");
      assert.equal((await get("annotation=a1&kind=viewport")).status, 404, "not uploaded");
      assert.equal((await get("annotation=..%2Fdesk&kind=crop")).status, 400);
      assert.equal((await get("annotation=a1&kind=..%2F..%2Fx")).status, 400);
    });
  } finally {
    await rm(outside, { recursive: true, force: true });
  }
});

test("deleting an annotation deletes its screenshots, and a reset deletes them all", async () => {
  await withShotDesk(async (handle, _st, shots) => {
    for (const id of ["a1", "a2"])
      for (const kind of ["crop", "viewport"])
        await upload(handle.url, `annotation=${id}&kind=${kind}`, PNG);
    // The tab deletes a1 and saves; the save drops its files.
    await post(handle.url, "api/save", { annotations: [uiAnnotation("a2")] });
    assert.deepEqual((await readdir(shots)).sort(), ["a2-crop.png", "a2-viewport.png"]);
    // A Send that drops one does the same.
    await post(handle.url, "api/send", { annotations: [] });
    assert.deepEqual(await readdir(shots), []);
    await post(handle.url, "api/save", { annotations: [uiAnnotation("a1")] });
    await upload(handle.url, "annotation=a1&kind=crop", PNG);
    await post(handle.url, "api/reset", {});
    await assert.rejects(readdir(shots), { code: "ENOENT" }, "reset removes the directory");
  });
});

test("an unconsumed question surfaces as queuedQuestions", async () => {
  await withServer(async (handle) => {
    await post(handle.url, "api/ask", { path: "a.ts", lineNumber: 1, body: "why?" });
    const st = await getState(handle.url);
    assert.equal(st.queuedQuestions, 1);
    assert.equal(st.agentListening, false);
  });
});

test("multiple questions asked before an await batch into one event, oldest first", async () => {
  await withServer(async (handle) => {
    await post(handle.url, "api/ask", { path: "a.ts", lineNumber: 1, body: "first?" });
    await post(handle.url, "api/ask", { path: "a.ts", lineNumber: 2, body: "second?" });
    const ev = (await awaitEvent(handle.url).then((r) => r.json())) as {
      kind: string;
      question: { body: string };
      questions: { body: string }[];
    };
    assert.equal(ev.kind, "question");
    assert.equal(ev.questions.length, 2);
    assert.deepEqual(
      ev.questions.map((q) => q.body),
      ["first?", "second?"],
    );
    assert.deepEqual(ev.question, ev.questions[0]); // singular is the oldest
    // Both drained — nothing left queued for the UI's waiting indicator.
    const st = await getState(handle.url);
    assert.equal(st.queuedQuestions, 0);
  });
});

test("Send flushes queued questions and folds the unanswered ones into openQuestions", async () => {
  await withServer(async (handle, _root, st) => {
    // Two open question comments the reviewer left (the source for openQuestions), plus the
    // matching live question events (the source for the queue) — two independent representations.
    st.comments.push(
      {
        id: "q1",
        path: "a.ts",
        side: "additions",
        lineNumber: 1,
        body: "why q1?",
        createdAt: "2026-01-01T00:00:00Z",
        updatedAt: "2026-01-01T00:00:00Z",
        status: "open",
        intent: "question",
        role: "user",
      },
      {
        id: "q2",
        path: "a.ts",
        side: "additions",
        lineNumber: 2,
        body: "why q2?",
        createdAt: "2026-01-01T00:00:01Z",
        updatedAt: "2026-01-01T00:00:01Z",
        status: "open",
        intent: "question",
        role: "user",
      },
    );
    await post(handle.url, "api/ask", { path: "a.ts", lineNumber: 1, body: "why q1?" });
    await post(handle.url, "api/ask", { path: "a.ts", lineNumber: 2, body: "why q2?" });

    const sent = (await post(handle.url, "api/send", await getState(handle.url)).then((r) =>
      r.json(),
    )) as { sent?: boolean };
    assert.equal(sent.sent, true);

    // The review is emitted on the send response's 'finish'; poll until it lands. The queued
    // questions are flushed in the same step, so queuedQuestions must be 0 by then.
    let status = await getState(handle.url);
    for (let i = 0; i < 100 && status.queuedReviews === 0; i++) {
      await new Promise((r) => setTimeout(r, 10));
      status = await getState(handle.url);
    }
    assert.equal(status.queuedReviews, 1);
    assert.equal(status.queuedQuestions, 0); // superseded questions flushed

    // Next await is the review (not a stale question), carrying both unanswered questions.
    const ev = (await awaitEvent(handle.url).then((r) => r.json())) as {
      kind: string;
      result: { openQuestions: { body: string }[] };
    };
    assert.equal(ev.kind, "review");
    assert.deepEqual(ev.result.openQuestions.map((q) => q.body).sort(), ["why q1?", "why q2?"]);

    // Nothing dribbles in after the round: a bounded await times out (204).
    const after = await awaitEvent(handle.url, "?timeout=1");
    assert.equal(after.status, 204);
  });
});

// ── UI questions ────────────────────────────────────────────────────────────────────────────────
// Annotation q1 (#2), asked as a question, as the tab saves it before it asks.
function uiQuestion() {
  const a = uiAnnotation("q1");
  return {
    ...a,
    number: 2,
    intent: "question",
    comments: [{ ...a.comments[0]!, intent: "question", body: "Why is this a draft?" }],
  };
}
async function withQuestionDesk(
  run: (handle: Awaited<ReturnType<typeof startServer>>, st: ReviewState) => Promise<void>,
) {
  await withServer(async (handle, _root, st) => {
    st.ui = { target: "http://localhost:3000/" };
    await post(handle.url, "api/save", { annotations: [uiQuestion(), uiAnnotation("a1")] });
    await run(handle, st);
  });
}

test("a UI ask reaches await as a lane-tagged question built from the saved annotation; a code ask is tagged code", async () => {
  await withQuestionDesk(async (handle) => {
    const asked = await post(handle.url, "api/ask", { annotationId: "q1", messageId: "q1-m1" });
    assert.equal(asked.status, 200);
    await post(handle.url, "api/ask", { path: "a.ts", lineNumber: 1, body: "why?" });
    const ev = (await awaitEvent(handle.url).then((r) => r.json())) as {
      kind: string;
      questions: unknown[];
    };
    assert.equal(ev.kind, "question");
    assert.deepEqual(ev.questions, [
      {
        lane: "ui",
        annotationId: "q1",
        number: 2,
        route: "/app",
        body: "Why is this a draft?",
        target: "button",
        mode: "repo",
        session: "s",
      },
      {
        lane: "code",
        path: "a.ts",
        lineNumber: 1,
        side: "additions",
        body: "why?",
        mode: "repo",
        session: "s",
      },
    ]);
  });
});

test("a queued UI question whose annotation was deleted or resolved before the agent came is dropped", async () => {
  await withServer(async (handle, _root, st) => {
    st.ui = { target: "http://localhost:3000/" };
    const asked = (id: string, number: number) => {
      const q = uiQuestion();
      return {
        ...q,
        id,
        number,
        comments: [{ ...q.comments[0]!, id: `${id}-m1`, body: `${id}?` }],
      };
    };
    const [deleted, resolved, kept] = [asked("q1", 1), asked("q2", 2), asked("q3", 3)];
    await post(handle.url, "api/save", { annotations: [deleted, resolved, kept] });
    for (const id of ["q1", "q2", "q3"])
      await post(handle.url, "api/ask", { annotationId: id, messageId: `${id}-m1` });
    await post(handle.url, "api/ask", { path: "a.ts", lineNumber: 1, body: "why?" });
    // No agent was listening; meanwhile the reviewer deletes q1 and resolves q2.
    await post(handle.url, "api/save", {
      annotations: [{ ...resolved, status: "resolved" }, kept],
    });
    const ev = (await awaitEvent(handle.url).then((r) => r.json())) as {
      question: { body: string };
      questions: Array<{ body: string }>;
    };
    assert.deepEqual(
      ev.questions.map((q) => q.body),
      ["q3?", "why?"],
    );
    assert.equal(ev.question.body, "q3?", "the singular is the oldest one still asked");

    // When every queued question went away, the agent waits for the next event instead.
    await post(handle.url, "api/ask", { annotationId: "q3", messageId: "q3-m1" });
    await post(handle.url, "api/save", { annotations: [] });
    const none = await awaitEvent(handle.url, "?timeout=1");
    assert.equal(none.status, 204);
  });
});

test("a UI ask on an annotation, or a question, the review doesn't have is a 404", async () => {
  await withQuestionDesk(async (handle) => {
    for (const body of [
      { annotationId: "nope", messageId: "q1-m1" },
      { annotationId: "q1", messageId: "nope" },
      // a1's opening message is a change request, not a question.
      { annotationId: "a1", messageId: "a1-m1" },
    ]) {
      const res = await post(handle.url, "api/ask", body);
      assert.equal(res.status, 404, JSON.stringify(body));
    }
    assert.equal((await getState(handle.url)).queuedQuestions, 0, "nothing was asked");
  });
});

// ── Turning a change request into a question, and back ──────────────────────────────────────────
// A change request on a.ts:1 the agent replied to, as the tab saves it.
const requested: ReviewComment = {
  id: "c1",
  path: "a.ts",
  side: "additions",
  lineNumber: 1,
  body: "Rename this",
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:00.000Z",
  status: "open",
  intent: "action",
  role: "user",
};
const replied: ReviewComment = {
  ...requested,
  id: "r1",
  body: "Renamed",
  createdAt: "2026-01-01T00:01:00.000Z",
  updatedAt: "2026-01-01T00:01:00.000Z",
  intent: "note",
  role: "agent",
};
type ReviewEvent = { kind: string; result: ReviewResult };

test("a Sent change request turned into a question reaches the parked await, and stays open until answered afresh", async () => {
  await withServer(async (handle) => {
    await post(handle.url, "api/send", { comments: [requested, replied] });
    const first = (await awaitEvent(handle.url).then((r) => r.json())) as ReviewEvent;
    assert.deepEqual(
      first.result.codeChangeRequests.map((c) => c.body),
      ["Rename this"],
    );

    const parked = awaitEvent(handle.url).then((r) => r.json());
    for (let i = 0; i < 100 && !(await getState(handle.url)).agentListening; i++)
      await new Promise((r) => setTimeout(r, 10));
    // The tab saves the turn, then asks for it by id.
    const asked = { ...requested, intent: "question", askedAt: "2026-01-01T00:05:00.000Z" };
    await post(handle.url, "api/save", { comments: [asked, replied] });
    assert.equal((await post(handle.url, "api/ask", { id: "c1" })).status, 200);
    const question = {
      lane: "code",
      path: "a.ts",
      lineNumber: 1,
      side: "additions",
      body: "Rename this",
      mode: "repo",
      session: "s",
    };
    assert.deepEqual(await parked, { kind: "question", question, questions: [question] });

    // Sent before the agent answers: the reply from before the turn doesn't answer it.
    await post(handle.url, "api/send", { comments: [asked, replied] });
    const next = (await awaitEvent(handle.url).then((r) => r.json())) as ReviewEvent;
    assert.deepEqual(next.result.codeChangeRequests, []);
    assert.deepEqual(next.result.openQuestions, [question]);
  });
});

test("a queued question turned into a change request, resolved or deleted is withdrawn; the change request goes with the next Send", async () => {
  await withServer(async (handle) => {
    const question = (id: string, lineNumber: number) => ({
      ...requested,
      id,
      lineNumber,
      body: `${id}?`,
      intent: "question",
    });
    const [turned, resolved, deleted, kept] = [
      question("c1", 1),
      question("c2", 2),
      question("c3", 3),
      question("c4", 4),
    ];
    await post(handle.url, "api/save", { comments: [turned, resolved, deleted, kept] });
    for (const id of ["c1", "c2", "c3", "c4"]) await post(handle.url, "api/ask", { id });
    assert.equal((await getState(handle.url)).queuedQuestions, 4);
    // No agent was listening; meanwhile the reviewer turns c1 into a change request, resolves c2
    // and deletes c3.
    await post(handle.url, "api/save", {
      comments: [{ ...turned, intent: "action" }, { ...resolved, status: "resolved" }, kept],
    });
    assert.equal((await getState(handle.url)).queuedQuestions, 1, "withdrawn as the save lands");
    const ev = (await awaitEvent(handle.url).then((r) => r.json())) as {
      questions: Array<{ body: string }>;
    };
    assert.deepEqual(
      ev.questions.map((q) => q.body),
      ["c4?"],
    );

    await post(handle.url, "api/send", { comments: [{ ...turned, intent: "action" }] });
    const review = (await awaitEvent(handle.url).then((r) => r.json())) as ReviewEvent;
    assert.equal(review.kind, "review", "no question was left to deliver first");
    assert.deepEqual(
      review.result.codeChangeRequests.map((c) => c.body),
      ["c1?"],
    );
    assert.deepEqual(review.result.openQuestions, []);
  });
});

test("a queued question whose file a reload drops from the diff is still delivered", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "galley-dropped-"));
  const oldHome = process.env.HOME;
  process.env.HOME = root;
  const g = (args: string[]) => execFileSync("git", args, { cwd: root }).toString();
  g(["init", "-q"]);
  g(["config", "user.email", "t@t.co"]);
  g(["config", "user.name", "tester"]);
  await writeFile(path.join(root, "a.ts"), "one\n");
  await writeFile(path.join(root, "b.ts"), "one\n");
  g(["add", "."]);
  g(["commit", "-qm", "init"]);
  await writeFile(path.join(root, "a.ts"), "two\n");
  await writeFile(path.join(root, "b.ts"), "two\n");
  const st = await buildReviewState(root, { session: "s" });
  const handle = await startServer({ state: st!, open: false, idleTimeoutMs: 0 });
  try {
    const asked = { ...requested, path: "b.ts", body: "Why two?", intent: "question" };
    await post(handle.url, "api/save", { comments: [asked] });
    assert.equal((await post(handle.url, "api/ask", { id: "c1" })).status, 200);
    // No agent was listening; meanwhile the agent reverts b.ts, so the reload drops the thread,
    // and the tab's next save no longer carries it.
    g(["checkout", "--", "b.ts"]);
    await post(handle.url, "api/reload", {});
    await post(handle.url, "api/save", { comments: [] });
    const ev = (await awaitEvent(handle.url, "?timeout=1").then((r) => r.json())) as {
      questions: Array<{ path: string; body: string }>;
    };
    assert.deepEqual(
      ev.questions.map((q) => [q.path, q.body]),
      [["b.ts", "Why two?"]],
    );
  } finally {
    handle.server.close();
    process.env.HOME = oldHome;
    await rm(root, { recursive: true, force: true });
  }
});

test("a reset withdraws the queued questions whose threads it clears", async () => {
  await withQuestionDesk(async (handle, st) => {
    st.mode = "pr"; // no working-tree index for the reset to restore
    await post(handle.url, "api/save", { comments: [{ ...requested, intent: "question" }] });
    await post(handle.url, "api/ask", { id: "c1" });
    await post(handle.url, "api/ask", { annotationId: "q1", messageId: "q1-m1" });
    await post(handle.url, "api/ask", { path: "a.ts", lineNumber: 1, body: "why?" });
    assert.equal((await post(handle.url, "api/reset", {})).status, 200);
    const ev = (await awaitEvent(handle.url).then((r) => r.json())) as {
      questions: Array<{ body: string }>;
    };
    assert.deepEqual(
      ev.questions.map((q) => q.body),
      ["why?"],
    );
  });
});

test("asking the same message again while its question sits queued queues it once", async () => {
  await withQuestionDesk(async (handle) => {
    await post(handle.url, "api/save", { comments: [{ ...requested, intent: "question" }] });
    // Turned into a change request and back within one save window: the save in between never
    // lands, so the first ask is still queued when the second arrives.
    for (const body of [
      { id: "c1" },
      { id: "c1" },
      { annotationId: "q1", messageId: "q1-m1" },
      { annotationId: "q1", messageId: "q1-m1" },
    ])
      await post(handle.url, "api/ask", body);
    assert.equal((await getState(handle.url)).queuedQuestions, 2);
    const ev = (await awaitEvent(handle.url).then((r) => r.json())) as {
      questions: Array<{ body: string }>;
    };
    assert.deepEqual(
      ev.questions.map((q) => q.body),
      ["Rename this", "Why is this a draft?"],
    );
  });
});

test("a code ask by id names a saved, open question of the reviewer's, or is a 404", async () => {
  await withServer(async (handle) => {
    await post(handle.url, "api/save", {
      comments: [
        requested,
        replied,
        { ...requested, id: "c2", intent: "question", status: "resolved" },
      ],
    });
    for (const id of ["nope", "c1", "r1", "c2"]) {
      const res = await post(handle.url, "api/ask", { id });
      assert.equal(res.status, 404, id);
    }
    assert.equal((await getState(handle.url)).queuedQuestions, 0, "nothing was asked");
  });
});

test("the agent's UI reply joins the annotation's thread, survives a save that lacks it, and clears the activity line", async () => {
  await withQuestionDesk(async (handle, st) => {
    await post(handle.url, "api/status", { body: "Reading the page…" });
    const res = await post(handle.url, "api/ui-comment", {
      annotationId: "q1",
      body: "  It is saved as a draft until Publish.  ",
    });
    assert.equal(res.status, 200);
    const { commentId } = (await res.json()) as { commentId: string };
    type Poll = {
      agentActivity: unknown;
      annotations: Array<{
        id: string;
        comments: Array<{ id: string; role: string; body: string }>;
      }>;
    };
    const thread = async () =>
      ((await fetch(`${handle.url}api/poll`).then((r) => r.json())) as Poll).annotations
        .find((a) => a.id === "q1")!
        .comments.map((m) => [m.role, m.body]);
    assert.deepEqual(await thread(), [
      ["user", "Why is this a draft?"],
      ["agent", "It is saved as a draft until Publish."],
    ]);
    assert.equal((await getState(handle.url)).agentActivity, null, "the reply cleared activity");
    // The tab saves before its next poll has brought the reply in: the reply stays.
    await post(handle.url, "api/save", { annotations: [uiQuestion(), uiAnnotation("a1")] });
    assert.deepEqual((await thread()).at(-1), ["agent", "It is saved as a draft until Publish."]);
    assert.equal(st.annotations![0]!.comments.at(-1)!.id, commentId);
  });
});

test("a UI reply to an annotation the review doesn't have is a 404; an empty one is a 422", async () => {
  await withQuestionDesk(async (handle) => {
    const unknown = await post(handle.url, "api/ui-comment", { annotationId: "nope", body: "x" });
    assert.equal(unknown.status, 404);
    assert.match(((await unknown.json()) as { error: string }).error, /nope/);
    const empty = await post(handle.url, "api/ui-comment", { annotationId: "q1", body: "  " });
    assert.equal(empty.status, 422);
  });
});

test("send survives bodies beyond the old 5 MB cap and merges only the reviewer slice", async () => {
  await withServer(async (handle, _root, st) => {
    // Regression: pre-0.6.2 tabs post the entire ReviewState on Send, and a big PR desk
    // crosses 5 MB — readBody threw before the result was built, so no artifact and no
    // event ("Could not send review") while the slice-only auto-saves kept succeeding.
    const body = {
      ...(await getState(handle.url)),
      rawDiff: "x".repeat(6_000_000), // push the body well past the old cap
      reviewedFiles: ["a.ts"],
      overallNote: "ship it",
    };
    const sent = (await post(handle.url, "api/send", body).then((r) => r.json())) as {
      sent?: boolean;
      resultJson?: string;
    };
    assert.equal(sent.sent, true);
    // Only the reviewer-owned slice merges; server-authoritative fields stay untouched.
    assert.deepEqual(st.reviewedFiles, ["a.ts"]);
    assert.equal(st.rawDiff, "");
    // overallNote rides into the result but never onto the persisted state.
    const result = JSON.parse(await readFile(sent.resultJson!, "utf8")) as {
      overallNote?: string;
    };
    assert.equal(result.overallNote, "ship it");
    assert.equal("overallNote" in st, false);
  });
});

test("save strips transient desk-status keys so they never persist on state", async () => {
  await withServer(async (handle, _root, st) => {
    const payload = await getState(handle.url);
    // The UI posts its copy of the /api/state payload back — transient keys ride along.
    await post(handle.url, "api/save", {
      ...payload,
      agentActivity: { body: "leak", at: "t" },
      queuedQuestions: 9,
      agentRecentlyActive: true,
    });
    assert.equal("agentActivity" in st, false);
    assert.equal("agentListening" in st, false);
    assert.equal("agentRecentlyActive" in st, false);
    assert.equal("queuedQuestions" in st, false);
    assert.equal("queuedReviews" in st, false);
  });
});

test("save merges the reviewer-owned slice and leaves server-owned state authoritative", async () => {
  await withServer(async (handle, _root, st) => {
    st.rawDiff = "SERVER DIFF";
    // The real slim wire: only reviewer-owned fields, no rawDiff and no file contents.
    const res = await post(handle.url, "api/save", {
      decisions: [
        {
          key: "a.ts:k1",
          status: "accepted",
          path: "a.ts",
          lineNumber: 1,
          side: "additions",
          title: "t",
        },
      ],
      comments: [],
      reviewedFiles: ["a.ts"],
      reviewedFileHashes: { "a.ts": "H" },
      decisionFiles: ["a.ts"],
    });
    assert.equal(res.status, 200);
    assert.deepEqual(st.reviewedFiles, ["a.ts"]);
    assert.deepEqual(st.decisionFiles, ["a.ts"]);
    assert.equal(st.decisions?.[0]?.status, "accepted");
    // Server-owned fields are untouched — the wire never carried them.
    assert.equal(st.rawDiff, "SERVER DIFF");
    assert.equal(st.files.length, 1);
    assert.equal(st.files[0]?.contentHash, "H");
  });
});

test("save from a stale full-state tab ignores server-owned fields in the body", async () => {
  await withServer(async (handle, _root, st) => {
    const before = st.files[0]!.contentHash;
    // A stale tab POSTs the whole old ReviewState (old shape, contents and all) — the server must
    // pick only the reviewer slice and leave its own files untouched.
    await post(handle.url, "api/save", {
      reviewedFiles: ["a.ts"],
      rawDiff: "CLIENT DIFF SHOULD BE IGNORED",
      baseDiffHash: "client-hash",
      files: [
        {
          path: "evil.ts",
          hunks: [],
          oldFile: { contents: "" },
          newFile: { contents: "x" },
          contentHash: "E",
        },
      ],
      id: "spoofed",
    });
    assert.deepEqual(st.reviewedFiles, ["a.ts"]);
    assert.equal(st.rawDiff, "");
    assert.equal(st.baseDiffHash, "base");
    assert.equal(st.id, "id");
    assert.equal(st.files.length, 1);
    assert.equal(st.files[0]?.contentHash, before);
  });
});

test("a save or Send the desk can't place says so, keeps the desk's verdicts and lands its comments", async () => {
  await withServer(async (handle, _root, st) => {
    st.reviewedFiles = ["a.ts"];
    const comment = (id: string) => ({
      id,
      role: "user",
      path: "a.ts",
      side: "additions",
      lineNumber: 1,
      body: id,
      status: "open",
      createdAt: "t",
      updatedAt: "t",
    });
    // A tab two diffs back: the desk remembers no diff it was made on.
    const old = { token: null, reloadGeneration: 0, baseDiffHash: "two diffs back" };
    const saved = await post(handle.url, "api/save", {
      reviewedFiles: [],
      comments: [comment("held")],
      seen: old,
    }).then((r) => r.json());
    assert.equal(saved.ok, true);
    assert.equal(saved.unplaced, true);
    assert.deepEqual(st.reviewedFiles, ["a.ts"], "the desk keeps its own sign-off");
    assert.deepEqual(
      st.comments.map((c) => c.id),
      ["held"],
      "the save's comments still land",
    );
    // The same verdicts the desk holds are nothing lost.
    const same = await post(handle.url, "api/save", {
      reviewedFiles: ["a.ts"],
      comments: [comment("held")],
      seen: old,
    }).then((r) => r.json());
    assert.equal(same.unplaced, undefined);
    // A save on the desk's own diff is taken as sent.
    const current = await post(handle.url, "api/save", {
      reviewedFiles: [],
      seen: { ...old, baseDiffHash: st.baseDiffHash },
    }).then((r) => r.json());
    assert.equal(current.unplaced, undefined);
    assert.deepEqual(st.reviewedFiles, []);
    const sent = await post(handle.url, "api/send", {
      reviewedFiles: ["a.ts"],
      comments: [comment("held"), comment("with the send")],
      seen: old,
    }).then((r) => r.json());
    assert.equal(sent.sent, true);
    assert.equal(sent.unplaced, true);
    assert.deepEqual(st.reviewedFiles, []);
    assert.equal(st.comments.length, 2);
  });
});

test("/api/stage: paths[] stages a move pair as a rename; legacy {path} still works (issue 02)", async () => {
  await withServer(async (handle, root, st) => {
    const g = (args: string[]) => execFileSync("git", args, { cwd: root }).toString();
    g(["init", "-q"]);
    g(["config", "user.email", "t@t.co"]);
    g(["config", "user.name", "tester"]);
    await writeFile(path.join(root, "old.ts"), "x\n");
    g(["add", "."]);
    g(["commit", "-qm", "init"]);
    // Plain mv: old.ts deleted in the worktree (still in HEAD), new.ts untracked. Plus an
    // unrelated untracked file to exercise the legacy single-path body.
    await rm(path.join(root, "old.ts"));
    await writeFile(path.join(root, "new.ts"), "x\n");
    await writeFile(path.join(root, "extra.ts"), "y\n");
    const post = (body: unknown) =>
      fetch(`${handle.url}api/stage`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      });
    assert.equal((await post({ path: "extra.ts" })).status, 200); // legacy single-path
    assert.equal((await post({ paths: ["old.ts", "new.ts"] })).status, 200); // move pair
    const porcelain = g(["status", "--porcelain"]);
    assert.match(porcelain, /R\s+old\.ts -> new\.ts/); // a staged rename, not add + delete
    assert.match(porcelain, /A\s+extra\.ts/);
    // stagedFiles records the review path once: the new path for the pair, plus the legacy file.
    assert.ok(st.stagedFiles.includes("new.ts"));
    assert.ok(st.stagedFiles.includes("extra.ts"));
    assert.ok(!st.stagedFiles.includes("old.ts"));
  });
});

test("/api/reload: a guide-declared move merges into a rename entry; a bad one is 422, desk untouched (issue 03)", async () => {
  await withServer(async (handle, root, st) => {
    const g = (args: string[]) => execFileSync("git", args, { cwd: root }).toString();
    g(["init", "-q"]);
    g(["config", "user.email", "t@t.co"]);
    g(["config", "user.name", "tester"]);
    await writeFile(path.join(root, "a.ts"), "l1\nl2\nl3\n");
    g(["add", "."]);
    g(["commit", "-qm", "init"]);
    // Plain mv + edit: a.ts deleted in the worktree, b.ts untracked with one changed line.
    await rm(path.join(root, "a.ts"));
    await writeFile(path.join(root, "b.ts"), "l1\nCHANGED\nl3\n");
    const reload = (guide: unknown) =>
      fetch(`${handle.url}api/reload`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ guide }),
      });
    // Declared move resolves → one rename-changed entry at b.ts, a.ts gone.
    const ok = await reload({
      overview: "o",
      files: [{ path: "b.ts", orientation: "moved and edited", movedFrom: "a.ts" }],
    });
    assert.equal(ok.status, 200);
    assert.ok(st.files.some((f) => f.path === "b.ts" && f.oldPath === "a.ts"));
    assert.ok(!st.files.some((f) => f.path === "a.ts"));
    // A movedFrom naming a file that isn't a deletion → 422, and the live desk is left as it was.
    const before = st.files.map((f) => f.path).sort();
    const bad = await reload({
      overview: "o",
      files: [{ path: "b.ts", orientation: "x", movedFrom: "ghost.ts" }],
    });
    assert.equal(bad.status, 422);
    assert.deepEqual(st.files.map((f) => f.path).sort(), before);
  });
});

test("/api/unstage reports the index entry it replaced and /api/restage puts exactly that back", async () => {
  await withServer(async (handle, root, st) => {
    const g = (args: string[]) => execFileSync("git", args, { cwd: root }).toString();
    g(["init", "-q"]);
    g(["config", "user.email", "t@t.co"]);
    g(["config", "user.name", "tester"]);
    await writeFile(path.join(root, "a.ts"), "v1\n");
    await writeFile(path.join(root, "b.ts"), "keep\n");
    g(["add", "."]);
    g(["commit", "-qm", "init"]);
    // a.ts: v2 staged, then a newer v3 in the working tree the reviewer never saw. b.ts: a staged
    // deletion, so its index has no entry at all.
    await writeFile(path.join(root, "a.ts"), "v2\n");
    g(["add", "a.ts"]);
    await writeFile(path.join(root, "a.ts"), "v3\n");
    g(["rm", "-q", "b.ts"]);
    st.stagedFiles = ["a.ts", "b.ts"];
    st.stagedChangeKeys = ["a.ts:k"];

    const unstage = async (p: string) =>
      (await (await post(handle.url, "api/unstage", { path: p })).json()) as { index?: unknown };
    const a = await unstage("a.ts");
    const b = await unstage("b.ts");
    assert.equal(g(["show", ":a.ts"]), "v1\n", "the Reset unstaged a.ts");
    assert.equal(b.index, null, "a staged deletion has no index entry");
    assert.equal(g(["ls-files", "b.ts"]).trim(), "b.ts", "the Reset put b.ts back in the index");
    assert.deepEqual(st.stagedFiles, []);

    const restage = (p: string, index: unknown, keys: string[] = []) =>
      post(handle.url, "api/restage", { path: p, index, staged: true, stagedChangeKeys: keys });
    assert.equal((await restage("a.ts", a.index, ["a.ts:k"])).status, 200);
    assert.equal((await restage("b.ts", b.index)).status, 200);
    assert.equal(g(["show", ":a.ts"]), "v2\n", "the staged content, not the working tree's v3");
    assert.equal(g(["ls-files", "b.ts"]).trim(), "", "the deletion is staged again");
    assert.deepEqual(st.stagedFiles, ["a.ts", "b.ts"]);
    assert.deepEqual(st.stagedChangeKeys, ["a.ts:k"]);

    // Anything but an entry /api/unstage could have reported is refused, index untouched.
    const bad = await restage("a.ts", { mode: "100644", oid: "v1; rm -rf" });
    assert.equal(bad.status, 422);
    assert.equal(g(["show", ":a.ts"]), "v2\n");
  });
});

// A desk on a temp repo whose f.txt was committed as `committed` (only staged, with `notInHead`)
// and is now `edited` in the working tree; `autocrlf` turns core.autocrlf on after the commit, and
// `attributes` writes a .gitattributes then.
// `move` posts a block route for a block of the desk's diff, by default with the content hash the
// desk has for it; `index` is f.txt as the index holds it.
async function withBlockDesk(
  committed: string,
  edited: string,
  run: (desk: {
    st: ReviewState;
    root: string;
    close: () => Promise<void>;
    url: string;
    g: (args: string[]) => string;
    move: (
      route: string,
      stableKey: string,
      contentHash?: string,
    ) => Promise<{ status: number; ok?: boolean; skipped?: boolean; code?: string }>;
    index: () => string;
  }) => Promise<void>,
  { notInHead = false, autocrlf = false, attributes = "" } = {},
) {
  const root = await mkdtemp(path.join(tmpdir(), "galley-blocks-"));
  const oldHome = process.env.HOME;
  process.env.HOME = root;
  const g = (args: string[]) => execFileSync("git", args, { cwd: root }).toString();
  g(["init", "-q"]);
  g(["config", "user.email", "t@t.co"]);
  g(["config", "user.name", "tester"]);
  g(["config", "core.autocrlf", "false"]);
  await writeFile(path.join(root, notInHead ? "other.txt" : "f.txt"), committed);
  g(["add", "."]);
  g(["commit", "-qm", "init"]);
  if (notInHead) {
    await writeFile(path.join(root, "f.txt"), committed);
    g(["add", "f.txt"]);
  }
  if (autocrlf) g(["config", "core.autocrlf", "true"]);
  if (attributes) await writeFile(path.join(root, ".gitattributes"), attributes);
  await writeFile(path.join(root, "f.txt"), edited);
  const st = await buildReviewState(root, { session: "s" });
  assert.ok(st, "built a review state for the working diff");
  const handle = await startServer({ state: st, open: false, idleTimeoutMs: 0 });
  const move = async (route: string, stableKey: string, contentHash?: string) => {
    const hash = contentHash ?? st.changes.find((c) => c.stableKey === stableKey)?.contentHash;
    const res = await post(handle.url, route, { path: "f.txt", stableKey, contentHash: hash });
    return { status: res.status, ...((await res.json()) as { skipped?: boolean; code?: string }) };
  };
  try {
    await run({
      st,
      root,
      url: handle.url,
      g,
      move,
      index: () => g(["show", ":f.txt"]),
      close: () => new Promise<void>((resolve) => handle.server.close(() => resolve())),
    });
  } finally {
    handle.server.close();
    process.env.HOME = oldHome;
    await rm(root, { recursive: true, force: true });
  }
}

const lines30 = Array.from({ length: 30 }, (_, i) => `l${i + 1}`);

test("guide edits reopen settled topics for Send and stale saves cannot settle the revision", async () => {
  await withBlockDesk("before\n", "after\n", async ({ st, root, url, g }) => {
    await writeFile(path.join(root, ".gitignore"), ".galley/\n");
    g(["add", ".gitignore"]);
    g(["commit", "-qm", "ignore desk output"]);
    const topic = {
      id: "call",
      title: "Initial call",
      recorded: "f.txt",
      body: 'Initial explanation.\n\n```options\n[{"label":"A","recommended":true},{"label":"B"}]\n```',
      covers: [{ path: "f.txt" }],
    };
    const guide: Guide = {
      overview: "o",
      stages: [{ id: "s", label: "S", groups: [{ id: "g", title: "G", topics: [topic] }] }],
    };
    const reload = async () => assert.equal((await post(url, "api/reload", { guide })).status, 200);
    const seen = async (desk: string): Promise<SaveStamp> => {
      const p = (await fetch(`${desk}api/poll`).then((r) => r.json())) as Omit<
        SaveStamp,
        "token"
      > & {
        uiProxy: { token: string } | null;
      };
      return {
        token: p.uiProxy?.token ?? null,
        reloadGeneration: p.reloadGeneration,
        baseDiffHash: p.baseDiffHash,
      };
    };
    const settleBody = async () => {
      const { coverHash: hash, textHash, revision } = st.topics!.call!;
      return {
        base: st.saveNumber ?? 0,
        changes: {
          settledTopics: { changed: [{ id: "call", hash, textHash, revision }], removed: [] },
        },
        seen: await seen(url),
      };
    };
    const settle = async () => {
      assert.equal((await post(url, "api/save", await settleBody())).status, 200);
      assert.equal(st.settledTopics?.call?.textHash, st.topics?.call?.textHash);
      assert.equal(st.topics?.call?.changed, undefined);
    };

    await reload();
    const cover = st.topics?.call?.coverHash;
    const checkRevision = async () => {
      const poll = await fetch(`${url}api/poll`).then((r) => r.json());
      assert.equal(poll.topicRevision, st.topicRevision);
      assert.equal(st.topics?.call?.revision, st.topicRevision);
    };
    const initialRevision = st.topicRevision!;
    guide.overview = "Overview revised";
    await reload();
    assert.equal(st.topicRevision, initialRevision);
    for (const edit of [
      () => (topic.title = "Revised call"),
      () => (topic.body = topic.body.replace("Initial explanation.", "New explanation.")),
      () =>
        (topic.body = topic.body.replace(
          '"A","recommended":true},{"label":"B"',
          '"A"},{"label":"B","recommended":true',
        )),
    ]) {
      await settle();
      const previousRevision: number = st.topicRevision!;
      edit();
      await reload();
      assert.equal(st.topicRevision, previousRevision + 1);
      await checkRevision();
      assert.equal(st.topics?.call?.coverHash, cover);
      assert.equal(st.topics?.call?.changed, "text");
      assert.deepEqual(st.settledTopics, {});
      const sent = await post(url, "api/send", {
        base: st.saveNumber,
        changes: {},
        seen: await seen(url),
        overallNote: "",
      });
      assert.equal(sent.status, 200);
      const event = (await awaitEvent(url, "?timeout=1").then((r) => r.json())) as AwaitEvent;
      assert.equal(event.kind, "review");
      assert.deepEqual(event.result.topics, { settled: [], todo: ["call"] });
    }
    await settle();
    const stale = await settleBody();
    const saved = await loadLatestReview(root, st.session);
    assert.ok(saved);
    const base = await buildReviewState(root, { session: st.session });
    assert.ok(base);
    const restarted = await mergeReviewState(base, saved);
    assert.deepEqual(restarted.settledTopics, st.settledTopics);
    assert.equal(restarted.topicRevision, st.topicRevision);
    const desk = await startServer({ state: restarted, open: false, idleTimeoutMs: 0 });
    try {
      topic.body += "\n\nA later revision.";
      assert.equal((await post(desk.url, "api/reload", { guide })).status, 200);
      assert.equal(restarted.topics?.call?.changed, "text");
      // The diff and save number still match. The old text identity alone must refuse this.
      const ack = await post(desk.url, "api/save", stale);
      assert.equal(ack.status, 200);
      assert.equal((await ack.json()).unplaced, true);
      assert.deepEqual(restarted.settledTopics, {});
      const { coverHash: hash, textHash, revision } = restarted.topics!.call!;
      const current = {
        base: restarted.saveNumber,
        changes: {
          settledTopics: { changed: [{ id: "call", hash, textHash, revision }], removed: [] },
        },
        seen: await seen(desk.url),
      };
      assert.equal((await post(desk.url, "api/save", current)).status, 200);
      assert.equal((await post(desk.url, "api/save", stale)).status, 200);
      assert.equal(restarted.settledTopics?.call?.textHash, textHash);
      await writeFile(path.join(root, "f.txt"), "before\n");
      assert.equal((await post(desk.url, "api/reload", {})).status, 200);
      assert.equal(restarted.topics?.call?.changed, "code");
      assert.deepEqual(restarted.settledTopics, {});
    } finally {
      desk.server.close();
    }
  });
});

test("the desk refuses a replayed topic save after the wording changes and returns", async () => {
  await withBlockDesk("before\n", "after\n", async ({ st, url, root, g }) => {
    await writeFile(path.join(root, ".gitignore"), ".galley/\n");
    g(["add", ".gitignore"]);
    g(["commit", "-qm", "ignore desk output"]);
    const topic = {
      id: "call",
      title: "Original",
      body: "Body",
      recorded: "f.txt",
      covers: [{ path: "f.txt" }],
    };
    const other = { ...topic, id: "other", title: "Another call" };
    const guide = {
      overview: "Overview",
      stages: [{ id: "s", label: "S", groups: [{ id: "g", title: "G", topics: [topic, other] }] }],
    };
    const reload = async () => assert.equal((await post(url, "api/reload", { guide })).status, 200);
    await reload();
    const { coverHash: hash, textHash, revision } = st.topics!.call!;
    const original = { id: "call", hash, textHash, revision, settlementId: "original" };
    const comment = { id: "note", role: "user", path: "f.txt", body: "Keep this note" };
    const seen = { token: null, reloadGeneration: 1, baseDiffHash: st.baseDiffHash };
    const delta = {
      base: st.saveNumber ?? 0,
      seen,
      changes: {
        settledTopics: { changed: [original], removed: [] },
        comments: { changed: [comment], removed: [] },
      },
    };
    assert.equal((await post(url, "api/save", delta)).status, 200);
    assert.equal(st.settledTopics?.call?.settlementId, "original");
    topic.title = "Different wording";
    await reload();
    topic.title = "Original";
    await reload();
    assert.equal(st.topics?.call?.textHash, textHash);
    assert.notEqual(st.topics?.call?.revision, revision);
    assert.deepEqual(st.settledTopics, {});
    for (const body of [
      delta,
      { seen, settledTopics: { call: original } },
      {
        ...delta,
        changes: {
          settledTopics: { removed: [], changed: [{ ...original, revision: undefined }] },
        },
      },
      { seen, settledTopics: { call: { ...original, revision: undefined } } },
    ]) {
      const replay = await post(url, "api/save", body);
      assert.equal(replay.status, 200);
      assert.equal((await replay.json()).unplaced, true);
      assert.deepEqual(st.settledTopics, {});
      assert.equal(st.comments[0]?.id, "note");
    }
    const sent = await post(url, "api/send", {});
    assert.equal(sent.status, 200);
    const event = (await awaitEvent(url, "?timeout=1").then((r) => r.json())) as AwaitEvent;
    assert.equal(event.kind, "review");
    assert.deepEqual(event.result.topics, { settled: [], todo: ["call", "other"] });

    const fresh = { ...original, revision: st.topics!.call!.revision, settlementId: "fresh" };
    const beforeOtherEdit = st.topicRevision!;
    other.title = "Another revised call";
    await reload();
    assert.equal(st.topicRevision, beforeOtherEdit + 1);
    assert.equal(st.topics!.call!.revision, fresh.revision);
    const saved = await post(url, "api/save", {
      ...delta,
      base: st.saveNumber,
      changes: { settledTopics: { changed: [fresh], removed: [] } },
    });
    assert.equal(saved.status, 200);
    assert.equal(st.settledTopics?.call?.settlementId, "fresh");
  });
});

// lines30 with the given edits made: lines inserted after a line, a line replaced, a line gone.
const edit30 = (edits: { a?: true; ten?: string; x?: true; d?: true }, eol = "\n") =>
  lines30
    .flatMap((l) => {
      if (l === "l3" && edits.a) return [l, "A1", "A2"];
      if (l === "l10" && edits.ten) return [edits.ten];
      if (l === "l20" && edits.x) return [l, "X1"];
      if (l === "l25" && edits.d) return [];
      return [l];
    })
    .join(eol) + eol;
const [A, TEN, X, D] = [
  "additions:4:0:2",
  "additions:12:1:1",
  "additions:23:0:1",
  "deletions:25:1:0",
];

test("/api/stage-change and /api/unstage-change put exactly one block in or out of the index as it stands", async () => {
  const all = { a: true, ten: "TEN", x: true, d: true } as const;
  await withBlockDesk(edit30({}), edit30(all), async ({ st, root, url, move, index }) => {
    assert.deepEqual(
      st.changes.map((c) => c.stableKey),
      [A, TEN, X, D],
    );
    // Every block below another pending one: each lands at its own place, whatever is staged above.
    assert.deepEqual(await move("api/stage-change", X), { status: 200, ok: true, skipped: false });
    assert.equal(index(), edit30({ x: true }), "X1 goes after l20, not two lines lower");
    assert.equal((await move("api/stage-change", A)).skipped, false);
    assert.equal(index(), edit30({ a: true, x: true }));
    assert.equal((await move("api/stage-change", D)).skipped, false);
    assert.equal(index(), edit30({ a: true, x: true, d: true }), "a pure deletion is staged");
    assert.equal((await move("api/stage-change", A)).skipped, true, "already staged");
    assert.equal(index(), edit30({ a: true, x: true, d: true }));
    assert.deepEqual(st.stagedChangeKeys, [`f.txt:${X}`, `f.txt:${A}`, `f.txt:${D}`]);

    // Out again below a staged addition, and back in.
    assert.equal((await move("api/unstage-change", X)).skipped, false);
    assert.equal(index(), edit30({ a: true, d: true }));
    assert.equal((await move("api/unstage-change", D)).skipped, false);
    assert.equal(index(), edit30({ a: true }), "the deleted line is back at l25");
    assert.equal((await move("api/unstage-change", TEN)).skipped, true, "never staged");
    assert.deepEqual(st.stagedChangeKeys, [`f.txt:${A}`]);
    assert.equal((await move("api/stage-change", D)).skipped, false);
    assert.equal((await move("api/stage-change", X)).skipped, false);
    assert.equal(index(), edit30({ a: true, x: true, d: true }));

    // The working tree moved on at a block: no index write, a conflict.
    await writeFile(path.join(root, "f.txt"), edit30({ ...all, ten: "TEN!" }));
    const conflict = await move("api/stage-change", TEN);
    assert.deepEqual([conflict.status, conflict.code], [409, "PATCH_CONFLICT"]);
    assert.equal(index(), edit30({ a: true, x: true, d: true }));

    const elsewhere = await post(url, "api/stage-change", {
      path: "../f.txt",
      stableKey: A,
      contentHash: "h",
    });
    assert.equal(elsewhere.status, 404);
    // A staged desk's blocks are in the index already; pr mode has no index to stage into.
    st.staged = true;
    assert.equal((await move("api/stage-change", TEN)).skipped, true);
    assert.equal((await move("api/unstage-change", A)).status, 409);
    st.staged = false;
    st.mode = "pr";
    assert.equal((await move("api/stage-change", TEN)).status, 409);
    assert.equal((await move("api/unstage-change", A)).status, 409);
    assert.equal(index(), edit30({ a: true, x: true, d: true }));
  });
});

test("a block route refuses a block the desk's diff has moved on from, writing nothing", async () => {
  const committed = lines30.join("\n") + "\n";
  const withNew = (first: boolean) =>
    lines30.flatMap((l) => (l === "l3" && first ? [l, "N1"] : l === "l20" ? [l, "N2"] : [l]));
  const edited = (first: boolean) => withNew(first).join("\n") + "\n";
  await withBlockDesk(committed, edited(true), async ({ st, root, url, move, index }) => {
    const hashOf = (key: string) => st.changes.find((c) => c.stableKey === key)?.contentHash;
    const [n1, n2] = [hashOf("additions:4:0:1"), hashOf("additions:22:0:1")];
    // The agent drops N1 and the desk reloads: N2 moves up to line 21.
    await writeFile(path.join(root, "f.txt"), edited(false));
    assert.equal((await post(url, "api/reload", {})).status, 200);
    assert.deepEqual(
      st.changes.map((c) => c.stableKey),
      ["additions:21:0:1"],
    );
    for (const [key, hash] of [
      ["additions:4:0:1", n1],
      ["additions:22:0:1", n2],
      ["additions:21:0:1", "another content"],
      ["additions:21:0:1", undefined],
    ] as const) {
      const res = await move("api/stage-change", key, hash ?? "");
      assert.deepEqual([res.status, res.code], [409, "STALE_CHANGE"], key);
      // Nothing of that content is staged: a clean no-op.
      assert.equal((await move("api/unstage-change", key, hash ?? "")).skipped, true);
    }
    assert.equal(index(), committed, "nothing staged");
    assert.deepEqual(st.stagedChangeKeys ?? [], []);
    assert.equal((await move("api/stage-change", "additions:21:0:1", n2)).skipped, false);
    assert.equal(index(), edited(false));
  });
});

test("a reload to an empty diff clears coverage totals", async () => {
  await withBlockDesk("before\n", "after\n", async ({ st, root, url, g }) => {
    await writeFile(path.join(root, ".gitignore"), ".galley/\n");
    g(["add", ".gitignore"]);
    g(["commit", "-qm", "ignore desk output"]);
    const guide: Guide = {
      overview: "o",
      stages: [
        {
          id: "s",
          label: "S",
          groups: [
            {
              id: "g",
              title: "G",
              topics: [
                {
                  id: "call",
                  title: "Call",
                  recorded: "f.txt",
                  body: "Explanation",
                  covers: [{ path: "f.txt" }],
                },
              ],
            },
          ],
        },
      ],
    };
    assert.equal((await post(url, "api/reload", { guide })).status, 200);
    assert.ok(st.coverage!.totalLines > 0);
    await writeFile(path.join(root, "f.txt"), "before\n");
    assert.equal((await post(url, "api/reload", {})).status, 200);
    assert.deepEqual(
      [
        st.coverage!.totalLines,
        st.coverage!.topicLines,
        st.coverage!.skimmedLines,
        st.coverage!.uncoveredLines,
      ],
      [0, 0, 0, 0],
    );
  });
});

test("a reload to an empty diff keeps a split file's parts for when its blocks come back", async () => {
  const committed = lines30.join("\n") + "\n";
  const edited = lines30.map((l) => (l === "l3" || l === "l20" ? `${l}!` : l)).join("\n") + "\n";
  await withBlockDesk(committed, edited, async ({ st, root, url, g }) => {
    // The desk's own files (HOME is the repo here) stay out of the diff, so reverting empties it.
    await writeFile(path.join(root, ".gitignore"), ".galley/\n");
    g(["add", ".gitignore"]);
    g(["commit", "-qm", "ignore"]);
    const part = (title: string, at: number) => ({
      path: "f.txt",
      category: title,
      orientation: title,
      part: { title, lines: [at] },
    });
    const guide = { overview: "o", files: [part("Top", 3), part("Bottom", 20)] };
    assert.equal((await post(url, "api/reload", { guide })).status, 200);
    const parts = () => st.changes.map((c) => [c.lineNumber, c.part ?? "rest"]);
    assert.deepEqual(parts(), [
      [3, 0],
      [20, 1],
    ]);
    // The agent reverts every edit, then makes them again.
    await writeFile(path.join(root, "f.txt"), committed);
    const empty = (await (await post(url, "api/reload", {})).json()) as { empty?: boolean };
    assert.equal(empty.empty, true);
    await writeFile(path.join(root, "f.txt"), edited);
    assert.equal((await post(url, "api/reload", {})).status, 200);
    assert.deepEqual(parts(), [
      [3, 0],
      [20, 1],
    ]);
  });
});

test("a guide swap while the desk has no blocks drops the old guide's parts from the carry", async () => {
  const committed = lines30.join("\n") + "\n";
  const edited = lines30.map((l) => (l === "l3" || l === "l20" ? `${l}!` : l)).join("\n") + "\n";
  // The desk's own files (HOME is the repo here) stay in the diff as untracked: reverting every
  // edit leaves a diff without blocks, onto which a new guide can attach.
  await withBlockDesk(committed, edited, async ({ st, root, url }) => {
    const part = (title: string, at: number) => ({
      path: "f.txt",
      category: title,
      orientation: title,
      part: { title, lines: [at] },
    });
    const split = { overview: "o", files: [part("Top", 3), part("Bottom", 20)] };
    assert.equal((await post(url, "api/reload", { guide: split })).status, 200);
    await writeFile(path.join(root, "f.txt"), committed);
    assert.equal((await post(url, "api/reload", {})).status, 200);
    assert.equal(st.changes.length, 0);
    const whole = { overview: "o", files: [{ path: "f.txt", orientation: "The file." }] };
    assert.equal((await post(url, "api/reload", { guide: whole })).status, 200);
    await writeFile(path.join(root, "f.txt"), edited);
    assert.equal((await post(url, "api/reload", {})).status, 200);
    assert.deepEqual(
      st.changes.map((c) => [c.lineNumber, c.part ?? "rest"]),
      [
        [3, "rest"],
        [20, "rest"],
      ],
    );
  });
});

test("block staging keeps CRLF line endings, both ways", async () => {
  const crlf = "\r\n";
  await withBlockDesk(
    edit30({}, crlf),
    edit30({ a: true, ten: "TEN" }, crlf),
    async ({ st, move, index }) => {
      const [a, ten] = st.changes.map((c) => c.stableKey) as [string, string];
      assert.equal((await move("api/stage-change", ten)).skipped, false);
      assert.equal((await move("api/stage-change", a)).skipped, false);
      assert.equal(index(), edit30({ a: true, ten: "TEN" }, crlf));
      assert.equal((await move("api/unstage-change", ten)).skipped, false);
      assert.equal(index(), edit30({ a: true }, crlf));
      assert.equal((await move("api/unstage-change", a)).skipped, false);
      assert.equal(index(), edit30({}, crlf));
    },
  );
});

test("block staging keeps a last line without a line ending, both ways", async () => {
  // Appending after a last line without one changes that line too: it gains the line ending.
  await withBlockDesk("l1\nl2\nl3", "l1\nl2\nl3\nl4", async ({ st, move, index }) => {
    const [append] = st.changes.map((c) => c.stableKey) as [string];
    assert.equal((await move("api/stage-change", append)).skipped, false);
    assert.equal(index(), "l1\nl2\nl3\nl4");
    assert.equal((await move("api/unstage-change", append)).skipped, false);
    assert.equal(index(), "l1\nl2\nl3");
  });
  await withBlockDesk("l1\nl2\nl3", "l1\nL2\nl3", async ({ st, move, index }) => {
    const [edit] = st.changes.map((c) => c.stableKey) as [string];
    assert.equal((await move("api/stage-change", edit)).skipped, false);
    assert.equal(index(), "l1\nL2\nl3");
  });
  // A block that only adds the missing line ending is a real stage, not a no-op.
  await withBlockDesk("a\nb", "a\nb\n", async ({ st, move, index }) => {
    const [ending] = st.changes.map((c) => c.stableKey) as [string];
    assert.equal((await move("api/stage-change", ending)).skipped, false);
    assert.equal(index(), "a\nb\n");
    assert.equal((await move("api/stage-change", ending)).skipped, true);
    assert.equal((await move("api/unstage-change", ending)).skipped, false);
    assert.equal(index(), "a\nb");
  });
});

test("an unstage finds its block among what is staged, after other stages and a reload", async () => {
  const committed = edit30({});
  await withBlockDesk(committed, edit30({ a: true, ten: "TEN", x: true }), async (desk) => {
    const { st, url, move, index } = desk;
    const hashA = st.changes.find((c) => c.stableKey === A)!.contentHash!;
    assert.equal((await move("api/stage-change", A)).skipped, false);
    // The reload drops A from the working-tree diff: it's staged.
    assert.equal((await post(url, "api/reload", {})).status, 200);
    assert.deepEqual(
      st.changes.map((c) => c.stableKey),
      [TEN, "additions:23:0:1"],
    );
    assert.equal((await move("api/stage-change", TEN)).skipped, false);
    assert.equal(index(), edit30({ a: true, ten: "TEN" }));
    // TEN's old line comes back from HEAD at its place below A's staged lines.
    assert.equal((await move("api/unstage-change", TEN)).skipped, false);
    assert.equal(index(), edit30({ a: true }));
    // A is no block of the desk's diff any more, but it is staged: found by its content.
    assert.equal((await move("api/unstage-change", A, hashA)).skipped, false);
    assert.equal(index(), committed);
    assert.equal((await move("api/unstage-change", A, hashA)).skipped, true);
  });
});

test("an unstage tells identical staged blocks apart by the line its key names", async () => {
  const committed = edit30({});
  const dup = (at: string[]) =>
    lines30.flatMap((l) => (at.includes(l) ? [l, "dup"] : [l])).join("\n") + "\n";
  await withBlockDesk(committed, dup(["l5", "l15"]), async ({ st, move, index }) => {
    const [first, second] = st.changes.map((c) => c.stableKey) as [string, string];
    assert.deepEqual([first, second], ["additions:6:0:1", "additions:17:0:1"]);
    assert.equal((await move("api/stage-change", first)).skipped, false);
    assert.equal((await move("api/stage-change", second)).skipped, false);
    assert.equal((await move("api/unstage-change", second)).skipped, false);
    assert.equal(index(), dup(["l5"]));
    assert.equal((await move("api/unstage-change", first)).skipped, false);
    assert.equal(index(), committed);
  });
});

test("an unstage refuses a block merged with another staged change, and keeps its record", async () => {
  const committed = edit30({});
  const lines = (ten: boolean, eleven: boolean) =>
    lines30
      .map((l) => (l === "l10" && ten ? "TEN" : l === "l11" && eleven ? "ELEVEN" : l))
      .join("\n") + "\n";
  await withBlockDesk(committed, lines(true, false), async ({ st, root, url, move, index }) => {
    const ten = st.changes[0]!;
    assert.equal((await move("api/stage-change", ten.stableKey!)).skipped, false);
    // The agent edits the next line and reloads; staging it merges both in the index.
    await writeFile(path.join(root, "f.txt"), lines(true, true));
    assert.equal((await post(url, "api/reload", {})).status, 200);
    const [eleven] = st.changes.map((c) => c.stableKey) as [string];
    assert.equal((await move("api/stage-change", eleven)).skipped, false);
    assert.equal(index(), lines(true, true));
    for (const [key, hash] of [
      [eleven, undefined],
      [ten.stableKey!, ten.contentHash],
    ] as const) {
      const res = await move("api/unstage-change", key, hash);
      assert.deepEqual([res.status, res.code], [409, "PATCH_CONFLICT"], key);
    }
    assert.equal(index(), lines(true, true));
    assert.ok(st.stagedChangeKeys?.includes(`f.txt:${eleven}`), "still staged, still recorded");
  });
});

test("an unstage leaves alone an identical block the user staged elsewhere", async () => {
  const committed = edit30({});
  const dup = (at: string[]) =>
    lines30.flatMap((l) => (at.includes(l) ? [l, "dup"] : [l])).join("\n") + "\n";
  await withBlockDesk(committed, dup(["l5", "l15"]), async ({ st, root, g, move, index }) => {
    // The user stages the first dup themselves; the desk never staged the second.
    const oid = execFileSync("git", ["hash-object", "-w", "--stdin"], {
      cwd: root,
      input: dup(["l5"]),
    })
      .toString()
      .trim();
    g(["update-index", "--cacheinfo", `100644,${oid},f.txt`]);
    const second = st.changes[1]!.stableKey!;
    assert.equal((await move("api/unstage-change", second)).skipped, true);
    assert.equal(index(), dup(["l5"]));
  });
});

test("block staging normalizes line endings as an explicit text attribute does", async () => {
  const crlf = "\r\n";
  const committed = edit30({}, crlf);
  await withBlockDesk(
    committed,
    edit30({ ten: "TEN" }, crlf),
    async ({ st, g, move, index }) => {
      // `* text` renormalizes the CRLF file: every line is a change, and staging writes LF.
      const [all] = st.changes.map((c) => c.stableKey) as [string];
      assert.equal((await move("api/stage-change", all)).skipped, false);
      assert.equal(index(), edit30({ ten: "TEN" }));
      assert.equal(
        g(["ls-files", "-s", "f.txt"]).split(/\s+/)[1],
        g(["hash-object", "f.txt"]).trim(),
      );
      assert.equal((await move("api/unstage-change", all)).skipped, false);
      assert.equal(index(), committed);
    },
    { attributes: "* text\n" },
  );
});

test("a file new to the index unstages only whole", async () => {
  const committed = "a\nb\nc\n";
  const edited = "a\nB\nc\n";
  await withBlockDesk(
    committed,
    edited,
    async ({ st, move, index }) => {
      const [edit] = st.changes.map((c) => c.stableKey) as [string];
      assert.equal((await move("api/stage-change", edit)).skipped, false);
      assert.equal(index(), edited);
      const res = await move("api/unstage-change", edit);
      assert.deepEqual([res.status, res.code], [409, "PATCH_CONFLICT"]);
      assert.equal(index(), edited);
    },
    { notInHead: true },
  );
});

test("block staging keeps a CRLF file's line endings under core.autocrlf", async () => {
  const crlf = "\r\n";
  const committed = edit30({}, crlf);
  const edited = edit30({ ten: "TEN" }, crlf);
  await withBlockDesk(
    committed,
    edited,
    async ({ st, g, move, index }) => {
      const [ten] = st.changes.map((c) => c.stableKey) as [string];
      assert.equal((await move("api/stage-change", ten)).skipped, false);
      assert.equal(index(), edited);
      assert.equal(g(["status", "--porcelain", "--", "f.txt"]), "M  f.txt\n");
      assert.equal((await move("api/unstage-change", ten)).skipped, false);
      assert.equal(index(), committed);
      assert.equal(g(["status", "--porcelain", "--", "f.txt"]), " M f.txt\n");
    },
    { autocrlf: true },
  );
});

test("swapIndexEntry leaves an index entry another writer changed meanwhile", async () => {
  await withBlockDesk(edit30({}), edit30({ ten: "TEN" }), async ({ root, g }) => {
    const entry = () => {
      const [mode, oid] = g(["ls-files", "-s", "f.txt"]).split(/\s+/) as [string, string];
      return { mode, oid };
    };
    const prior = entry();
    const mine = { mode: prior.mode, oid: g(["hash-object", "-w", "--stdin"]).trim() };
    // Someone stages the file before the desk writes its entry.
    g(["add", "f.txt"]);
    const theirs = entry();
    assert.equal(await swapIndexEntry(root, "f.txt", prior, mine), false);
    assert.deepEqual(entry(), theirs);
    assert.equal(await swapIndexEntry(root, "f.txt", theirs, mine), true);
    assert.deepEqual(entry(), mine);
  });
});

test("/api/file-contents returns contents equal to the embedded copies; rejects escapes + unknown paths (issue 02)", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "galley-fc-"));
  const oldHome = process.env.HOME;
  process.env.HOME = root;
  const g = (args: string[]) => execFileSync("git", args, { cwd: root }).toString();
  g(["init", "-q"]);
  g(["config", "user.email", "t@t.co"]);
  g(["config", "user.name", "tester"]);
  await writeFile(path.join(root, "a.ts"), "one\ntwo\nthree\n");
  g(["add", "."]);
  g(["commit", "-qm", "init"]);
  // Working-tree change: a.ts modified (a real diff), plus b.ts brand-new (untracked → old = "").
  await writeFile(path.join(root, "a.ts"), "one\nCHANGED\nthree\n");
  await writeFile(path.join(root, "b.ts"), "brand new\n");
  const st = await buildReviewState(root, { session: "s" });
  assert.ok(st, "built a review state for the working diff");
  const handle = await startServer({ state: st!, open: false, idleTimeoutMs: 0 });
  try {
    // The state embeds no contents — the resolver reads git (old = committed) / the working tree
    // (new). Assert the exact bytes, plus the OIDs the payload now carries (newOid = the file key).
    const expected: Record<string, { old: string; new: string }> = {
      "a.ts": { old: "one\ntwo\nthree\n", new: "one\nCHANGED\nthree\n" },
      "b.ts": { old: "", new: "brand new\n" }, // untracked → no old side
    };
    for (const rel of ["a.ts", "b.ts"]) {
      const file: ReviewFile = st!.files.find((f) => f.path === rel)!;
      const r = (await fetch(`${handle.url}api/file-contents?path=${rel}`).then((res) =>
        res.json(),
      )) as {
        path: string;
        oldContents: string;
        newContents: string;
        oldOid: string;
        newOid: string;
      };
      assert.equal(r.oldContents, expected[rel]!.old, `${rel} old side resolves from git`);
      assert.equal(
        r.newContents,
        expected[rel]!.new,
        `${rel} new side resolves from the working tree`,
      );
      assert.equal(r.newOid, file.contentHash, `${rel} newOid is the file-level key`);
      assert.match(r.oldOid, /^[0-9a-f]{40}$/, `${rel} oldOid is a blob OID`);
    }
    // Path escape → 400 BAD_PATH (same boundary as /api/file).
    const escape = await fetch(
      `${handle.url}api/file-contents?path=${encodeURIComponent("../x.ts")}`,
    );
    assert.equal(escape.status, 400);
    assert.equal(((await escape.json()) as { code?: string }).code, "BAD_PATH");
    // A path not in the review → 404 NOT_FOUND.
    const missing = await fetch(`${handle.url}api/file-contents?path=nope.ts`);
    assert.equal(missing.status, 404);
    assert.equal(((await missing.json()) as { code?: string }).code, "NOT_FOUND");
  } finally {
    handle.server.close();
    process.env.HOME = oldHome;
    await rm(root, { recursive: true, force: true });
  }
});

test(
  "/api/file refuses a path that resolves outside the repo via an in-repo symlink (issue 03)",
  // symlink creation is privileged on win32; skip there.
  { skip: process.platform === "win32" },
  async () => {
    await withServer(async (handle, root) => {
      // A secret file outside the repo, plus an in-repo symlink that points at it. The
      // unresolved prefix check passes (leak.txt sits under root) but the resolved target
      // escapes — the route must realpath and refuse to follow the link.
      const outside = await mkdtemp(path.join(tmpdir(), "galley-outside-"));
      const secret = path.join(outside, "secret.txt");
      await writeFile(secret, "TOP SECRET\n");
      await symlink(secret, path.join(root, "leak.txt"));
      try {
        const leak = await fetch(`${handle.url}api/file?path=leak.txt`);
        assert.notEqual(leak.status, 200, "an escaping symlink is never served");
        assert.equal(((await leak.json()) as { code?: string }).code, "BAD_PATH");

        // A plain in-repo file is served unchanged.
        await writeFile(path.join(root, "ok.txt"), "fine\n");
        const ok = await fetch(`${handle.url}api/file?path=ok.txt`);
        assert.equal(ok.status, 200);
        assert.equal(((await ok.json()) as { contents: string }).contents, "fine\n");

        // A symlink that still resolves INSIDE the repo keeps working.
        await symlink(path.join(root, "ok.txt"), path.join(root, "alias.txt"));
        const alias = await fetch(`${handle.url}api/file?path=alias.txt`);
        assert.equal(alias.status, 200);
        assert.equal(((await alias.json()) as { contents: string }).contents, "fine\n");
      } finally {
        await rm(outside, { recursive: true, force: true });
      }
    });
  },
);

test("/api/state carries no file contents (lean wire, issue 04)", async () => {
  await withServer(async (handle) => {
    const st = (await fetch(`${handle.url}api/state`).then((r) => r.json())) as {
      files: Array<Record<string, unknown>>;
    };
    assert.ok(st.files.length >= 1);
    for (const f of st.files) {
      assert.equal("oldFile" in f, false);
      assert.equal("newFile" in f, false);
    }
    assert.equal(JSON.stringify(st.files).includes('"contents"'), false);
  });
});

test("POST /api/comment anchors a file the tab never opened (issue 04)", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "galley-anchor-"));
  const oldHome = process.env.HOME;
  process.env.HOME = root;
  const g = (args: string[]) => execFileSync("git", args, { cwd: root }).toString();
  g(["init", "-q"]);
  g(["config", "user.email", "t@t.co"]);
  g(["config", "user.name", "tester"]);
  await writeFile(path.join(root, "a.ts"), "one\ntwo\nthree\n");
  g(["add", "."]);
  g(["commit", "-qm", "init"]);
  await writeFile(path.join(root, "a.ts"), "one\nCHANGED\nthree\n");
  const st = await buildReviewState(root, { session: "s" });
  assert.ok(st);
  const handle = await startServer({ state: st!, open: false, idleTimeoutMs: 0 });
  try {
    // Anchoring fetches the file's contents on demand (the state embeds none), so it works even
    // though no tab ever opened a.ts. New-side line 2 is "CHANGED".
    const res = await fetch(`${handle.url}api/comment`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        path: "a.ts",
        side: "additions",
        lineNumber: 2,
        body: "why?",
        role: "user",
      }),
    });
    assert.equal(res.status, 200);
    const state = (await fetch(`${handle.url}api/state`).then((r) => r.json())) as {
      comments: Array<{ path: string; anchorText?: string }>;
    };
    const c = state.comments.find((x) => x.path === "a.ts");
    assert.ok(c, "comment persisted");
    assert.equal(c!.anchorText, "CHANGED");
  } finally {
    handle.server.close();
    process.env.HOME = oldHome;
    await rm(root, { recursive: true, force: true });
  }
});

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

test("POST /api/shutdown acks then triggers shutdown with reason stop", async () => {
  const reasons: string[] = [];
  await withServer(
    async (handle) => {
      const res = await fetch(`${handle.url}api/shutdown`, { method: "POST" });
      const body = (await res.json()) as { ok?: boolean; stopping?: boolean };
      assert.equal(body.ok, true);
      assert.equal(body.stopping, true);
      // Shutdown fires on response finish — give the event loop a beat.
      await sleep(20);
      assert.deepEqual(reasons, ["stop"]);
    },
    { idleTimeoutMs: 0, onShutdown: (reason) => reasons.push(reason) },
  );
});

test("a stop waits until a review the agent received is off the undelivered file", async (t) => {
  // Slow disk: hold the write that retires the delivered review until the stop has been asked.
  const rename = fs.rename;
  let hold: Promise<void> | undefined;
  let release!: () => void;
  let retiring!: () => void;
  const retirement = new Promise<void>((resolve) => (retiring = resolve));
  t.mock.method(fs, "rename", async (from: string, to: string) => {
    if (hold && to.endsWith("undelivered-reviews.queue")) {
      retiring();
      await hold;
    }
    return rename(from, to);
  });
  let queuedAtStop: number | undefined;
  let file = "";
  await withServer(
    async (handle, root, st) => {
      file = path.join(await reviewDir(root, st.session), "undelivered-reviews.queue");
      assert.equal((await post(handle.url, "api/send", { overallNote: "received" })).status, 200);
      hold = new Promise<void>((resolve) => (release = resolve));
      const event = await (await awaitEvent(handle.url)).json();
      assert.equal(event.result.overallNote, "received");
      await retirement;
      assert.equal((await post(handle.url, "api/shutdown", {})).status, 200);
      await sleep(20);
      release();
      for (let i = 0; i < 100 && queuedAtStop === undefined; i++) await sleep(5);
      assert.equal(queuedAtStop, 0, "the received review was retired before the desk stopped");
    },
    {
      idleTimeoutMs: 0,
      onShutdown: () => {
        queuedAtStop = JSON.parse(readFileSync(file, "utf8")).reviews.length;
      },
    },
  );
});

test("idle timeout shuts the desk down when nothing is connected", async () => {
  const reasons: string[] = [];
  await withServer(
    async () => {
      await sleep(200);
      assert.deepEqual(reasons, ["idle"]);
    },
    { idleTimeoutMs: 50, onShutdown: (reason) => reasons.push(reason) },
  );
});

test("an in-flight await-send long-poll pins the desk past the idle timeout", async (t) => {
  const reasons: string[] = [];
  // Freeze idle time until the real HTTP request is enrolled; startup/transport scheduling is
  // not an idle-lifecycle assertion. Keep HTTP and the long-poll timeout on real timers.
  t.mock.timers.enable({ apis: ["Date", "setInterval"], now: 0 });
  await withServer(
    async (handle) => {
      let requestClosed!: () => void;
      const closed = new Promise<void>((resolve) => (requestClosed = resolve));
      const enrolled = new Promise<void>((resolve) => {
        handle.server.once("request", (req, res) => {
          assert.match(req.url ?? "", /^\/api\/await-send/);
          res.once("close", requestClosed);
          resolve();
        });
      });
      const poll = awaitEvent(handle.url, "?timeout=1");
      await enrolled;
      assert.equal((await getState(handle.url)).agentListening, true);
      t.mock.timers.tick(200);
      assert.deepEqual(reasons, [], "no idle shutdown while a long-poll is held");
      const res = await poll;
      assert.equal(res.status, 204); // bounded hold expired with no event
      await closed;
      // The same checker must still exit once the request no longer pins the desk.
      t.mock.timers.tick(50);
      // An orderly stop lets queued writes land first, so it runs a turn later.
      await new Promise((resolve) => setImmediate(resolve));
      assert.deepEqual(reasons, ["idle"]);
    },
    { idleTimeoutMs: 50, onShutdown: (reason) => reasons.push(reason) },
  );
});

// fetch (undici) silently drops the forbidden Host/Origin request headers, so the origin guard
// can only be exercised with a raw http.request that lets us set them verbatim.
function rawRequest(
  url: string,
  opts: { method?: string; headers?: Record<string, string>; body?: string } = {},
) {
  const u = new URL(url);
  return new Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }>(
    (resolve, reject) => {
      const req = http.request(
        {
          hostname: u.hostname,
          port: u.port,
          path: u.pathname + u.search,
          method: opts.method ?? "GET",
          headers: opts.headers,
        },
        (res) => {
          let data = "";
          res.on("data", (c) => (data += c));
          res.on("end", () =>
            resolve({ status: res.statusCode ?? 0, headers: res.headers, body: data }),
          );
        },
      );
      req.on("error", reject);
      if (opts.body) req.write(opts.body);
      req.end();
    },
  );
}

test("origin guard rejects a foreign Host before any route runs", async () => {
  await withServer(async (handle) => {
    const res = await rawRequest(`${handle.url}api/state`, { headers: { host: "evil.example" } });
    assert.equal(res.status, 403);
    assert.equal((JSON.parse(res.body) as { code?: string }).code, "FORBIDDEN_HOST");
  });
});

test("origin guard rejects a cross-site Origin on a mutating POST", async () => {
  await withServer(async (handle) => {
    const res = await rawRequest(`${handle.url}api/status`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: "http://evil.example" },
      body: JSON.stringify({ body: "Reading…" }),
    });
    assert.equal(res.status, 403);
    assert.equal((JSON.parse(res.body) as { code?: string }).code, "FORBIDDEN_ORIGIN");
  });
});

test("origin guard accepts a same-origin POST and a POST with no Origin", async () => {
  await withServer(async (handle) => {
    // Same-origin: the desk's own http://127.0.0.1:<port> Origin passes.
    const sameOrigin = await rawRequest(`${handle.url}api/status`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        origin: new URL(handle.url).origin,
      },
      body: JSON.stringify({ body: "Reading…" }),
    });
    assert.equal(sameOrigin.status, 200);
    // No Origin at all (curl / the CLI agent subcommands) is allowed — and no wildcard CORS leaks.
    const noOrigin = await rawRequest(`${handle.url}api/status`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ body: "Working…" }),
    });
    assert.equal(noOrigin.status, 200);
    assert.equal(noOrigin.headers["access-control-allow-origin"], undefined);
  });
});

test("origin guard refuses another site's page even on a GET, so it never takes the agent's event", async () => {
  await withServer(async (handle) => {
    // The proxied app is same-site with the desk (another port on the same host); any other page
    // is cross-site. An <img> pointed at the long-poll would otherwise park as the agent's waiter.
    for (const site of ["same-site", "cross-site"]) {
      const res = await rawRequest(`${handle.url}api/await-send?timeout=5`, {
        headers: { "sec-fetch-site": site },
      });
      assert.equal(res.status, 403, site);
      assert.equal((JSON.parse(res.body) as { code?: string }).code, "FORBIDDEN_SITE");
    }
    assert.equal((await getState(handle.url)).agentListening, false, "neither one is waiting");
    // The desk tab (same-origin) and a typed or opened URL (none) still get through.
    for (const site of ["same-origin", "none"]) {
      const res = await rawRequest(`${handle.url}api/poll`, {
        headers: { "sec-fetch-site": site },
      });
      assert.equal(res.status, 200, site);
    }
    // The agent's await, which sends no fetch metadata, gets the next event.
    await post(handle.url, "api/ask", { path: "a.ts", lineNumber: 1, body: "why?" });
    const ev = (await awaitEvent(handle.url).then((r) => r.json())) as {
      question: { body: string };
    };
    assert.equal(ev.question.body, "why?");
  });
});

test("the desk forbids framing, so no page can overlay it", async () => {
  await withServer(async (handle) => {
    for (const route of ["", "api/poll"]) {
      const res = await rawRequest(`${handle.url}${route}`);
      assert.equal(res.status, 200, route);
      assert.equal(res.headers["x-frame-options"], "DENY", route);
      assert.equal(res.headers["content-security-policy"], "frame-ancestors 'none'", route);
    }
  });
});

test("a link from another site opens the desk page, but reaches nothing else", async () => {
  await withServer(async (handle) => {
    const crossSite = (route: string, mode: string, dest: string) =>
      rawRequest(`${handle.url}${route}`, {
        headers: { "sec-fetch-site": "cross-site", "sec-fetch-mode": mode, "sec-fetch-dest": dest },
      });
    assert.equal((await crossSite("", "navigate", "document")).status, 200, "a followed link");
    assert.equal((await crossSite("?from=chat", "navigate", "document")).status, 200);
    for (const [route, mode, dest] of [
      ["", "navigate", "iframe"],
      ["", "no-cors", "image"],
      ["api/poll", "navigate", "document"],
      ["ui.js", "no-cors", "script"],
    ]) {
      const res = await crossSite(route!, mode!, dest!);
      assert.equal(res.status, 403, `${route} ${mode} ${dest}`);
    }
  });
});

test("the event long-poll answers only the CLI, so a page can't take the agent's event even off loopback", async () => {
  await withServer(
    async (handle) => {
      // A plain-http devbox origin gets no fetch metadata from the browser: an <img> there is a
      // bare GET, with the hostname in Host.
      const port = new URL(handle.lockUrl).port;
      const bare = await withHost(
        `${handle.lockUrl}api/await-send?timeout=5`,
        `${hostname()}:${port}`,
      );
      assert.equal(bare.status, 403);
      assert.equal((JSON.parse(bare.body) as { code?: string }).code, "AGENT_ONLY");
      assert.equal((await getState(handle.lockUrl)).agentListening, false, "it never waited");
      await post(handle.lockUrl, "api/ask", { path: "a.ts", lineNumber: 1, body: "why?" });
      const ev = (await awaitEvent(handle.lockUrl).then((r) => r.json())) as {
        question: { body: string };
      };
      assert.equal(ev.question.body, "why?", "the agent still gets it");
    },
    { host: "0.0.0.0", idleTimeoutMs: 0 },
  );
});

test("resolveBinding: the loopback default widens nothing and keeps both URLs on 127.0.0.1", () => {
  for (const h of ["127.0.0.1", "localhost", "::1", "[::1]"]) {
    const b = resolveBinding(h, "devbox", ["exotic.example"]);
    assert.equal(b.browserHost, "127.0.0.1", `${h} browserHost`);
    assert.equal(b.lockHost, "127.0.0.1", `${h} lockHost`);
    // The property to guard jealously: a loopback bind trusts ONLY the loopback authorities — the
    // machine hostname and GALLEY_ALLOWED_HOSTS never leak in.
    assert.deepEqual(b.allowedHosts, ["127.0.0.1", "localhost", "[::1]"], `${h} allowedHosts`);
  }
});

test("resolveBinding: a wildcard bind advertises the hostname but locks over loopback", () => {
  for (const h of ["0.0.0.0", "::", "[::]"]) {
    const b = resolveBinding(h, "devbox", ["dev.tail1234.ts.net"]);
    assert.equal(b.browserHost, "devbox", `${h} browserHost is the hostname`);
    assert.equal(b.lockHost, "127.0.0.1", `${h} lockHost stays loopback (still reachable)`);
    // Loopback set + hostname + env hosts; no single bound address to add for a wildcard.
    assert.deepEqual(b.allowedHosts, [
      "127.0.0.1",
      "localhost",
      "[::1]",
      "devbox",
      "dev.tail1234.ts.net",
    ]);
  }
});

test("resolveBinding: a specific non-loopback bind uses that address for both URLs and the guard", () => {
  const b = resolveBinding("100.64.1.5", "devbox", []);
  // Loopback can't reach a socket bound only to a specific address, so the lock must use it too.
  assert.equal(b.browserHost, "100.64.1.5");
  assert.equal(b.lockHost, "100.64.1.5");
  assert.deepEqual(b.allowedHosts, ["127.0.0.1", "localhost", "[::1]", "devbox", "100.64.1.5"]);
});

test("resolveBinding: an IPv6 literal bind is bracket-wrapped for URLs and authorities", () => {
  const b = resolveBinding("fd7a:115c:a1e0::1", "devbox", ["dev.tail1234.ts.net"]);
  assert.equal(b.browserHost, "[fd7a:115c:a1e0::1]");
  assert.equal(b.lockHost, "[fd7a:115c:a1e0::1]");
  assert.deepEqual(b.allowedHosts, [
    "127.0.0.1",
    "localhost",
    "[::1]",
    "devbox",
    "[fd7a:115c:a1e0::1]",
    "dev.tail1234.ts.net",
  ]);
});

// Connect over loopback (portable on CI) but present an arbitrary Host header — the only way to
// exercise the origin guard, since undici drops a forbidden Host on fetch (see rawRequest).
const withHost = (loopbackUrl: string, host: string, method = "GET") =>
  rawRequest(loopbackUrl, {
    method,
    headers: {
      host,
      ...(method === "POST" ? { "content-type": "application/json" } : {}),
    },
    ...(method === "POST" ? { body: JSON.stringify({ body: "x" }) } : {}),
  });

test("default bind (loopback) still 403s the machine hostname — no widening", async () => {
  await withServer(async (handle) => {
    // handle.url is loopback by default; lockUrl equals it.
    assert.equal(handle.lockUrl, handle.url);
    const port = new URL(handle.url).port;
    const res = await withHost(`${handle.url}api/state`, `${hostname()}:${port}`);
    assert.equal(res.status, 403);
    assert.equal((JSON.parse(res.body) as { code?: string }).code, "FORBIDDEN_HOST");
  });
});

test("--host 0.0.0.0 accepts the hostname authority and loopback; lock stays loopback", async () => {
  await withServer(
    async (handle) => {
      // The browser URL advertises the hostname; the lock (agent-side) stays on 127.0.0.1.
      assert.match(handle.url, new RegExp(`^http://${hostname()}:\\d+/$`));
      assert.match(handle.lockUrl, /^http:\/\/127\.0\.0\.1:\d+\/$/);
      const port = new URL(handle.lockUrl).port;
      // Reach the desk over loopback (the wildcard bind includes it) with the hostname in Host.
      const named = await withHost(`${handle.lockUrl}api/state`, `${hostname()}:${port}`);
      assert.equal(named.status, 200);
      // Loopback authority still works.
      const loop = await withHost(`${handle.lockUrl}api/state`, `127.0.0.1:${port}`);
      assert.equal(loop.status, 200);
      // A foreign Host is still refused — the guard is extended, not defeated.
      const evil = await withHost(`${handle.lockUrl}api/state`, `evil.example:${port}`);
      assert.equal(evil.status, 403);
      assert.equal((JSON.parse(evil.body) as { code?: string }).code, "FORBIDDEN_HOST");
    },
    { host: "0.0.0.0", idleTimeoutMs: 0 },
  );
});

test("GALLEY_ALLOWED_HOSTS entries pass the guard; a non-member 403s", async () => {
  await withServer(
    async (handle) => {
      const port = new URL(handle.lockUrl).port;
      const allowed = await withHost(`${handle.lockUrl}api/state`, `dev.tail1234.ts.net:${port}`);
      assert.equal(allowed.status, 200);
      const other = await withHost(`${handle.lockUrl}api/state`, `nope.example:${port}`);
      assert.equal(other.status, 403);
    },
    { host: "0.0.0.0", allowedHosts: ["dev.tail1234.ts.net"], idleTimeoutMs: 0 },
  );
});

test("concurrent /api/reload and /api/save leave the desk internally consistent (issue 05)", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "galley-mutex-"));
  const home = await mkdtemp(path.join(tmpdir(), "galley-mutex-home-"));
  const oldHome = process.env.HOME;
  process.env.HOME = home; // outside the repo, so the desk's own files aren't untracked in it
  const g = (args: string[]) => execFileSync("git", args, { cwd: root }).toString();
  g(["init", "-q"]);
  g(["config", "user.email", "t@t.co"]);
  g(["config", "user.name", "tester"]);
  await writeFile(path.join(root, "a.ts"), "one\ntwo\nthree\n");
  g(["add", "."]);
  g(["commit", "-qm", "init"]);
  // A real working-tree diff so /api/reload does its full (git-bound) rebuild each round.
  await writeFile(path.join(root, "a.ts"), "one\nCHANGED\nthree\n");
  const st = await buildReviewState(root, { session: "s" });
  assert.ok(st, "built a review state for the working diff");
  const handle = await startServer({ state: st!, open: false, idleTimeoutMs: 0 });
  try {
    // Fire the two mutating routes concurrently, many rounds. The queue's FIFO/non-poisoning
    // contract is unit-tested in mutex.test.ts; here we assert the end-to-end invariant it exists
    // to protect — that a reload's Object.assign never lands mid-save to stitch a half-applied
    // snapshot. After every round the desk stays internally consistent: baseDiffHash is exactly
    // the hash of the rawDiff it reports, never a value carried over from a different reload's diff.
    for (let i = 0; i < 20; i++) {
      const [reloadRes, saveRes] = await Promise.all([
        post(handle.url, "api/reload", {}),
        post(handle.url, "api/save", { reviewedFiles: ["a.ts"] }),
      ]);
      assert.equal(reloadRes.status, 200, `reload ${i} ok`);
      assert.equal(saveRes.status, 200, `save ${i} ok`);
      const snap = await getState(handle.url);
      assert.equal(
        snap.baseDiffHash,
        hash(snap.rawDiff),
        `baseDiffHash matches rawDiff (round ${i})`,
      );
    }
  } finally {
    handle.server.close();
    process.env.HOME = oldHome;
    await rm(root, { recursive: true, force: true });
    await rm(home, { recursive: true, force: true });
  }
});

test("a throwing wrapped route settles the mutex without poisoning the chain (issue 05)", async () => {
  await withServer(async (handle, _root, st) => {
    // Invalid JSON reaches the serialized /api/save body, where JSON.parse throws — the wrapped
    // fn rejects. The chain must swallow that rejection (not wedge behind a permanently-rejected
    // promise) while the caller still sees the 500.
    const bad = await fetch(`${handle.url}api/save`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{ not valid json",
    });
    assert.equal(bad.status, 500);
    assert.equal(((await bad.json()) as { code?: string }).code, "INTERNAL");
    // A following mutation still runs to completion — proof the queue kept flowing.
    const ok = await post(handle.url, "api/save", { reviewedFiles: ["a.ts"] });
    assert.equal(ok.status, 200);
    assert.deepEqual(st.reviewedFiles, ["a.ts"]);
  });
});

test("/api/reset unstages every reviewed file in one batched restore and clears the review (issue 13)", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "galley-reset-"));
  const oldHome = process.env.HOME;
  process.env.HOME = root;
  const g = (args: string[]) => execFileSync("git", args, { cwd: root }).toString();
  g(["init", "-q"]);
  g(["config", "user.email", "t@t.co"]);
  g(["config", "user.name", "tester"]);
  await writeFile(path.join(root, "a.ts"), "one\n");
  await writeFile(path.join(root, "b.ts"), "two\n");
  g(["add", "."]);
  g(["commit", "-qm", "init"]);
  // Change both files and stage them, so the index carries two paths for the reset to restore.
  await writeFile(path.join(root, "a.ts"), "one CHANGED\n");
  await writeFile(path.join(root, "b.ts"), "two CHANGED\n");
  const st = await buildReviewState(root, { session: "s" });
  assert.ok(st, "built a review state for the working diff");
  g(["add", "."]);
  assert.deepEqual(
    g(["diff", "--cached", "--name-only"]).trim().split("\n").sort(),
    ["a.ts", "b.ts"],
    "both files staged before reset",
  );
  st!.comments.push({
    id: "c1",
    path: "a.ts",
    side: "additions",
    lineNumber: 1,
    body: "x",
    createdAt: "t",
    updatedAt: "t",
    status: "open",
    role: "user",
  });
  st!.decisions = [
    {
      key: "a.ts:k",
      status: "accepted",
      path: "a.ts",
      lineNumber: 1,
      side: "additions",
      title: "t",
    },
  ];
  const handle = await startServer({ state: st!, open: false, idleTimeoutMs: 0 });
  try {
    const res = await fetch(`${handle.url}api/reset`, { method: "POST" });
    assert.equal(res.status, 200);
    // A single batched `git restore --staged -- a.ts b.ts` cleared the index for BOTH files.
    assert.equal(
      g(["diff", "--cached", "--name-only"]).trim(),
      "",
      "index restored for every file",
    );
    // …and the reviewer-owned slice is wiped.
    assert.deepEqual(st!.comments, []);
    assert.deepEqual(st!.decisions, []);
  } finally {
    handle.server.close();
    process.env.HOME = oldHome;
    await rm(root, { recursive: true, force: true });
  }
});

test("/api/reset in pr mode clears the review without touching the git index (issue 13)", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "galley-reset-pr-"));
  const oldHome = process.env.HOME;
  process.env.HOME = root;
  const g = (args: string[]) => execFileSync("git", args, { cwd: root }).toString();
  g(["init", "-q"]);
  g(["config", "user.email", "t@t.co"]);
  g(["config", "user.name", "tester"]);
  await writeFile(path.join(root, "a.ts"), "one\n");
  g(["add", "."]);
  g(["commit", "-qm", "init"]);
  // A staged change sitting in the index — if reset spawned git in pr mode, it would vanish.
  await writeFile(path.join(root, "a.ts"), "one CHANGED\n");
  g(["add", "."]);
  const st: ReviewState = {
    ...state(root),
    mode: "pr",
    comments: [
      {
        id: "c1",
        path: "a.ts",
        side: "additions",
        lineNumber: 1,
        body: "x",
        createdAt: "t",
        updatedAt: "t",
        status: "open",
        role: "user",
      },
    ],
  };
  const handle = await startServer({ state: st, open: false, idleTimeoutMs: 0 });
  try {
    const res = await fetch(`${handle.url}api/reset`, { method: "POST" });
    assert.equal(res.status, 200);
    // PR mode has no working-tree index to restore — the staged change is left exactly as it was
    // (staging is disabled in pr mode), proving the route never spawned git here.
    assert.equal(
      g(["diff", "--cached", "--name-only"]).trim(),
      "a.ts",
      "index untouched in pr mode",
    );
    // The reviewer-owned slice is still cleared, git or no git.
    assert.deepEqual(st.comments, []);
  } finally {
    handle.server.close();
    process.env.HOME = oldHome;
    await rm(root, { recursive: true, force: true });
  }
});

test("settings API round-trips editorCommand", async () => {
  await withServer(async (handle) => {
    await fetch(`${handle.url}api/settings`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ settings: { editorCommand: "cursor -g {file}:{line}" } }),
    });
    const loaded = await fetch(`${handle.url}api/settings`).then(
      (r) => r.json() as Promise<{ settings?: { editorCommand?: string } }>,
    );
    assert.equal(loaded.settings?.editorCommand, "cursor -g {file}:{line}");
  });
});

test("stable-port EADDRINUSE falls back to a different port instead of throwing", async () => {
  // A restarted desk's stablePort (deterministic per repo+session) can still be held by another
  // process — startServer must rebind elsewhere rather than crash the launch.
  const root = await mkdtemp(path.join(tmpdir(), "galley-portfallback-"));
  const oldHome = process.env.HOME;
  process.env.HOME = root;
  const occupied = http.createServer();
  await new Promise<void>((resolve) => occupied.listen(0, "127.0.0.1", resolve));
  const address = occupied.address();
  const takenPort = typeof address === "object" && address ? address.port : 0;
  try {
    const handle = await startServer({
      state: state(root),
      open: false,
      idleTimeoutMs: 0,
      port: takenPort,
    });
    try {
      const boundPort = Number(new URL(handle.url).port);
      assert.notEqual(boundPort, takenPort, "rebound to a different, non-zero port");
      assert.ok(boundPort > 0);
      const res = await fetch(`${handle.url}api/state`);
      assert.equal(res.status, 200, "the fallback server actually answers");
    } finally {
      handle.server.close();
    }
  } finally {
    occupied.close();
    process.env.HOME = oldHome;
    await rm(root, { recursive: true, force: true });
  }
});

// Hold `size` consecutive free loopback ports, starting at a random port above Galley's default
// range, so a GALLEY_PORT_RANGE test never assumes a fixed port is free. Release one to free it.
async function holdPortBlock(size: number) {
  const close = (s: net.Server) => new Promise<void>((resolve) => s.close(() => resolve()));
  for (let attempt = 0; attempt < 50; attempt++) {
    const lo = 52000 + Math.floor(Math.random() * 8000);
    const held = new Map<number, net.Server>();
    try {
      for (let port = lo; port < lo + size; port++) {
        const s = net.createServer();
        await new Promise<void>((resolve, reject) => {
          s.once("error", reject);
          s.listen(port, "127.0.0.1", resolve);
        });
        held.set(port, s);
      }
      const release = async (...ports: number[]) => {
        for (const port of ports) {
          const s = held.get(port);
          held.delete(port);
          if (s) await close(s);
        }
      };
      return { lo, hi: lo + size - 1, release, releaseAll: () => release(...held.keys()) };
    } catch {
      await Promise.all([...held.values()].map(close));
    }
  }
  throw new Error("no free block of loopback ports");
}

test("with a GALLEY_PORT_RANGE, a held desk port falls back to the next free port inside it", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "galley-portrange-"));
  const oldHome = process.env.HOME;
  process.env.HOME = root;
  const block = await holdPortBlock(5);
  try {
    // Preferred lo+2 and hi stay held; lo+3 is the next free one.
    await block.release(block.lo, block.lo + 1, block.lo + 3);
    const handle = await startServer({
      state: state(root),
      open: false,
      idleTimeoutMs: 0,
      port: block.lo + 2,
      portRange: { lo: block.lo, hi: block.hi },
    });
    try {
      assert.equal(Number(new URL(handle.url).port), block.lo + 3);
      assert.equal((await fetch(`${handle.url}api/state`)).status, 200);
    } finally {
      handle.server.close();
    }
  } finally {
    await block.releaseAll();
    process.env.HOME = oldHome;
    await rm(root, { recursive: true, force: true });
  }
});

test("walking past more than 10 held GALLEY_PORT_RANGE ports leaks no listeners", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "galley-portrange-"));
  const oldHome = process.env.HOME;
  process.env.HOME = root;
  const block = await holdPortBlock(12);
  const warnings: Error[] = [];
  const onWarning = (w: Error) => warnings.push(w);
  process.on("warning", onWarning);
  try {
    await block.release(block.hi);
    const handle = await startServer({
      state: state(root),
      open: false,
      idleTimeoutMs: 0,
      port: block.lo,
      portRange: { lo: block.lo, hi: block.hi },
    });
    try {
      assert.equal(Number(new URL(handle.url).port), block.hi);
      await new Promise((resolve) => setImmediate(resolve)); // warnings are emitted on next tick
      assert.deepEqual(
        warnings.filter((w) => w.name === "MaxListenersExceededWarning").map((w) => w.message),
        [],
      );
    } finally {
      handle.server.close();
    }
  } finally {
    process.off("warning", onWarning);
    await block.releaseAll();
    process.env.HOME = oldHome;
    await rm(root, { recursive: true, force: true });
  }
});

test("with every GALLEY_PORT_RANGE port held, the desk warns once naming the range and starts on a random port", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "galley-portrange-"));
  const oldHome = process.env.HOME;
  process.env.HOME = root;
  const block = await holdPortBlock(2);
  const errors = mock.method(console, "error", () => {});
  try {
    const handle = await startServer({
      state: state(root),
      open: false,
      idleTimeoutMs: 0,
      port: block.lo,
      portRange: { lo: block.lo, hi: block.hi },
    });
    try {
      const port = Number(new URL(handle.url).port);
      assert.ok(port > 0 && (port < block.lo || port > block.hi), `random port ${port}`);
      assert.equal((await fetch(`${handle.url}api/state`)).status, 200);
      const lines = errors.mock.calls.map((c) => String(c.arguments[0]));
      assert.deepEqual(
        lines.filter((l) => l.includes(`${block.lo}-${block.hi}`)),
        [
          `GALLEY_PORT_RANGE: every port in ${block.lo}-${block.hi} is taken — falling back to a random port.`,
        ],
      );
    } finally {
      handle.server.close();
    }
  } finally {
    errors.mock.restore();
    await block.releaseAll();
    process.env.HOME = oldHome;
    await rm(root, { recursive: true, force: true });
  }
});

type PollWithUi = {
  ui?: { target: string };
  uiProxy: { port: number; token: string } | null;
  reloadGeneration: number;
  uiRefreshGeneration: number;
};
const getPoll = (url: string) =>
  fetch(`${url}api/poll`).then((r) => r.json() as Promise<PollWithUi>);

test("POST /api/ui sets the UI target, starts the proxy once, and the poll carries both", async () => {
  await withServer(async (handle, root, st) => {
    const before = await getPoll(handle.url);
    assert.equal(before.ui, undefined);
    assert.equal(before.uiProxy, null, "no proxy until a UI target exists");

    const res = await post(handle.url, "api/ui", { target: "http://localhost:3000/sign-in?as=x" });
    assert.equal(res.status, 200);
    assert.deepEqual(st.ui, { target: "http://localhost:3000/sign-in?as=x" });
    const poll = await getPoll(handle.url);
    assert.deepEqual(poll.ui, { target: "http://localhost:3000/sign-in?as=x" });
    assert.ok(poll.uiProxy && poll.uiProxy.port > 0);
    assert.match(poll.uiProxy.token, /^[0-9a-f]{32}$/);
    const bridge = await fetch(`http://127.0.0.1:${poll.uiProxy.port}/__galley/bridge.js`);
    assert.notEqual(bridge.status, 403, "the proxy answers on the advertised port");
    await bridge.arrayBuffer();

    // Replacing the target keeps the same proxy — the open tab's iframe origin doesn't move.
    await post(handle.url, "api/ui", { target: "http://127.0.0.1:4000/" });
    const replaced = await getPoll(handle.url);
    assert.deepEqual(replaced.ui, { target: "http://127.0.0.1:4000/" });
    assert.deepEqual(replaced.uiProxy, poll.uiProxy);
    // Persisted with the review, so a restart keeps it.
    const saved = JSON.parse(
      await readFile(path.join(root, ".galley", hash(root), "s", st.persistFile!), "utf8"),
    ) as ReviewState;
    assert.deepEqual(saved.ui, { target: "http://127.0.0.1:4000/" });
  });
});

test("POST /api/ui refuses a non-loopback or https target with 422", async () => {
  await withServer(async (handle, _root, st) => {
    for (const target of ["http://example.com:3000/", "https://localhost:3000/"]) {
      const res = await post(handle.url, "api/ui", { target });
      assert.equal(res.status, 422, target);
      assert.equal(((await res.json()) as { code?: string }).code, "INVALID_UI_TARGET");
    }
    assert.equal(st.ui, undefined, "nothing was set");
    assert.equal((await getPoll(handle.url)).uiProxy, null, "no proxy was started");
  });
});

test("a page on the proxy origin cannot call the desk's mutating routes", async () => {
  await withServer(async (handle) => {
    await post(handle.url, "api/ui", { target: "http://localhost:3000/" });
    const { uiProxy } = await getPoll(handle.url);
    const proxyOrigin = `http://127.0.0.1:${uiProxy!.port}`;
    for (const route of ["api/reset", "api/ui", "api/shutdown"]) {
      const res = await rawRequest(`${handle.url}${route}`, {
        method: "POST",
        headers: { "content-type": "application/json", origin: proxyOrigin },
        body: JSON.stringify({ target: "http://localhost:4000/" }),
      });
      assert.equal(res.status, 403, route);
      assert.equal((JSON.parse(res.body) as { code?: string }).code, "FORBIDDEN_ORIGIN");
    }
  });
});

test("a desk started with a UI target serves it at once; proxy traffic never keeps it alive", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "galley-uiidle-"));
  const oldHome = process.env.HOME;
  process.env.HOME = root;
  const reasons: string[] = [];
  const st = { ...state(root), ui: { target: "http://localhost:3000/" } };
  const handle = await startServer({
    state: st,
    open: false,
    idleTimeoutMs: 150,
    onShutdown: (reason) => reasons.push(reason),
  });
  try {
    const { uiProxy } = await getPoll(handle.url);
    assert.ok(uiProxy, "the proxy started with the desk");
    // Hammer the proxy well past the idle timeout: a desk nobody but the app's own traffic touches
    // is still abandoned.
    const until = Date.now() + 500;
    while (Date.now() < until && !reasons.length) {
      await fetch(`http://127.0.0.1:${uiProxy.port}/__galley/health`).then((r) => r.arrayBuffer());
      await sleep(20);
    }
    assert.deepEqual(reasons, ["idle"]);
    // The proxy closes with the desk.
    await new Promise<void>((resolve) => handle.server.close(() => resolve()));
    const after = await fetch(`http://127.0.0.1:${uiProxy.port}/__galley/health`).then(
      () => "answered",
      () => "refused",
    );
    assert.equal(after, "refused");
  } finally {
    handle.server.close();
    process.env.HOME = oldHome;
    await rm(root, { recursive: true, force: true });
  }
});

// A desk on a real repo whose tree is clean (HOME outside it, so the desk's own files stay out),
// with a UI target, and one page annotation for the tab to save.
async function withUiRepoDesk(
  run: (desk: {
    url: string;
    root: string;
    reload: () => Promise<boolean>;
    save: (placement: string, seen?: unknown) => Promise<Response>;
    placement: () => Promise<string | undefined>;
    stamp: () => Promise<{ token: string | null; reloadGeneration: number }>;
  }) => Promise<void>,
) {
  const root = await mkdtemp(path.join(tmpdir(), "galley-placement-"));
  const home = await mkdtemp(path.join(tmpdir(), "galley-placement-home-"));
  const oldHome = process.env.HOME;
  process.env.HOME = home;
  const g = (args: string[]) => execFileSync("git", args, { cwd: root }).toString();
  g(["init", "-q"]);
  g(["config", "user.email", "t@t.co"]);
  g(["config", "user.name", "tester"]);
  await writeFile(path.join(root, "a.ts"), "one\n");
  g(["add", "."]);
  g(["commit", "-qm", "init"]);
  const st = await buildReviewState(root, { session: "s", allowEmpty: true });
  st!.ui = { target: "http://localhost:3000/" };
  const handle = await startServer({ state: st!, open: false, idleTimeoutMs: 0 });
  const annotation = (placement: string) => ({
    id: "a1",
    number: 1,
    intent: "change",
    status: "open",
    placement,
    page: {
      url: "http://localhost:3000/app",
      route: "/app",
      viewport: { width: 1280, height: 800, dpr: 1 },
    },
    target: { kind: "page" },
    comments: [
      { id: "m1", role: "user", intent: "action", body: "Fix", createdAt: "t", updatedAt: "t" },
    ],
  });
  try {
    await run({
      url: handle.url,
      root,
      reload: async () =>
        ((await (await post(handle.url, "api/reload", {})).json()) as { empty: boolean }).empty,
      save: (placement, seen) =>
        post(handle.url, "api/save", { annotations: [annotation(placement)], seen }),
      placement: async () =>
        ((await getPoll(handle.url)) as unknown as { annotations: Array<{ placement: string }> })
          .annotations[0]?.placement,
      stamp: async () => {
        const poll = await getPoll(handle.url);
        return { token: poll.uiProxy?.token ?? null, reloadGeneration: poll.reloadGeneration };
      },
    });
  } finally {
    handle.server.close();
    process.env.HOME = oldHome;
    await rm(root, { recursive: true, force: true });
    await rm(home, { recursive: true, force: true });
  }
}

test("/api/reload leaves every annotation unvisited, whether or not the tree has a diff", async () => {
  await withUiRepoDesk(async (desk) => {
    await desk.save("placed", await desk.stamp());
    assert.equal(await desk.placement(), "placed");
    assert.equal(await desk.reload(), true, "a clean tree: the reload finds no diff");
    assert.equal(await desk.placement(), "unvisited");
    await desk.save("placed", await desk.stamp());
    await writeFile(path.join(desk.root, "a.ts"), "two\n");
    assert.equal(await desk.reload(), false);
    assert.equal(await desk.placement(), "unvisited");
  });
});

test("a save the tab stamped before the latest reload keeps the desk's placements", async () => {
  await withUiRepoDesk(async (desk) => {
    const before = await desk.stamp();
    await desk.save("placed", before);
    assert.equal(await desk.placement(), "placed");
    await desk.reload();
    assert.equal(await desk.placement(), "unvisited");
    // The tab hasn't polled since the reload: its save still says placed.
    await desk.save("placed", before);
    assert.equal(await desk.placement(), "unvisited", "the reload's reset stands");
    await desk.save("placed");
    assert.equal(await desk.placement(), "unvisited", "an unstamped save counts as stale");
    // Once it has adopted the reload, its placements count again.
    await desk.save("placed", await desk.stamp());
    assert.equal(await desk.placement(), "placed");
    await desk.save("unplaced", { ...(await desk.stamp()), token: "an-earlier-desk-process" });
    assert.equal(await desk.placement(), "placed", "a save from before a restart is stale too");
  });
});

test("every /api/reload bumps reloadGeneration, even when the diff doesn't move", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "galley-reloadgen-"));
  const oldHome = process.env.HOME;
  process.env.HOME = root;
  const g = (args: string[]) => execFileSync("git", args, { cwd: root }).toString();
  g(["init", "-q"]);
  g(["config", "user.email", "t@t.co"]);
  g(["config", "user.name", "tester"]);
  await writeFile(path.join(root, "a.ts"), "one\n");
  g(["add", "."]);
  g(["commit", "-qm", "init"]);
  // A clean tree: the UI-only desk shape, where the diff never moves on reload.
  const st = await buildReviewState(root, { session: "s", allowEmpty: true });
  const handle = await startServer({ state: st!, open: false, idleTimeoutMs: 0 });
  try {
    assert.equal((await getPoll(handle.url)).reloadGeneration, 0);
    assert.equal((await getPoll(handle.url)).uiRefreshGeneration, 0);
    const hashBefore = (await getPoll(handle.url)) as unknown as { baseDiffHash: string };
    await post(handle.url, "api/reload", {});
    const once = (await getPoll(handle.url)) as PollWithUi & { baseDiffHash: string };
    assert.equal(once.reloadGeneration, 1);
    assert.equal(once.uiRefreshGeneration, 0);
    assert.equal(once.baseDiffHash, hashBefore.baseDiffHash, "the diff didn't move");
    await writeFile(path.join(root, "a.ts"), "two\n");
    await post(handle.url, "api/reload", {});
    assert.equal((await getPoll(handle.url)).reloadGeneration, 2);
    // The signal also works before any app is attached, without persisting proxy/status fields.
    assert.equal((await post(handle.url, "api/reload", { refreshUi: true })).status, 200);
    const flagged = await getPoll(handle.url);
    assert.equal(flagged.uiProxy, null);
    assert.equal(flagged.uiRefreshGeneration, 1);
    assert.equal((await post(handle.url, "api/reload", { refreshUi: false })).status, 200);
    assert.equal((await getPoll(handle.url)).uiRefreshGeneration, 1);
  } finally {
    handle.server.close();
    process.env.HOME = oldHome;
    await rm(root, { recursive: true, force: true });
  }
});

test("/api/reload on a clean tree still refreshes the branch the desk names", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "galley-reloadbranch-"));
  const oldHome = process.env.HOME;
  process.env.HOME = root;
  const g = (args: string[]) => execFileSync("git", args, { cwd: root }).toString();
  g(["init", "-q", "-b", "main"]);
  g(["config", "user.email", "t@t.co"]);
  g(["config", "user.name", "tester"]);
  await writeFile(path.join(root, "a.ts"), "one\n");
  g(["add", "."]);
  g(["commit", "-qm", "init"]);
  const st = await buildReviewState(root, { session: "s", allowEmpty: true });
  const handle = await startServer({ state: st!, open: false, idleTimeoutMs: 0 });
  try {
    g(["checkout", "-q", "-b", "next"]);
    const res = (await (await post(handle.url, "api/reload", {})).json()) as { empty: boolean };
    assert.equal(res.empty, true, "a clean tree: the reload finds no diff");
    const after = (await (await fetch(`${handle.url}api/state`)).json()) as ReviewState;
    assert.equal(after.branch, "next");
    assert.equal(after.project, path.basename(root));
    // The diff didn't move, so the tab only learns of the switch from the poll.
    const poll = (await getPoll(handle.url)) as unknown as ReviewState;
    assert.equal(poll.branch, "next");
  } finally {
    handle.server.close();
    process.env.HOME = oldHome;
    await rm(root, { recursive: true, force: true });
  }
});

test("/api/reload after only an untracked add moves the poll's baseDiffHash and stales an older guide", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "galley-untracked-"));
  const home = await mkdtemp(path.join(tmpdir(), "galley-untracked-home-"));
  const oldHome = process.env.HOME;
  process.env.HOME = home; // outside the repo, so the desk's own files aren't untracked in it
  const g = (args: string[]) => execFileSync("git", args, { cwd: root }).toString();
  g(["init", "-q"]);
  g(["config", "user.email", "t@t.co"]);
  g(["config", "user.name", "tester"]);
  await writeFile(path.join(root, "a.ts"), "one\n");
  g(["add", "."]);
  g(["commit", "-qm", "init"]);
  await writeFile(path.join(root, "a.ts"), "two\n");
  const st = (await buildReviewState(root, { session: "s" }))!;
  st.guide = {
    overview: "o",
    files: [{ path: "a.ts", orientation: "x", order: 0, category: "Changes" }],
    baseDiffHash: st.baseDiffHash,
  };
  const handle = await startServer({ state: st, open: false, idleTimeoutMs: 0 });
  type Poll = { baseDiffHash: string; guide?: { baseDiffHash?: string } };
  const poll = () => getPoll(handle.url) as unknown as Promise<Poll>;
  const guideStale = (p: Poll) => isGuideBaseStale(p.baseDiffHash, p.guide?.baseDiffHash);
  try {
    const before = await poll();
    assert.equal(guideStale(before), false);
    await writeFile(path.join(root, "new.ts"), "fresh\n");
    assert.equal((await post(handle.url, "api/reload", {})).status, 200);
    const after = await poll();
    assert.notEqual(after.baseDiffHash, before.baseDiffHash, "the tab's poll sees the reload");
    assert.ok((await getState(handle.url)).files.some((f) => f.path === "new.ts"));
    assert.equal(guideStale(after), true, "the guide predates new.ts");
    // A guide sent with the reload is stamped against the rebuilt hash, so it's never born stale.
    await writeFile(path.join(root, "new.ts"), "fresher\n");
    const guide = { overview: "o", files: [{ path: "new.ts", orientation: "x" }] };
    assert.equal((await post(handle.url, "api/reload", { guide })).status, 200);
    const guided = await poll();
    assert.notEqual(guided.baseDiffHash, after.baseDiffHash, "editing new.ts moves it again");
    assert.equal(guideStale(guided), false);
  } finally {
    handle.server.close();
    process.env.HOME = oldHome;
    await rm(root, { recursive: true, force: true });
    await rm(home, { recursive: true, force: true });
  }
});

test("sent reviews survive stop in order, outside tab state, and drain once", async () => {
  let stopFirst!: () => void;
  const firstStopped = new Promise<void>((resolve) => (stopFirst = resolve));
  await withServer(
    async (first, root, st) => {
      for (const overallNote of ["first review", "second review"]) {
        assert.equal((await post(first.url, "api/send", { overallNote })).status, 200);
      }
      const dir = await reviewDir(root, st.session);
      const pending = JSON.parse(
        await readFile(path.join(dir, "undelivered-reviews.queue"), "utf8"),
      );
      assert.deepEqual(
        pending.reviews.map((e: { result: ReviewResult }) => e.result.overallNote),
        ["first review", "second review"],
      );
      assert.equal((await getState(first.url)).queuedReviews, 2);
      const saved = await loadLatestReview(root, st.session);
      assert.equal(saved?.root, root);
      for (const value of [saved, await getState(first.url)]) {
        assert.ok(
          !JSON.stringify(value).includes("first review"),
          "results never enter review state",
        );
      }
      await post(first.url, "api/reset", {});
      assert.equal((await getState(first.url)).queuedReviews, 2, "reset preserves sent reviews");
      await post(first.url, "api/ask", {
        path: "a.ts",
        body: "live only",
        lineNumber: 1,
        side: "new",
      });
      assert.equal((await getState(first.url)).queuedQuestions, 1);
      assert.equal((await agentPost(first.url, "api/shutdown", {})).status, 200);
      await firstStopped;
      await new Promise<void>((resolve) => first.server.close(() => resolve()));
      let stopSecond!: () => void;
      const secondStopped = new Promise<void>((resolve) => (stopSecond = resolve));
      const second = await startServer({ state: st, open: false, onShutdown: stopSecond });
      try {
        assert.equal((await getState(second.url)).queuedReviews, 2);
        assert.equal(
          (await getState(second.url)).queuedQuestions,
          0,
          "live questions are not restored",
        );
        for (const note of ["first review", "second review"]) {
          const event = await (await awaitEvent(second.url)).json();
          assert.equal(event.kind, "review");
          assert.equal(event.result.overallNote, note);
        }
        assert.equal((await awaitEvent(second.url, "?timeout=0.02")).status, 204);
        // The await response can arrive before its durable queue entry is retired.
        assert.equal((await agentPost(second.url, "api/shutdown", {})).status, 200);
        await secondStopped;
        assert.deepEqual(
          JSON.parse(await readFile(path.join(dir, "undelivered-reviews.queue"), "utf8")).reviews,
          [],
        );
      } finally {
        await new Promise<void>((resolve) => second.server.close(() => resolve()));
      }
      const third = await startServer({ state: st, open: false });
      try {
        assert.equal((await getState(third.url)).queuedReviews, 0);
        assert.equal((await awaitEvent(third.url, "?timeout=0.02")).status, 204);
      } finally {
        await new Promise<void>((resolve) => third.server.close(() => resolve()));
      }
    },
    { onShutdown: stopFirst },
  );
});

test("a parked agent receives a review that is retired before the next start", async () => {
  await withServer(async (first, root, st) => {
    const waiting = awaitEvent(first.url);
    for (let i = 0; i < 100 && !(await getState(first.url)).agentListening; i++) await sleep(5);
    assert.equal((await getState(first.url)).agentListening, true);
    assert.equal(
      (await post(first.url, "api/send", { overallNote: "delivered live" })).status,
      200,
    );
    const event = await (await waiting).json();
    assert.equal(event.result.overallNote, "delivered live");
    await post(first.url, "api/save", {}); // wait for serialized delivery retirement
    const dir = await reviewDir(root, st.session);
    assert.deepEqual(
      JSON.parse(await readFile(path.join(dir, "undelivered-reviews.queue"), "utf8")).reviews,
      [],
    );
    await new Promise<void>((resolve) => first.server.close(() => resolve()));
    const next = await startServer({ state: st, open: false });
    try {
      assert.equal((await awaitEvent(next.url, "?timeout=0.02")).status, 204);
    } finally {
      next.server.close();
    }
  });
});

test("a Send whose tab is gone before its answer still reaches the waiting agent, once", async () => {
  await withServer(async (handle, root, st) => {
    const waiting = awaitEvent(handle.url, "?timeout=2");
    for (let i = 0; i < 100 && !(await getState(handle.url)).agentListening; i++) await sleep(5);
    // The tab's connection drops once the desk has read the Send, before the desk answers it.
    handle.server.once("request", (req) => req.once("end", () => req.socket.destroy()));
    await post(handle.url, "api/send", { overallNote: "tab closed" }).catch(() => {});
    const event = await waiting;
    assert.equal(event.status, 200, "the waiting agent got the review");
    assert.equal(
      ((await event.json()) as { result: ReviewResult }).result.overallNote,
      "tab closed",
    );
    assert.equal((await getState(handle.url)).queuedReviews, 0, "handed over, not queued");
    assert.equal((await awaitEvent(handle.url, "?timeout=0.05")).status, 204, "delivered once");
    await post(handle.url, "api/save", {}); // wait for serialized delivery retirement
    const dir = await reviewDir(root, st.session);
    assert.deepEqual(
      JSON.parse(await readFile(path.join(dir, "undelivered-reviews.queue"), "utf8")).reviews,
      [],
    );
  });
});

test("a finalized desk retains queued reviews when only the optional Send marker is malformed", async () => {
  await withServer(async (first, root, st) => {
    await post(first.url, "api/send", { overallNote: "first" });
    await new Promise<void>((resolve) => first.server.close(() => resolve()));
    const file = path.join(await reviewDir(root, st.session), "undelivered-reviews.queue");
    const queue = JSON.parse(await readFile(file, "utf8"));
    await writeFile(file, JSON.stringify({ ...queue, lastSendId: 47 }));
    const next = await startServer({ state: st, open: false });
    try {
      assert.equal((await getState(next.url)).queuedReviews, 1);
      assert.equal((await post(next.url, "api/send", { overallNote: "second" })).status, 200);
      const saved = JSON.parse(await readFile(file, "utf8"));
      assert.deepEqual(
        saved.reviews.map((ev: { result: ReviewResult }) => ev.result.overallNote),
        ["first", "second"],
      );
    } finally {
      next.server.close();
    }
  });
});

test("an unreadable review queue logs once and starts empty; it cannot be loaded as review state", async (t) => {
  await withServer(async (first, root, st) => {
    await new Promise<void>((resolve) => first.server.close(() => resolve()));
    const file = path.join(await reviewDir(root, st.session), "undelivered-reviews.queue");
    await writeFile(file, JSON.stringify({ reviews: [{ kind: "review", result: { root } }] }));
    assert.equal(await loadLatestReview(root, st.session), null);
    for (const contents of ["broken json", JSON.stringify({ reviews: [null] })]) {
      await writeFile(file, contents);
      const stderr = t.mock.method(console, "error", () => {});
      const next = await startServer({ state: st, open: false });
      try {
        assert.equal((await getState(next.url)).queuedReviews, 0);
        assert.equal(stderr.mock.calls.length, 1);
        assert.match(
          String(stderr.mock.calls[0]!.arguments[0]),
          /could not read undelivered reviews/,
        );
      } finally {
        await new Promise<void>((resolve) => next.server.close(() => resolve()));
        stderr.mock.restore();
      }
    }
  });
});

test("Send fails when its durable review queue cannot be written", async () => {
  await withServer(async (handle, root, st) => {
    const dir = await reviewDir(root, st.session);
    await mkdir(path.join(dir, "undelivered-reviews.queue"));
    assert.equal((await post(handle.url, "api/send", { overallNote: "not sent" })).status, 500);
    assert.equal((await getState(handle.url)).queuedReviews, 0);
    assert.equal((await awaitEvent(handle.url, "?timeout=0.02")).status, 204);
  });
});

test("a save's answer carries the new save number, and the merged review when the tab was behind", async () => {
  await withServer(async (handle, _root, st) => {
    const seen = { token: null, reloadGeneration: 0, baseDiffHash: st.baseDiffHash };
    const signOff = (path: string) => ({
      fileSignOffs: { changed: [{ path, hash: "H" }], removed: [] },
    });
    // Tab A, on the desk's latest copy (0), signs off a.ts.
    const a = await post(handle.url, "api/save", { base: 0, changes: signOff("a.ts"), seen });
    const first = await a.json();
    assert.equal(first.saveNumber, 1);
    assert.equal(first.merged, undefined, "nothing landed since A's copy");
    // Tab B, still on copy 0, signs off b.ts: both land, and B gets the merged review back.
    const second = await post(handle.url, "api/save", {
      base: 0,
      changes: signOff("b.ts"),
      seen,
    }).then((r) => r.json());
    assert.equal(second.saveNumber, 2);
    assert.deepEqual(second.merged.reviewedFiles, ["a.ts", "b.ts"]);
    assert.deepEqual(st.reviewedFiles, ["a.ts", "b.ts"]);
    assert.equal((await getState(handle.url)).saveNumber, 2, "the state the tab reads carries it");
    // A Send uses the same contract, with its note.
    const sent = await post(handle.url, "api/send", {
      base: 1,
      changes: { fileSignOffs: { changed: [], removed: ["a.ts"] } },
      seen,
      overallNote: "Thanks",
    }).then((r) => r.json());
    assert.equal(sent.sent, true);
    assert.equal(sent.saveNumber, 3);
    assert.deepEqual(sent.merged.reviewedFiles, ["b.ts"]);
    // An old tab's full copy still lands, and counts.
    const copy = await post(handle.url, "api/save", { reviewedFiles: ["c.ts"] }).then((r) =>
      r.json(),
    );
    assert.equal(copy.saveNumber, 4);
    assert.deepEqual(st.reviewedFiles, ["c.ts"]);
    // A reset is applied too (PR mode: this root has no index for it to restore).
    st.mode = "pr";
    const reset = await post(handle.url, "api/reset", {}).then((r) => r.json());
    assert.equal(reset.state.saveNumber, 5);
  });
});

test("a save with changes but no save number is refused, and the desk is untouched", async () => {
  await withServer(async (handle, _root, st) => {
    const res = await post(handle.url, "api/save", {
      changes: { fileSignOffs: { changed: [{ path: "a.ts" }], removed: [] } },
    });
    assert.equal(res.status, 400);
    assert.equal((await res.json()).code, "INVALID_SAVE");
    assert.deepEqual(st.reviewedFiles, []);
    assert.equal(st.saveNumber, undefined);
  });
});

test("the save number continues from the stored one after the desk restarts", async () => {
  await withServer(async (first, root, st) => {
    const seen = { token: null, reloadGeneration: 0, baseDiffHash: st.baseDiffHash };
    for (const base of [0, 1])
      await post(first.url, "api/save", {
        base,
        changes: { comments: { changed: [], removed: [] } },
        seen,
      });
    await new Promise<void>((resolve) => first.server.close(() => resolve()));
    const saved = await loadLatestReview(root, st.session);
    const second = await startServer({ state: saved!, open: false });
    try {
      const answer = await post(second.url, "api/save", {
        base: 2,
        changes: { fileSignOffs: { changed: [{ path: "a.ts", hash: "H" }], removed: [] } },
        seen,
      }).then((r) => r.json());
      assert.equal(answer.saveNumber, 3);
    } finally {
      second.server.close();
    }
  });
});

test("the poll carries the save number, and /api/review the reviewer-owned fields it belongs to", async () => {
  await withServer(async (handle, _root, st) => {
    st.rawDiff = "HEAVY DIFF THAT MUST NOT RIDE THE READ";
    const seen = { token: null, reloadGeneration: 0, baseDiffHash: st.baseDiffHash };
    const poll = () => fetch(`${handle.url}api/poll`).then((r) => r.json());
    assert.equal((await poll()).saveNumber, 0, "a review never saved is at 0");
    await post(handle.url, "api/save", {
      base: 0,
      changes: { fileSignOffs: { changed: [{ path: "a.ts", hash: "H" }], removed: [] } },
      seen,
    });
    await post(handle.url, "api/comment", { path: "a.ts", lineNumber: 1, body: "a reply" });
    assert.equal((await poll()).saveNumber, 1);
    const read = (await fetch(`${handle.url}api/review`).then((r) => r.json())) as Record<
      string,
      any
    >;
    assert.deepEqual(Object.keys(read).sort(), ["baseDiffHash", "review", "saveNumber"]);
    assert.equal(read.saveNumber, 1);
    assert.equal(read.baseDiffHash, st.baseDiffHash);
    assert.deepEqual(Object.keys(read.review).sort(), [
      "annotations",
      "comments",
      "decisionFiles",
      "decisions",
      "lastAnnotationNumber",
      "reviewedFileHashes",
      "reviewedFiles",
      "settledTopics",
      "signedOffBlocks",
      "topicThreads",
    ]);
    assert.deepEqual(read.review.reviewedFiles, ["a.ts"]);
    assert.deepEqual(read.review.reviewedFileHashes, { "a.ts": "H" });
    assert.equal(read.review.comments.length, 1, "the agent's reply is the desk's too");
    const wire = JSON.stringify(read);
    assert.ok(!wire.includes("HEAVY DIFF"), "the raw diff stays off the read");
    assert.ok(!wire.includes("newContents") && !wire.includes("hunks"), "no file contents");
  });
});

test("a reviewer comment through /api/comment raises the save number; an agent's leaves it", async () => {
  await withServer(async (handle) => {
    const poll = async () =>
      ((await fetch(`${handle.url}api/poll`).then((r) => r.json())) as { saveNumber: number })
        .saveNumber;
    assert.equal(await poll(), 0);
    await post(handle.url, "api/comment", { path: "a.ts", lineNumber: 1, body: "a reply" });
    assert.equal(await poll(), 0, "the agent's reply rides the poll, not the save number");
    await post(handle.url, "api/comment", {
      path: "a.ts",
      lineNumber: 1,
      body: "the reviewer's",
      role: "user",
    });
    assert.equal(await poll(), 1, "idle tabs read the reviewer's comment");
    const read = await fetch(`${handle.url}api/review`).then((r) => r.json());
    assert.equal(read.saveNumber, 1);
    assert.equal(read.review.comments.length, 2);
  });
});

test("a topic question reaches await on the topic lane, the agent answers by thread id, and reset clears topic threads", async () => {
  await withServer(async (handle, _root, st) => {
    st.files = [];
    st.guide = {
      overview: "o",
      stages: [
        {
          id: "s",
          label: "S",
          groups: [
            {
              id: "g",
              title: "G",
              topics: [{ id: "t1", title: "T1", recorded: "ADR 7", body: "One.", covers: [] }],
            },
          ],
        },
      ],
    };
    const now = new Date().toISOString();
    const thread = {
      id: "th1",
      target: { topic: "t1", part: "recorded" },
      title: "",
      intent: "question",
      status: "open",
      comments: [
        {
          id: "q1",
          role: "user",
          intent: "question",
          body: "Which ADR?",
          createdAt: now,
          updatedAt: now,
        },
      ],
    };
    const seen = { token: null, reloadGeneration: 0, baseDiffHash: "base" };
    await post(handle.url, "api/save", {
      base: 0,
      changes: { topicThreads: { changed: [thread], removed: [] } },
      seen,
    });
    const ask = await post(handle.url, "api/ask", { topicThreadId: "th1", messageId: "q1" });
    assert.equal(ask.status, 200);
    const event = (await awaitEvent(handle.url, "?timeout=5").then((r) => r.json())) as {
      kind: string;
      questions: unknown[];
    };
    assert.equal(event.kind, "question");
    assert.deepEqual(event.questions, [
      {
        lane: "topic",
        id: "th1",
        topic: "t1",
        part: "recorded",
        quote: "ADR 7",
        body: "Which ADR?",
        mode: "repo",
        session: "s",
      },
    ]);
    const reply = await agentPost(handle.url, "api/topic-comment", { threadId: "th1", body: "7." });
    assert.equal(reply.status, 200);
    const poll = (await fetch(`${handle.url}api/poll`).then((r) => r.json())) as {
      topicThreads: Array<{ comments: Array<{ role: string; body: string }> }>;
    };
    assert.deepEqual(
      poll.topicThreads[0]!.comments.map((m) => [m.role, m.body]),
      [
        ["user", "Which ADR?"],
        ["agent", "7."],
      ],
    );
    const unknown = await agentPost(handle.url, "api/topic-comment", { threadId: "x", body: "y" });
    assert.equal(unknown.status, 404);
    await post(handle.url, "api/reset", {});
    assert.deepEqual(st.topicThreads, []);
  });
});

test("successful Sends persist all live topic text through guide replacement and restart", async () => {
  await withBlockDesk("before\n", "after\n", async ({ st, root, url, g, close }) => {
    await writeFile(path.join(root, ".gitignore"), ".galley/\n");
    g(["add", ".gitignore"]);
    g(["commit", "-qm", "ignore desk output"]);
    const topic = (id: string, title: string, body: string) => ({
      id,
      title,
      body,
      recorded: "f.txt",
      covers: [{ path: "f.txt" }],
    });
    const initial = [
      topic("settled", "One", "Try once."),
      topic("pending", "Two", "Keep the draft."),
      topic("removed", "Three", "Old topic."),
    ];
    const intermediate = [topic("settled", "One revised", "Try twice."), ...initial.slice(1)];
    const latest = [
      topic("settled", "One revised again", "Try three times."),
      topic("pending", "Two revised", "Discard the draft."),
      topic("new", "Four", "New topic."),
    ];
    const sentTopics = {
      round: 1,
      topics: {
        settled: { title: "One", body: "Try once." },
        pending: { title: "Two", body: "Keep the draft." },
        removed: { title: "Three", body: "Old topic." },
      },
    };
    const reload = async (topics: typeof initial) =>
      assert.equal(
        (
          await post(url, "api/reload", {
            guide: {
              overview: "o",
              stages: [{ id: "s", label: "S", groups: [{ id: "g", title: "G", topics }] }],
            },
          })
        ).status,
        200,
      );
    const settle = async (desk: string, state: ReviewState) => {
      const { coverHash: hash, textHash, revision } = state.topics!.settled!;
      const poll = await fetch(`${desk}api/poll`).then((res) => res.json());
      const seen = {
        token: null,
        reloadGeneration: poll.reloadGeneration,
        baseDiffHash: state.baseDiffHash,
      };
      assert.equal(
        (
          await post(desk, "api/save", {
            base: state.saveNumber ?? 0,
            changes: {
              settledTopics: {
                changed: [{ id: "settled", hash, textHash, revision }],
                removed: [],
              },
            },
            seen,
            sentTopics: { round: 300, topics: {} },
          })
        ).status,
        200,
      );
      assert.equal(state.settledTopics?.settled?.textHash, textHash);
    };

    await reload(initial);
    const loaded = await loadLatestReview(root, st.session);
    assert.ok(loaded);
    assert.equal(loaded.sentTopics, undefined, "a guide alone creates no baseline");
    await settle(url, st);
    assert.equal(
      (await post(url, "api/send", { sentTopics: { round: 99, topics: {} } })).status,
      200,
    );
    assert.deepEqual((await getState(url)).sentTopics, sentTopics);
    const receiptRevision = st.topicRevision;
    await reload(intermediate);
    await reload(latest);
    assert.deepEqual((await getState(url)).sentTopics, sentTopics);
    const directory = await reviewDir(root, st.session);
    const files = [st.persistFile!, `${st.id}-result.json`, "undelivered-reviews.queue"];
    const disk = await Promise.all(
      files.map((file) => readFile(path.join(directory, file), "utf8")),
    );
    const refused = await post(url, "api/send", {
      confirmedTopicRevision: receiptRevision,
      overallNote: "Review these changes",
    });
    assert.equal(refused.status, 409);
    assert.equal((await refused.json()).code, "STALE_TOPIC_SEND");
    assert.equal((await getState(url)).round, 2);
    assert.deepEqual((await getState(url)).sentTopics, sentTopics);
    assert.deepEqual(
      await Promise.all(files.map((file) => readFile(path.join(directory, file), "utf8"))),
      disk,
    );
    await close();
    const saved = await loadLatestReview(root, st.session);
    const base = await buildReviewState(root, { session: st.session });
    assert.ok(saved && base);
    const restarted = await mergeReviewState(base, saved);
    const desk = await startServer({ state: restarted, open: false, idleTimeoutMs: 0 });
    try {
      assert.deepEqual((await getState(desk.url)).sentTopics, sentTopics);
      const poll = await fetch(`${desk.url}api/poll`).then((res) => res.json());
      assert.equal(poll.sentTopicsRound, 1);
      assert.equal(poll.sentTopics, undefined);
      const event = (await awaitEvent(desk.url, "?timeout=1").then((res) =>
        res.json(),
      )) as AwaitEvent;
      assert.equal(event.kind, "review");
      assert.deepEqual(event.result.topics, { settled: ["settled"], todo: ["pending", "removed"] });
      await settle(desk.url, restarted);
      assert.deepEqual((await getState(desk.url)).sentTopics, sentTopics);
      const dir = await reviewDir(root, st.session);
      const queue = path.join(dir, "undelivered-reviews.queue");
      const rename = fs.rename;
      const result = path.join(dir, `${st.id}-result.json`);
      const resultWrite = fs.writeFile;
      const failResult = mock.method(
        fs,
        "writeFile",
        async (...args: Parameters<typeof resultWrite>) => {
          if (args[0] === result) throw new Error("cannot write result");
          return resultWrite(...args);
        },
      );
      try {
        assert.equal((await post(desk.url, "api/send", {})).status, 500);
        assert.deepEqual((await getState(desk.url)).sentTopics, sentTopics);
        assert.deepEqual((await loadLatestReview(root, st.session))?.sentTopics, sentTopics);
      } finally {
        failResult.mock.restore();
      }
      for (const target of [path.join(dir, st.persistFile!), queue]) {
        const fault = mock.method(
          fs,
          "rename",
          async (...[from, to]: Parameters<typeof rename>) => {
            if (to === target) throw new Error("cannot commit Send");
            return rename(from, to);
          },
        );
        try {
          assert.equal((await post(desk.url, "api/send", {})).status, 500);
          assert.deepEqual((await getState(desk.url)).sentTopics, sentTopics);
          const afterFailure = await loadLatestReview(root, st.session);
          assert.deepEqual(afterFailure?.sentTopics, sentTopics);
          assert.equal(afterFailure?.round, 2);
        } finally {
          fault.mock.restore();
        }
      }
      assert.equal((await post(desk.url, "api/send", {})).status, 200);
      const next = {
        round: 2,
        topics: {
          settled: { title: "One revised again", body: "Try three times." },
          pending: { title: "Two revised", body: "Discard the draft." },
          new: { title: "Four", body: "New topic." },
        },
      };
      assert.deepEqual((await getState(desk.url)).sentTopics, next);
      assert.deepEqual((await loadLatestReview(root, st.session))?.sentTopics, next);
      assert.equal((await post(desk.url, "api/reset", {})).status, 200);
      assert.equal((await getState(desk.url)).sentTopics, undefined);
      assert.equal((await loadLatestReview(root, st.session))?.sentTopics, undefined);
    } finally {
      await new Promise<void>((resolve) => desk.server.close(() => resolve()));
    }
  });
});
