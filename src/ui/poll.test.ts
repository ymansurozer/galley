import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { Window } from "happy-dom";
import {
  addPostedComment,
  carryTopicSignOffs,
  mergeReviewerSave,
  reviewerFields,
  topicWarnings,
} from "../state.js";
import type { ReviewComment } from "../types.js";

// Real poll/status/render modules, adapted from the independent starvation probe. HTTP
// snapshots and response ordering are controlled; bundles never write generated output.
const bundle = build({
  stdin: {
    contents:
      'import {S,saver,persist,persistSoon,confirmDesk} from "./store"; import {pollState,adoptDeskStatus} from "./poll"; import {deleteComment,turnComment} from "./comments"; import {acceptChange,resetWholeReview} from "./decisions"; import {submitUiComposer,placedInApp} from "./uilane"; import {renderMarkdown} from "./markdown"; import {askComment} from "./comments"; import {approveFile} from "./decisions"; import {installCloseWarning,deskReachMessage,deskRestartCommand} from "./reach"; import {prepareSendReceipt,send,sendCancel,sendConfirm} from "./send"; window.h={S,saver,persist,persistSoon,confirmDesk,pollState,adoptDeskStatus,deleteComment,turnComment,acceptChange,resetWholeReview,submitUiComposer,placedInApp,renderMarkdown,askComment,approveFile,installCloseWarning,deskReachMessage,deskRestartCommand,prepareSendReceipt,send,sendCancel,sendConfirm};',
    resolveDir: fileURLToPath(new URL(".", import.meta.url)),
  },
  bundle: true,
  write: false,
  platform: "browser",
  format: "iife",
  logLevel: "silent",
});
const ids = [
  ...readFileSync(new URL("index.html", import.meta.url), "utf8").matchAll(/\bid="([^"]+)"/g),
].map((m) => m[1]);

async function until(check: () => unknown) {
  const deadline = Date.now() + 5000;
  while (!check()) {
    assert.ok(Date.now() < deadline, "bounded poll wait");
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

// The desk a fixture's tab talks to: its review, and the diff it held before its latest reload.
// Two fixtures given one desk are two tabs open on it.
type Desk = { server: any; priorDiff: any };
async function fixture(t: { after: (fn: () => Promise<void>) => void }, shared?: Desk) {
  const win = new Window({
    url: "http://localhost:41000/",
    settings: { disableIframePageLoading: true },
  });
  const pending: Array<{ snapshot: any; release: (payload?: any) => void; fail: () => void }> = [];
  // The desk's failures: it doesn't answer at all, it answers saves and Sends with an error (before
  // applying them, or after: `failingAfter`), or a save's request hangs with no answer until the
  // tab gives it up. `holdSend` and `holdSave` park
  // the next Send or save, before the desk applies it, until the test releases it; `holdReview`
  // parks the next read of the review (/api/review) after the desk answered it, and `holdReset`
  // the next reset before the desk applies it. `hangReset` leaves the next reset unanswered until the
  // tab gives it up, the desk never having applied it ("before") or having applied it ("after").
  const desk = {
    down: false,
    failing: false,
    failingAfter: false,
    hang: false,
    holdSend: undefined as undefined | Promise<void>,
    holdSave: undefined as undefined | Promise<void>,
    holdSaveAnswer: undefined as undefined | Promise<void>,
    holdReview: undefined as undefined | Promise<void>,
    holdReset: undefined as undefined | Promise<void>,
    hangReset: undefined as undefined | "before" | "after",
  };
  let h: any;
  const polls: Promise<void>[] = [];
  t.after(async () => {
    // A save the desk never took keeps retrying, and the window waits on its timers: bring the
    // desk back and let it land.
    Object.assign(desk, { down: false, failing: false, failingAfter: false, hang: false });
    h.saver.retryNow();
    await h.saver.settled();
    for (const request of pending) request.release();
    await Promise.all(polls);
    await win.happyDOM.waitUntilComplete();
    await win.happyDOM.close();
  });
  // The tab's clock (the window has its own Date), moved by hand for the three-second rule. It is
  // fixed before the bundle runs: the store stamps its last answer at load, and a slow setup would
  // otherwise leave that stamp seconds behind the clock, showing the unreachable banner too early.
  let clock = Date.now();
  win.Date.now = () => clock;
  win.document.body.innerHTML = ids.map((id) => `<div id="${id}"></div>`).join("");
  win.eval((await bundle).outputFiles[0]!.text);
  h = (win as any).h;
  await until(() => h.renderMarkdown("**ready**").includes("<strong>"));
  const { S } = h;
  S.state = {
    root: "/repo",
    project: "project",
    branch: "branch",
    ui: { target: "http://localhost:3000/entry" },
    files: [],
    mode: "pr",
    changes: [
      {
        id: "change",
        path: "a.ts",
        status: "pending",
        stableKey: "key",
        contentHash: "content",
        hunkIndex: 0,
        side: "additions",
        lineNumber: 1,
        title: "Change",
      },
    ],
    comments: [],
    annotations: [],
    baseDiffHash: "base",
    decisions: [],
    decisionFiles: [],
    reviewedFiles: [],
    reviewedFileHashes: {},
    signedOffBlocks: {},
  };
  S.lastBaseDiffHash = "base";
  const deskState: Desk = shared ?? {
    priorDiff: JSON.parse(JSON.stringify(S.state)),
    server: {
      ...JSON.parse(JSON.stringify(S.state)),
      uiProxy: { port: 41001, token: "first" },
      reloadGeneration: 0,
      uiRefreshGeneration: 0,
      agentRecentlyActive: false,
      queuedQuestions: 0,
    },
  };
  h.adoptDeskStatus(deskState.server);
  h.confirmDesk(S.state);
  const saves: any[] = [];
  const asks: any[] = [];
  // Every request the tab made, by path, in order.
  const requests: string[] = [];
  win.fetch = (async (url: string, options: any) => {
    requests.push(url);
    if (desk.down) throw new TypeError("Failed to fetch");
    if (desk.failing && (url === "/api/save" || url === "/api/send"))
      return { ok: false, status: 500, json: async () => ({ ok: false, code: "INTERNAL" }) };
    if (url === "/api/save" && desk.hang)
      return new Promise((_resolve, reject) =>
        options.signal?.addEventListener("abort", () => reject(new Error("aborted"))),
      );
    if (url === "/api/send" && desk.holdSend) {
      const hold = desk.holdSend;
      desk.holdSend = undefined;
      await hold;
    }
    if (url === "/api/save" && desk.holdSave) {
      const hold = desk.holdSave;
      desk.holdSave = undefined;
      await hold;
    }
    if (url === "/api/save" || url === "/api/send") {
      const body = JSON.parse(options.body);
      saves.push(body);
      const server = deskState.server;
      const { unplaced, saveNumber, merged } = await mergeReviewerSave(
        server,
        body,
        {
          token: server.uiProxy.token,
          reloadGeneration: server.reloadGeneration,
        },
        deskState.priorDiff,
      );
      if (desk.failingAfter)
        return { ok: false, status: 500, json: async () => ({ ok: false, code: "INTERNAL" }) };
      // As the wire carries it: plain JSON, out of the desk's realm.
      const answer = JSON.parse(
        JSON.stringify({
          ok: true,
          saveNumber,
          topicWarnings: topicWarnings(server),
          ...(url === "/api/send" && { sent: true }),
          ...(unplaced && { unplaced }),
          ...(merged && { merged }),
        }),
      );
      const holdAnswer = desk.holdSaveAnswer;
      desk.holdSaveAnswer = undefined;
      return { ok: true, json: async () => (await holdAnswer, answer) };
    }
    if (url === "/api/reset") {
      const hang = desk.hangReset;
      desk.hangReset = undefined;
      const unanswered = () =>
        new Promise((_resolve, reject) =>
          options.signal?.addEventListener("abort", () => reject(new Error("aborted"))),
        );
      if (hang === "before") return unanswered();
      const hold = desk.holdReset;
      desk.holdReset = undefined;
      await hold;
      // What the desk's reset clears (server.ts, /api/reset), and the number it raises.
      Object.assign(deskState.server, {
        comments: [],
        annotations: [],
        lastAnnotationNumber: 0,
        reviewedFiles: [],
        reviewedFileHashes: {},
        signedOffBlocks: {},
        decisionFiles: [],
        decisions: [],
        saveNumber: (deskState.server.saveNumber ?? 0) + 1,
      });
      if (hang === "after") return unanswered();
      const state = JSON.parse(JSON.stringify(deskState.server));
      return { ok: true, json: async () => ({ ok: true, state }) };
    }
    if (url === "/api/ask") {
      asks.push(JSON.parse(options.body));
      return { ok: true, json: async () => ({ ok: true }) };
    }
    const snapshot = structuredClone(deskState.server);
    if (url === "/api/review") {
      const read = JSON.parse(
        JSON.stringify({
          saveNumber: snapshot.saveNumber ?? 0,
          baseDiffHash: snapshot.baseDiffHash,
          review: reviewerFields(snapshot),
          topicWarnings: topicWarnings(snapshot),
        }),
      );
      const hold = desk.holdReview;
      desk.holdReview = undefined;
      return { ok: true, json: async () => (await hold, read) };
    }
    return {
      ok: true,
      json: () =>
        url === "/api/state"
          ? new Promise((resolve, reject) =>
              pending.push({
                snapshot,
                release: (payload = snapshot) => resolve(payload),
                fail: () => reject(new Error("transfer failed")),
              }),
            )
          : Promise.resolve(
              url === "/api/tree"
                ? { files: [] }
                : Object.fromEntries([
                    ["saveNumber", snapshot.saveNumber ?? 0],
                    ...[
                      "baseDiffHash",
                      "guide",
                      "comments",
                      "ui",
                      "annotations",
                      "topicThreads",
                      "topicRevision",
                      "project",
                      "branch",
                      "uiProxy",
                      "reloadGeneration",
                      "uiRefreshGeneration",
                      "agentActivity",
                      "agentListening",
                      "agentRecentlyActive",
                      "queuedQuestions",
                      "queuedReviews",
                    ]
                      .filter((key) => key in snapshot)
                      .map((key) => [key, snapshot[key]]),
                  ]),
            ),
    };
  }) as any;
  return {
    S,
    h,
    win,
    saves,
    asks,
    requests,
    desk,
    pending,
    advance: (ms: number) => (clock += ms),
    deskState,
    server: () => deskState.server,
    update: (patch: any) => (deskState.server = { ...deskState.server, ...patch }),
    // The tab and the desk were both given the same records by hand: they're the confirmed copy.
    confirm: () => h.confirmDesk({ ...S.state, saveNumber: deskState.server.saveNumber }),
    poll: () => {
      const poll = h.pollState();
      polls.push(poll);
      return poll;
    },
  };
}

const updateFor = (branch: "diff" | "guide", label: string) =>
  branch === "diff"
    ? { baseDiffHash: label }
    : {
        guide: { title: label, overview: label, files: [] },
        changes: [
          { id: "change", path: "a.ts", status: "pending", part: 2, skim: { reason: label } },
        ],
      };
const adopted = (f: Awaited<ReturnType<typeof fixture>>, branch: "diff" | "guide") =>
  branch === "diff" ? f.S.lastBaseDiffHash : f.S.state.guide?.title;

const reviewerComment: ReviewComment = {
  id: "reviewer",
  role: "user",
  path: "a.ts",
  side: "additions",
  lineNumber: 1,
  body: "Original objection",
  intent: "question",
  status: "open",
  createdAt: "2026-10-23T12:00:00Z",
  updatedAt: "2026-10-23T12:00:00Z",
};
const reviewerAnnotation = {
  id: "pin",
  number: 1,
  intent: "question",
  status: "open",
  placement: "unvisited",
  page: {
    url: "http://localhost:3000/",
    route: "/",
    viewport: { width: 1000, height: 700, dpr: 1 },
  },
  target: { kind: "page" },
  comments: [{ ...reviewerComment, id: "annotation-message" }],
};

for (const branch of ["diff", "guide"] as const) {
  for (const newerLite of [true, false]) {
    test(`${branch} rejects a completed reviewer deletion's old snapshot (${newerLite ? "with" : "without"} a newer lite tick)`, async (t) => {
      const f = await fixture(t);
      f.S.state.comments = [structuredClone(reviewerComment)];
      f.update({ comments: [structuredClone(reviewerComment)], ...updateFor(branch, "updated") });
      f.confirm();
      const owner = f.poll();
      await until(() => f.pending.length === 1);
      const originalState = f.S.state;
      await f.h.deleteComment("reviewer");
      await f.h.saver.settled();
      assert.equal(
        f.h.saver.isBusy(),
        false,
        "the save has fully completed before old data arrives",
      );
      assert.equal(f.S.state, originalState, "the mutation did not replace ReviewState");
      assert.equal(f.server().comments.length, 0, "real backend save merging stored the deletion");
      if (newerLite) await f.poll();
      f.pending[0]!.release();
      await owner;
      assert.equal(
        f.S.state.comments.length,
        0,
        "the old transfer cannot resurrect a deleted comment",
      );
      assert.notEqual(adopted(f, branch), "updated", "outdated work waits for a fresh snapshot");
      f.h.persist();
      await f.h.saver.settled();
      assert.equal(f.server().comments.length, 0, "the next save cannot persist a resurrection");
      const retry = f.poll();
      await until(() => f.pending.length === 2);
      f.pending[1]!.release();
      await retry;
      assert.equal(adopted(f, branch), "updated");
      assert.equal(f.S.state.comments.length, 0);
    });
  }

  test(`${branch} preserves saved in-place modifications and decisions across an old transfer`, async (t) => {
    const f = await fixture(t);
    f.S.state.comments = [structuredClone(reviewerComment)];
    f.S.state.annotations = [structuredClone(reviewerAnnotation)];
    f.update({
      comments: [structuredClone(reviewerComment)],
      annotations: [structuredClone(reviewerAnnotation)],
      ...updateFor(branch, "updated"),
    });
    f.confirm();
    const owner = f.poll();
    await until(() => f.pending.length === 1);
    f.h.turnComment("reviewer"); // question -> change request: same record, no agent Ask
    await f.h.acceptChange("change", "rejected");
    f.S.composerOpen = true;
    f.S.composerAnnotation = "pin";
    f.S.editingCommentId = "annotation-message";
    f.S.composerBody = "Revised annotation text";
    f.h.submitUiComposer("action");
    await f.h.saver.settled();
    assert.equal(f.S.state.comments[0].intent, "action");
    assert.equal(f.server().comments[0].intent, "action");
    assert.equal(f.S.state.decisions[0].status, "rejected");
    assert.equal(f.server().decisions[0].status, "rejected");
    assert.equal(f.server().annotations[0].comments[0].body, "Revised annotation text");
    await f.poll();
    f.pending[0]!.release();
    await owner;
    assert.equal(f.S.state.comments[0].intent, "action");
    assert.equal(f.S.state.decisions[0].status, "rejected");
    assert.equal(f.S.state.annotations[0].comments[0].body, "Revised annotation text");
    assert.notEqual(adopted(f, branch), "updated");
    const retry = f.poll();
    await until(() => f.pending.length === 2);
    f.pending[1]!.release();
    await retry;
    assert.equal(adopted(f, branch), "updated");
    assert.equal(f.S.state.comments[0].intent, "action");
    assert.equal(f.S.state.decisions[0].status, "rejected");
    assert.equal(f.S.state.annotations[0].comments[0].body, "Revised annotation text");
  });

  test(`${branch} invalidates old work when a real placement callback requests a deferred save`, async (t) => {
    const f = await fixture(t);
    for (const phase of ["waiting", "completed"] as const) {
      const annotation = structuredClone(reviewerAnnotation);
      annotation.page.route = f.S.app.route;
      annotation.page.url = new URL(f.S.app.route, "http://localhost:3000").href;
      f.S.state.annotations = [annotation];
      f.update({ annotations: [structuredClone(annotation)], ...updateFor(branch, phase) });
      f.confirm();
      const start = f.pending.length;
      const owner = f.poll();
      await until(() => f.pending.length === start + 1);
      const generation = f.h.saver.generation();
      const saved = f.saves.length;
      const originalTimeout = f.win.setTimeout.bind(f.win);
      let dispatch: (() => void) | undefined;
      f.win.setTimeout = ((callback: () => void, ms: number, ...args: any[]) => {
        if (ms === 1000) dispatch = callback;
        return originalTimeout(callback, ms, ...args);
      }) as any;
      f.h.placedInApp([{ id: "pin", placement: "placed" }]);
      f.win.setTimeout = originalTimeout;
      assert.ok(dispatch, "the real placement callback requested persistSoon");
      assert.ok(
        f.h.saver.generation() > generation,
        "deferred mutation is visible before dispatch",
      );
      assert.equal(f.h.saver.isBusy(), false);
      assert.equal(f.saves.length, saved);
      if (phase === "completed") {
        dispatch!();
        await f.h.saver.settled();
      }
      await f.poll();
      f.pending[start]!.release();
      await owner;
      assert.notEqual(
        adopted(f, branch),
        phase,
        "even an idle or unsent save invalidates the snapshot",
      );
      assert.equal(f.S.state.annotations[0].placement, "placed");
      if (phase === "waiting") {
        dispatch!();
        await f.h.saver.settled();
      }
      assert.equal(f.server().annotations[0].placement, "placed");
      const retry = f.poll();
      await until(() => f.pending.length === start + 2);
      f.pending[start + 1]!.release();
      await retry;
      assert.equal(adopted(f, branch), phase);
      assert.equal(f.S.state.annotations[0].placement, "placed");
    }
  });
}

for (const branch of ["diff", "guide"] as const) {
  test(`${branch} adoption progresses through repeated identical-revision lite polls`, async (t) => {
    const f = await fixture(t);
    f.S.state.annotations = [structuredClone(reviewerAnnotation)];
    f.update({
      ...updateFor(branch, "updated"),
      reloadGeneration: 1,
      annotations: [structuredClone(reviewerAnnotation)],
    });
    f.confirm();
    const owner = f.poll();
    await until(() => f.pending.length === 1);
    const saveGeneration = f.h.saver.generation();
    const ticks: Promise<void>[] = [];
    for (let i = 1; i <= 5; i++) {
      const annotations = structuredClone(f.server().annotations);
      annotations[0].comments.push({
        ...reviewerComment,
        id: `agent-${i}`,
        role: "agent",
        body: `Reply ${i}`,
      });
      f.update({
        annotations,
        agentRecentlyActive: true,
        queuedQuestions: i,
        branch: `latest-${i}`,
        comments: [
          {
            id: "reply",
            role: "agent",
            path: "a.ts",
            side: "additions",
            lineNumber: 1,
            body: "Latest reply",
            status: "open",
            createdAt: "2026-10-23T12:00:00Z",
            updatedAt: "2026-10-23T12:00:00Z",
          },
        ],
      });
      ticks.push(f.poll());
      await until(() => f.S.queuedQuestions === i);
    }
    f.pending[0]!.release();
    await owner;
    assert.equal(
      adopted(f, branch),
      "updated",
      "a completed matching full snapshot makes progress",
    );
    assert.equal(f.pending.length, 1, "unchanged ticks share the pending full-state work");
    await Promise.all(ticks);
    assert.equal(
      f.S.agentRecentlyActive,
      true,
      "old full-state liveness never overrides a newer lite poll",
    );
    assert.equal(f.S.queuedQuestions, 5);
    assert.equal(f.S.state.branch, "latest-5", "names come from the newest lite snapshot");
    assert.equal(f.S.state.comments[0].body, "Latest reply");
    assert.equal(f.S.state.annotations[0].comments.length, 6);
    assert.equal(
      f.h.saver.generation(),
      saveGeneration,
      "agent-only reply polling is not reviewer save activity",
    );
    assert.equal(f.S.reloadGeneration, 1);
    assert.equal("reloadGeneration" in f.S.state, false);
    assert.equal("agentRecentlyActive" in f.S.state, false);
    if (branch === "guide") {
      assert.equal(f.S.state.changes[0].part, 2);
      assert.equal(f.S.state.changes[0].skim.reason, "updated");
    }
    await f.poll();
    assert.equal(f.pending.length, 1, "adoption prevents another unchanged full fetch");
  });

  test(`${branch} full-state work rejects obsolete revisions, targets and process tokens`, async (t) => {
    const f = await fixture(t);
    for (const invalidation of ["revision", "token", "target", "counter"] as const) {
      const firstLabel = `${invalidation}-old`;
      f.update({
        ...updateFor(branch, firstLabel),
        reloadGeneration: f.server().reloadGeneration + 1,
      });
      const start = f.pending.length;
      const old = f.poll();
      await until(() => f.pending.length === start + 1);
      const before = adopted(f, branch);
      const latestLabel = invalidation === "revision" ? `${invalidation}-new` : firstLabel;
      f.update({
        ...updateFor(branch, latestLabel),
        ...(invalidation === "token"
          ? {
              uiProxy: { port: 41001, token: "restart" },
              reloadGeneration: 0,
              uiRefreshGeneration: 0,
            }
          : {}),
        ...(invalidation === "target"
          ? { ui: { target: "http://localhost:3000/replacement" } }
          : {}),
        ...(invalidation === "counter"
          ? {
              reloadGeneration: f.server().reloadGeneration + 1,
              uiRefreshGeneration: f.server().uiRefreshGeneration + 1,
            }
          : {}),
      });
      const current = f.poll();
      await until(() => f.pending.length === start + 2);
      const token = f.S.uiProxy.token;
      const generation = f.S.reloadGeneration;
      if (invalidation === "token") {
        f.pending[start + 1]!.release();
        await current;
      }
      f.pending[start]!.release();
      await old;
      assert.equal(
        adopted(f, branch),
        invalidation === "token" ? latestLabel : before,
        `${invalidation}: old full snapshot is discarded, even after newer adoption`,
      );
      assert.equal(f.S.uiProxy.token, token);
      assert.equal(f.S.reloadGeneration, generation);
      f.pending[start + 1]!.release();
      await current;
      assert.equal(adopted(f, branch), latestLabel);
      await f.poll();
      assert.equal(f.pending.length, start + 2);
    }
  });

  test(`${branch} validates returned revisions and retries rejected or failed full-state work`, async (t) => {
    const f = await fixture(t);
    for (const failure of ["revision", "token", "refresh counter", "network"] as const) {
      const start = f.pending.length;
      f.update({
        ...updateFor(branch, failure),
        reloadGeneration: f.server().reloadGeneration + 1,
        ...(failure === "refresh counter"
          ? { uiRefreshGeneration: f.server().uiRefreshGeneration + 1 }
          : {}),
      });
      const stale = f.poll();
      await until(() => f.pending.length === start + 1);
      const request = f.pending[start]!;
      if (failure === "network") request.fail();
      else
        request.release({
          ...request.snapshot,
          ...(failure === "revision" ? updateFor(branch, "obsolete") : {}),
          ...(failure === "token" ? { uiProxy: { port: 41001, token: "obsolete" } } : {}),
          ...(failure === "refresh counter"
            ? { uiRefreshGeneration: request.snapshot.uiRefreshGeneration - 1 }
            : {}),
        });
      await stale;
      assert.notEqual(adopted(f, branch), "obsolete");
      assert.notEqual(adopted(f, branch), failure);
      const retry = f.poll();
      await until(() => f.pending.length === start + 2);
      request.release();
      f.pending[start + 1]!.release();
      await retry;
      assert.equal(adopted(f, branch), failure);
    }
  });
}

// The desk unreachable: what the tab keeps, what it shows, and how it recovers.
const reviewFile = {
  path: "a.ts",
  hunks: [],
  contentHash: "H",
  changeKind: "modified",
  added: 1,
  removed: 0,
};
// The window's objects come from its own realm: compare them as plain data.
const plain = (value: unknown) => JSON.parse(JSON.stringify(value));
async function outageFixture(t: Parameters<typeof fixture>[0]) {
  const f = await fixture(t);
  Object.assign(f.S.state, { session: "review", target: "feature" });
  f.S.state.files = [structuredClone(reviewFile)];
  f.update({ files: [structuredClone(reviewFile)], session: "review", target: "feature" });
  f.h.installCloseWarning();
  return f;
}

test("an approval made while the desk is down is kept, shown as unsaved, and saved once it answers", async (t) => {
  const f = await outageFixture(t);
  f.desk.down = true;
  await f.poll();
  await f.h.approveFile("a.ts", { advance: false });
  assert.equal(await f.h.saver.settled(), false, "the save did not land");
  assert.deepEqual(plain(f.S.state.reviewedFiles), ["a.ts"], "the tab keeps the approval");
  assert.deepEqual(f.server().reviewedFiles, []);
  assert.equal(f.S.reach, null, "a desk silent for under three seconds shows nothing");
  f.advance(3000);
  await f.poll();
  assert.deepEqual(plain(f.S.reach), { kind: "unreachable", unsaved: true });
  assert.match(f.h.deskReachMessage().detail, /unsaved changes/);
  assert.equal(f.h.deskRestartCommand(), "galley pr feature --session review");
  f.desk.down = false;
  await f.poll();
  assert.ok(f.S.reach, "the banner stays until the held save has landed");
  assert.equal(await f.h.saver.settled(), true);
  assert.deepEqual(f.server().reviewedFiles, ["a.ts"], "saved with no action from the reviewer");
  await f.poll();
  assert.equal(f.S.reach, null);
});

test("a failed save whose retry lands within three seconds shows no banner", async (t) => {
  const f = await outageFixture(t);
  f.desk.down = true;
  await f.h.approveFile("a.ts", { advance: false });
  assert.equal(await f.h.saver.settled(), false);
  f.advance(2000);
  f.desk.down = false;
  await f.poll();
  assert.equal(await f.h.saver.settled(), true);
  await f.poll();
  assert.equal(f.S.reach, null);
  assert.deepEqual(f.server().reviewedFiles, ["a.ts"]);
});

test("a desk that answers saves with an error can't save, and the tab keeps retrying", async (t) => {
  const f = await outageFixture(t);
  f.desk.failing = true;
  await f.h.approveFile("a.ts", { advance: false });
  assert.equal(await f.h.saver.settled(), false, "an error answer is not saved");
  f.advance(3000);
  await f.poll();
  await f.h.saver.settled();
  await f.poll();
  assert.deepEqual(
    plain(f.S.reach),
    { kind: "unsaved", unsaved: true },
    "not unreachable: it answers",
  );
  assert.deepEqual(f.server().reviewedFiles, []);
  await f.h.saver.settled(); // the retry that poll started, still answered with an error
  f.desk.failing = false;
  await f.poll();
  assert.equal(await f.h.saver.settled(), true);
  await f.poll();
  assert.equal(f.S.reach, null);
  assert.deepEqual(f.server().reviewedFiles, ["a.ts"]);
});

test("held changes wait out a desk restart with a changed diff, then ride onto it", async (t) => {
  const f = await outageFixture(t);
  f.desk.down = true;
  await f.h.approveFile("a.ts", { advance: false });
  assert.equal(await f.h.saver.settled(), false);
  // The desk comes back on a new diff with a new file; it remembers the one the tab is on.
  const added = { ...reviewFile, path: "b.ts", contentHash: "B" };
  f.update({
    baseDiffHash: "next",
    files: [structuredClone(reviewFile), added],
    uiProxy: { port: 41001, token: "restart" },
  });
  f.desk.down = false;
  await f.poll();
  assert.equal(f.pending.length, 0, "the changed diff waits for the held save");
  assert.equal(f.S.lastBaseDiffHash, "base");
  assert.equal(await f.h.saver.settled(), true);
  assert.deepEqual(f.server().reviewedFiles, ["a.ts"], "the desk carried the approval");
  const adopt = f.poll();
  await until(() => f.pending.length === 1);
  f.pending[0]!.release();
  await adopt;
  assert.equal(f.S.lastBaseDiffHash, "next");
  assert.deepEqual(
    f.S.state.files.map((file: { path: string }) => file.path),
    ["a.ts", "b.ts"],
  );
  assert.deepEqual(
    plain(f.S.state.reviewedFiles),
    ["a.ts"],
    "the approval is there on the new diff",
  );
});

test("a save the desk can't place says so, lands its comments, and the tab takes the desk's review", async (t) => {
  const f = await outageFixture(t);
  // The tab is on a diff older than the one before the desk's.
  f.S.state.baseDiffHash = f.S.lastBaseDiffHash = "ancient";
  f.S.state.comments = [structuredClone(reviewerComment)];
  await f.h.approveFile("a.ts", { advance: false });
  assert.equal(await f.h.saver.settled(), true);
  assert.match(f.S.toastMsg, /couldn't be carried over/);
  assert.deepEqual(f.server().reviewedFiles, [], "the desk kept its own verdicts");
  assert.deepEqual(
    f.server().comments.map((c: { id: string }) => c.id),
    ["reviewer"],
  );
  const adopt = f.poll();
  await until(() => f.pending.length === 1);
  f.pending[0]!.release();
  await adopt;
  assert.equal(f.S.lastBaseDiffHash, "base");
  assert.deepEqual(plain(f.S.state.reviewedFiles), []);
  assert.match(f.S.toastMsg, /couldn't be carried over/, "the notice stays long enough to read");
  assert.deepEqual(
    f.S.state.comments.map((c: { id: string }) => c.id),
    ["reviewer"],
  );
});

test("closing a tab asks first only while it holds unsaved changes", async (t) => {
  const f = await outageFixture(t);
  const closing = () => {
    const event = new f.win.Event("beforeunload", { cancelable: true });
    f.win.dispatchEvent(event);
    return event.defaultPrevented;
  };
  assert.equal(closing(), false);
  f.desk.down = true;
  await f.h.approveFile("a.ts", { advance: false });
  await f.h.saver.settled();
  assert.equal(closing(), true);
  f.desk.down = false;
  await f.poll();
  await f.h.saver.settled();
  assert.equal(closing(), false);
});

for (const failure of ["down", "failing"] as const) {
  test(`a Send the desk doesn't take (${failure}) keeps its dialog open with the note`, async (t) => {
    const f = await outageFixture(t);
    f.S.send = f.h.send;
    f.S.sendOpen = true;
    f.S.sendNote = "Ship it after the rename";
    f.desk[failure] = true;
    await f.h.sendConfirm();
    assert.equal(f.S.sendOpen, true);
    assert.equal(f.S.sendNote, "Ship it after the rename");
    assert.equal(f.S.sendFailed, true);
    assert.equal(f.S.awaitingAgent, false);
    f.desk[failure] = false;
    await f.h.sendConfirm();
    assert.equal(f.S.sendOpen, false);
    assert.equal(f.S.sendFailed, false);
    assert.equal(f.S.awaitingAgent, true);
    assert.equal(f.saves.at(-1).overallNote, "Ship it after the rename");
  });
}

test("a receipt opened before a topic update requires a new confirmation and keeps the note", async (t) => {
  const f = await outageFixture(t);
  f.S.send = f.h.send;
  f.S.state.topicRevision = 2;
  f.h.prepareSendReceipt();
  f.S.sendOpen = true;
  f.S.sendNote = "  Keep this note  ";
  f.S.state.topicRevision = 3;
  await f.h.sendConfirm();
  assert.equal(f.saves.length, 0);
  assert.equal(f.S.sendOpen, true);
  assert.equal(f.S.sendStale, true);

  f.h.sendCancel();
  f.h.prepareSendReceipt();
  f.S.sendOpen = true;
  assert.equal(f.S.sendNote, "  Keep this note  ");
  assert.equal(f.S.sendStale, false);
  await f.h.sendConfirm();
  assert.equal(f.S.sendOpen, false);
  assert.equal(f.saves.at(-1).confirmedTopicRevision, 3);
  assert.equal(f.saves.at(-1).overallNote, "Keep this note");
});

for (const reopen of [false, true]) {
  test(`a late stale Send keeps the ${reopen ? "newer draft" : "dismissed note"}`, async (t) => {
    const f = await outageFixture(t);
    let refuse!: (outcome: "stale") => void;
    f.S.send = () => new Promise<"stale">((resolve) => (refuse = resolve));
    f.h.prepareSendReceipt();
    f.S.sendOpen = true;
    f.S.sendNote = "  First note  ";
    const first = f.h.sendConfirm();
    f.h.sendCancel();
    if (reopen) {
      f.h.prepareSendReceipt();
      f.S.sendOpen = true;
      f.S.sendNote = "New draft";
    }
    refuse("stale");
    await first;
    assert.match(f.S.toastMsg, /review the updated wording/i);
    assert.equal(f.S.sendOpen, reopen);
    if (!reopen) f.h.prepareSendReceipt();
    assert.equal(f.S.sendNote, reopen ? "New draft" : "  First note  ");
  });
}

test("an Ask whose save has not landed is marked undelivered and returns", async (t) => {
  const f = await outageFixture(t);
  f.desk.down = true;
  f.S.state.comments = [structuredClone(reviewerComment)];
  f.h.persist();
  await f.h.askComment("reviewer");
  assert.equal(f.S.undeliveredAsks.has("reviewer"), true);
  assert.match(f.S.toastMsg, /goes with the next Send/);
  assert.equal(f.asks.length, 0, "nothing asked of a desk that has no copy of the question");
  f.desk.down = false;
  await f.poll();
  assert.equal(await f.h.saver.settled(), true);
});

test("a save the desk never answers is given up after its time limit, then retried until it lands", async (t) => {
  const f = await outageFixture(t);
  // Catch the attempt's time limit, so the test can run it out without waiting.
  const originalTimeout = f.win.setTimeout.bind(f.win);
  let expire: (() => void) | undefined;
  f.win.setTimeout = ((callback: () => void, ms: number, ...args: any[]) => {
    if (ms === 25_000) expire = callback;
    return originalTimeout(callback, ms, ...args);
  }) as any;
  t.after(() => (f.win.setTimeout = originalTimeout));
  f.desk.hang = true;
  await f.h.approveFile("a.ts", { advance: false });
  const outcome = f.h.saver.settled();
  await f.poll();
  assert.ok(expire, "the attempt has a time limit");
  f.desk.hang = false;
  expire!();
  assert.equal(await outcome, false, "a hung attempt counts as failed");
  await f.poll();
  assert.equal(await f.h.saver.settled(), true, "the desk's answer retries it");
  assert.deepEqual(plain(f.server().reviewedFiles), ["a.ts"]);
});

test("a Send that lands after its dialog was cancelled leaves a newer dialog and its note alone", async (t) => {
  const f = await outageFixture(t);
  f.S.send = f.h.send;
  f.S.sendOpen = true;
  f.S.sendNote = "First note";
  let release!: () => void;
  f.desk.holdSend = new Promise<void>((resolve) => (release = resolve));
  const first = f.h.sendConfirm();
  f.h.sendCancel();
  // The reviewer opens Send again and starts a new note while the first request is out.
  f.h.prepareSendReceipt();
  f.S.sendOpen = true;
  f.S.sendNote = "Second note";
  release();
  await first;
  assert.equal(f.S.sendOpen, true, "the newer dialog stays open");
  assert.equal(f.S.sendNote, "Second note");
  assert.equal(f.S.sendFailed, false);
  assert.match(f.S.toastMsg, /sent/i, "the reviewer learns the first review went");
  assert.equal(f.saves.at(-1).overallNote, "First note");
  await f.h.sendConfirm();
  assert.equal(f.S.sendOpen, false);
  assert.equal(f.saves.at(-1).overallNote, "Second note");
});

// Two tabs open on one desk, with a.ts and b.ts in the review, each with one block.
async function twoTabs(t: Parameters<typeof fixture>[0]) {
  const a = await fixture(t);
  const b = await fixture(t, a.deskState);
  const files = ["a.ts", "b.ts"].map((path) => ({ ...structuredClone(reviewFile), path }));
  const blockB = { ...plain(a.S.state.changes[0]), id: "b-change", path: "b.ts" };
  const changes = [...plain(a.S.state.changes), blockB];
  a.update({ files: structuredClone(files), changes: structuredClone(changes) });
  for (const f of [a, b]) {
    f.S.state.files = structuredClone(files);
    f.S.state.changes = structuredClone(changes);
    f.confirm();
  }
  return { a, b };
}
const decisionsOf = (s: { decisions?: Array<{ key: string; status: string }> }) =>
  plain((s.decisions ?? []).map((d) => [d.key, d.status]));

test("tab A approves one file, older tab B another: the desk keeps both, and B then shows both", async (t) => {
  const { a, b } = await twoTabs(t);
  await a.h.approveFile("a.ts", { advance: false });
  assert.equal(await a.h.saver.settled(), true);
  assert.deepEqual(a.server().reviewedFiles, ["a.ts"]);
  // B never saw A's save.
  await b.h.approveFile("b.ts", { advance: false });
  assert.equal(await b.h.saver.settled(), true);
  assert.deepEqual(a.server().reviewedFiles, ["a.ts", "b.ts"], "the desk holds both approvals");
  assert.deepEqual(decisionsOf(a.server()), [
    ["a.ts:key", "accepted"],
    ["b.ts:key", "accepted"],
  ]);
  assert.deepEqual(plain(b.S.state.reviewedFiles), ["a.ts", "b.ts"], "B shows A's approval too");
  assert.deepEqual(decisionsOf(b.S.state), [
    ["a.ts:key", "accepted"],
    ["b.ts:key", "accepted"],
  ]);
  assert.equal(b.S.state.changes[0].status, "accepted", "A's block reads accepted in B");
});

test("a change made while a save is out survives the merged review its answer brings", async (t) => {
  const { a, b } = await twoTabs(t);
  await a.h.approveFile("a.ts", { advance: false });
  await a.h.saver.settled();
  let release!: () => void;
  b.desk.holdSave = new Promise<void>((resolve) => (release = resolve));
  await b.h.approveFile("b.ts", { advance: false });
  assert.equal(b.h.saver.inFlight(), true, "B's save is out");
  // Meanwhile, the reviewer in B rejects the block A accepted.
  await b.h.acceptChange("change", "rejected");
  release();
  assert.equal(await b.h.saver.settled(), true);
  assert.deepEqual(decisionsOf(b.S.state), [
    ["a.ts:key", "rejected"],
    ["b.ts:key", "accepted"],
  ]);
  assert.deepEqual(plain(b.S.state.reviewedFiles), ["a.ts", "b.ts"]);
  assert.deepEqual(decisionsOf(a.server()), [
    ["a.ts:key", "rejected"],
    ["b.ts:key", "accepted"],
  ]);
  assert.deepEqual(a.server().reviewedFiles, ["a.ts", "b.ts"]);
});

test("what the tab took from the desk by poll is not sent back as the reviewer's changes", async (t) => {
  const f = await outageFixture(t);
  f.S.state.annotations = [structuredClone(reviewerAnnotation)];
  f.update({ annotations: [structuredClone(reviewerAnnotation)] });
  f.confirm();
  // The agent replies to a comment and in the annotation's thread.
  const reply = (id: string) => ({ ...reviewerComment, id, role: "agent" as const, body: "Done" });
  const annotations = structuredClone(f.server().annotations);
  annotations[0].comments.push(reply("ui-reply"));
  f.update({ comments: [...f.server().comments, reply("code-reply")], annotations });
  await f.poll();
  assert.equal(f.S.state.comments.length, 1, "the reply reached the tab");
  assert.equal(f.S.state.annotations[0].comments.length, 2);
  await f.h.approveFile("a.ts", { advance: false });
  assert.equal(await f.h.saver.settled(), true);
  const { changes } = f.saves.at(-1);
  assert.deepEqual(Object.keys(changes).sort(), [
    "decisionFiles",
    "decisions",
    "fileSignOffs",
    "signedOffBlocks",
  ]);
  assert.deepEqual(changes.fileSignOffs, { changed: [{ path: "a.ts", hash: "H" }], removed: [] });
  assert.deepEqual(
    changes.decisions.changed.map((d: { key: string }) => d.key),
    ["a.ts:key"],
  );
});

test("a save with nothing changed sends nothing and counts as landed; Send always posts", async (t) => {
  const f = await fixture(t);
  f.h.persist();
  assert.equal(await f.h.saver.settled(), true);
  assert.equal(f.saves.length, 0);
  assert.equal(f.server().saveNumber, undefined, "the save number didn't move");
  assert.equal(await f.h.send(""), true);
  assert.equal(f.saves.length, 1);
  assert.deepEqual(f.saves[0].changes, {});
  assert.equal(f.server().saveNumber, 1);
});

test("a record a merged answer brought in is the desk's, not the reviewer's, to a Send out meanwhile", async (t) => {
  const { a, b } = await twoTabs(t);
  a.update({ comments: [structuredClone(reviewerComment)] });
  for (const f of [a, b]) {
    f.S.state.comments = [structuredClone(reviewerComment)];
    f.confirm();
  }
  const edit = async (f: typeof a, body: string) => {
    f.S.state.comments[0].body = body;
    f.h.persist();
    assert.equal(await f.h.saver.settled(), true);
  };
  // Tab B edits the comment; tab A, behind, has an autosave and a Send out together.
  await edit(b, "Text A");
  let releaseSave!: () => void;
  let releaseSend!: () => void;
  a.desk.holdSave = new Promise<void>((resolve) => (releaseSave = resolve));
  a.desk.holdSend = new Promise<void>((resolve) => (releaseSend = resolve));
  await a.h.approveFile("a.ts", { advance: false });
  const sent = a.h.send("");
  // The autosave lands first, and its merged answer brings B's text into A.
  releaseSave();
  assert.equal(await a.h.saver.settled(), true);
  assert.equal(a.S.state.comments[0].body, "Text A");
  // B edits again before A's Send lands, with B's newer text in its merged answer.
  await edit(b, "Text B");
  releaseSend();
  assert.equal(await sent, true);
  assert.equal(a.S.state.comments[0].body, "Text B", "A shows B's latest text");
  // A's next save, about something else, leaves B's text alone.
  await a.h.acceptChange("b-change", "rejected");
  assert.equal(await a.h.saver.settled(), true);
  assert.equal(a.server().comments[0].body, "Text B");
  assert.equal(a.S.state.comments[0].body, "Text B");
});

// Another tab's save reaching an idle tab by itself, on the poll (Behaviors 12, 17).
const reads = (f: { requests: string[] }) => f.requests.filter((r) => r === "/api/review").length;
const addComment = async (f: Awaited<ReturnType<typeof fixture>>, id: string) => {
  f.S.state.comments.push({ ...structuredClone(reviewerComment), id, body: `From ${id}` });
  f.h.persist();
  assert.equal(await f.h.saver.settled(), true);
};

test("tab A's save shows in idle tab B after B's next poll, with no action in B", async (t) => {
  const { a, b } = await twoTabs(t);
  await a.h.approveFile("a.ts", { advance: false });
  assert.equal(await a.h.saver.settled(), true);
  await addComment(a, "from-a");
  await b.poll();
  assert.deepEqual(plain(b.S.state.reviewedFiles), ["a.ts"], "B shows A's approval");
  assert.deepEqual(decisionsOf(b.S.state), [["a.ts:key", "accepted"]]);
  assert.equal(b.S.state.changes[0].status, "accepted", "A's block reads accepted in B");
  assert.deepEqual(
    b.S.state.comments.map((c: { id: string }) => c.id),
    ["from-a"],
  );
  assert.equal(b.saves.length, 0, "B saved nothing");
  assert.equal(reads(b), 1);
  assert.ok(!b.requests.includes("/api/state"), "B never fetched the full state for it");
  // What B took is the desk's: B's next save, about something else, carries none of it.
  await b.h.acceptChange("b-change", "rejected");
  assert.equal(await b.h.saver.settled(), true);
  assert.equal(b.saves[0].base, 2, "B's copy is at A's save number");
  assert.deepEqual(Object.keys(b.saves[0].changes).sort(), ["decisionFiles", "decisions"]);
  assert.deepEqual(a.server().reviewedFiles, ["a.ts"]);
  assert.equal(a.server().comments.length, 1);
});

test("a poll that carries the tab's own save number reads nothing", async (t) => {
  const { a, b } = await twoTabs(t);
  await a.h.approveFile("a.ts", { advance: false });
  assert.equal(await a.h.saver.settled(), true);
  await a.poll();
  await a.poll();
  assert.equal(reads(a), 0, "A's own save's answer already moved its copy");
  await b.poll();
  await b.poll();
  assert.equal(reads(b), 1, "B reads A's save once, then holds its number");
});

test("a tab holding unsaved changes doesn't take another tab's save on a poll; its own save brings it", async (t) => {
  const { a, b } = await twoTabs(t);
  await a.h.approveFile("a.ts", { advance: false });
  assert.equal(await a.h.saver.settled(), true);
  let release!: () => void;
  b.desk.holdSave = new Promise<void>((resolve) => (release = resolve));
  await b.h.approveFile("b.ts", { advance: false });
  assert.equal(b.h.saver.isBusy(), true, "B's save hasn't landed");
  await b.poll();
  assert.equal(reads(b), 0, "B read nothing while it held unsaved changes");
  assert.deepEqual(plain(b.S.state.reviewedFiles), ["b.ts"]);
  release();
  assert.equal(await b.h.saver.settled(), true);
  assert.deepEqual(plain(b.S.state.reviewedFiles), ["a.ts", "b.ts"], "the merged review");
  await b.poll();
  assert.equal(reads(b), 0, "the answer brought B to the desk's number");
});

test("another tab's save waits while a composer is open, and comes in once it closes", async (t) => {
  const { a, b } = await twoTabs(t);
  b.S.composerOpen = true;
  b.S.composerBody = "Half a thought";
  await a.h.approveFile("a.ts", { advance: false });
  await addComment(a, "from-a");
  await b.poll();
  await b.poll();
  assert.equal(reads(b), 0);
  assert.deepEqual(plain(b.S.state.comments), [], "B's threads didn't change under its composer");
  assert.deepEqual(plain(b.S.state.reviewedFiles), []);
  assert.equal(b.S.composerOpen, true, "the composer stays open");
  assert.equal(b.S.composerBody, "Half a thought");
  b.S.composerOpen = false;
  await b.poll();
  assert.deepEqual(
    b.S.state.comments.map((c: { id: string }) => c.id),
    ["from-a"],
  );
  assert.deepEqual(plain(b.S.state.reviewedFiles), ["a.ts"]);
});

test("a composer opened while the read is out cancels the take; the next poll tries again", async (t) => {
  const { a, b } = await twoTabs(t);
  await a.h.approveFile("a.ts", { advance: false });
  assert.equal(await a.h.saver.settled(), true);
  let release!: () => void;
  b.desk.holdReview = new Promise<void>((resolve) => (release = resolve));
  const poll = b.poll();
  await until(() => reads(b) === 1);
  // A second poll while the read is out doesn't read the same number again.
  await b.poll();
  assert.equal(reads(b), 1);
  b.S.composerOpen = true;
  release();
  await poll;
  assert.deepEqual(plain(b.S.state.reviewedFiles), [], "B took nothing under its composer");
  b.S.composerOpen = false;
  await b.poll();
  assert.equal(reads(b), 2);
  assert.deepEqual(plain(b.S.state.reviewedFiles), ["a.ts"]);
});

test("a reviewer change made while the read is out cancels the take; the save brings the merge", async (t) => {
  const { a, b } = await twoTabs(t);
  await a.h.approveFile("a.ts", { advance: false });
  assert.equal(await a.h.saver.settled(), true);
  let release!: () => void;
  b.desk.holdReview = new Promise<void>((resolve) => (release = resolve));
  const poll = b.poll();
  await until(() => reads(b) === 1);
  let releaseSave!: () => void;
  b.desk.holdSave = new Promise<void>((resolve) => (releaseSave = resolve));
  await b.h.acceptChange("b-change", "rejected");
  release();
  await poll;
  assert.deepEqual(decisionsOf(b.S.state), [["b.ts:key", "rejected"]], "the read was dropped");
  releaseSave();
  assert.equal(await b.h.saver.settled(), true);
  assert.deepEqual(decisionsOf(b.S.state), [
    ["a.ts:key", "accepted"],
    ["b.ts:key", "rejected"],
  ]);
});

test("another tab's save doesn't move the open file, part, cursor or scroll", async (t) => {
  const { a, b } = await twoTabs(t);
  b.S.fileIndex = 1;
  b.S.stepPart = 2;
  b.S.selected = { side: "additions", lineNumber: 7 };
  const diff = b.win.document.getElementById("diff")!;
  diff.scrollTop = 140;
  await a.h.approveFile("a.ts", { advance: false });
  assert.equal(await a.h.saver.settled(), true);
  await b.poll();
  assert.deepEqual(plain(b.S.state.reviewedFiles), ["a.ts"], "B took A's save");
  assert.equal(b.S.fileIndex, 1);
  assert.equal(b.S.stepPart, 2);
  assert.deepEqual(plain(b.S.selected), { side: "additions", lineNumber: 7 });
  assert.equal(diff.scrollTop, 140);
  assert.equal(b.S.toastMsg, "", "quiet: no toast");
});

test("taking another tab's save keeps the tab's own annotation placements", async (t) => {
  const { a, b } = await twoTabs(t);
  a.update({ annotations: [structuredClone(reviewerAnnotation)] });
  for (const f of [a, b]) {
    f.S.state.annotations = [structuredClone(reviewerAnnotation)];
    f.confirm();
  }
  // B's page found the annotation; B's report hasn't gone out yet.
  b.S.state.annotations[0].placement = "placed";
  await a.h.approveFile("a.ts", { advance: false });
  assert.equal(await a.h.saver.settled(), true);
  await b.poll();
  assert.deepEqual(plain(b.S.state.reviewedFiles), ["a.ts"]);
  assert.equal(b.S.state.annotations[0].placement, "placed", "B's own placement stays");
  b.h.persist();
  assert.equal(await b.h.saver.settled(), true);
  assert.equal(a.server().annotations[0].placement, "placed", "and goes out as B's report");
});

test("a reviewer comment posted to the desk directly reaches an idle tab through the read", async (t) => {
  const f = await fixture(t);
  addPostedComment(f.server(), { ...structuredClone(reviewerComment), id: "posted", role: "user" });
  await f.poll();
  assert.deepEqual(
    f.S.state.comments.map((c: { id: string }) => c.id),
    ["posted"],
  );
  assert.equal(reads(f), 1);
});

test("a read that lands after a newer poll brought the agent's replies keeps them, as the desk's", async (t) => {
  const { a, b } = await twoTabs(t);
  a.update({ annotations: [structuredClone(reviewerAnnotation)] });
  for (const f of [a, b]) {
    f.S.state.annotations = [structuredClone(reviewerAnnotation)];
    f.confirm();
  }
  await a.h.approveFile("a.ts", { advance: false });
  assert.equal(await a.h.saver.settled(), true);
  // B's read goes out, and the desk answers it before the agent replies in both lanes.
  let release!: () => void;
  b.desk.holdReview = new Promise<void>((resolve) => (release = resolve));
  const poll = b.poll();
  await until(() => reads(b) === 1);
  const reply = (id: string) => ({ ...reviewerComment, id, role: "agent" as const, body: "Done" });
  const annotations = structuredClone(a.server().annotations);
  annotations[0].comments.push(reply("ui-reply"));
  a.update({ comments: [...a.server().comments, reply("code-reply")], annotations });
  // A newer poll brings the replies in while the read is still out.
  await b.poll();
  assert.equal(b.S.state.comments.length, 1);
  release();
  await poll;
  assert.deepEqual(plain(b.S.state.reviewedFiles), ["a.ts"], "B took A's save");
  assert.deepEqual(
    b.S.state.comments.map((c: { id: string }) => c.id),
    ["code-reply"],
    "the code lane's reply stays",
  );
  assert.deepEqual(
    b.S.state.annotations[0].comments.map((m: { id: string }) => m.id),
    ["annotation-message", "ui-reply"],
    "the UI lane's reply stays",
  );
  await b.h.acceptChange("b-change", "rejected");
  assert.equal(await b.h.saver.settled(), true);
  assert.deepEqual(Object.keys(b.saves.at(-1).changes).sort(), ["decisionFiles", "decisions"]);
});

test("another tab's reset clears the agent's comments in an idle tab", async (t) => {
  const { a, b } = await twoTabs(t);
  const reply = (id: string) => ({ ...reviewerComment, id, role: "agent" as const, body: "Done" });
  const annotation = structuredClone(reviewerAnnotation);
  annotation.comments.push(reply("ui-reply"));
  a.update({ comments: [reply("code-reply")], annotations: [structuredClone(annotation)] });
  for (const f of [a, b]) {
    f.S.state.comments = [reply("code-reply")];
    f.S.state.annotations = [structuredClone(annotation)];
    f.confirm();
  }
  // Tab A resets the review (/api/reset): every comment and annotation goes, and the number rises.
  a.update({
    comments: [],
    annotations: [],
    lastAnnotationNumber: 0,
    saveNumber: (a.server().saveNumber ?? 0) + 1,
  });
  await b.poll();
  await b.poll();
  assert.equal(reads(b), 1);
  assert.deepEqual(plain(b.S.state.comments), [], "the agent's comment went with the reset");
  assert.deepEqual(plain(b.S.state.annotations), []);
});

test("an agent message the desk dropped from a still-present annotation isn't put back by the read", async (t) => {
  const { a, b } = await twoTabs(t);
  const reply = (id: string) => ({ ...reviewerComment, id, role: "agent" as const, body: "Done" });
  const annotation = structuredClone(reviewerAnnotation);
  annotation.comments.push(reply("ui-reply"));
  a.update({ annotations: [structuredClone(annotation)] });
  for (const f of [a, b]) {
    f.S.state.annotations = [structuredClone(annotation)];
    f.confirm();
  }
  // The desk's thread no longer holds the agent's message, and another tab's save moved the number.
  a.update({
    annotations: [structuredClone(reviewerAnnotation)],
    saveNumber: (a.server().saveNumber ?? 0) + 1,
  });
  await b.poll();
  assert.equal(reads(b), 1);
  assert.deepEqual(
    b.S.state.annotations[0].comments.map((m: { id: string }) => m.id),
    ["annotation-message"],
  );
});

test("a poll the desk answered before another tab's reset doesn't put back the agent reply it removed", async (t) => {
  const f = await fixture(t);
  f.update({ saveNumber: 1 });
  // The desk serves the read of its review only once the test lets it, and parks the answer to
  // one chosen poll on its way back.
  const deskFetch = f.win.fetch.bind(f.win);
  let readAsked!: () => void;
  const readOut = new Promise<void>((resolve) => (readAsked = resolve));
  let serveRead!: () => void;
  const readGate = new Promise<void>((resolve) => (serveRead = resolve));
  let deliverPoll!: () => void;
  const pollGate = new Promise<void>((resolve) => (deliverPoll = resolve));
  let holdPoll = false;
  f.win.fetch = (async (url: string, options: any) => {
    if (url === "/api/review") {
      readAsked();
      await readGate;
    }
    const response = await deskFetch(url, options);
    if (url !== "/api/poll" || !holdPoll) return response;
    holdPoll = false;
    const payload = await response.json();
    return { ok: true, json: async () => (await pollGate, payload) };
  }) as any;
  // The poll sees save 1 and reads the review; the read waits at the desk.
  const first = f.poll();
  await readOut;
  // The agent replies, and the next poll's answer carries the reply and save 1.
  f.update({ comments: [{ ...reviewerComment, id: "agent-reply", role: "agent" }] });
  holdPoll = true;
  const late = f.poll();
  await until(() => !holdPoll);
  // Another tab resets the review, and the read the first poll sent takes it.
  f.update({ comments: [], annotations: [], saveNumber: 2 });
  serveRead();
  await first;
  assert.deepEqual(plain(f.S.state.comments), []);
  // The poll answered before the reset lands now.
  deliverPoll();
  await late;
  assert.deepEqual(plain(f.S.state.comments), [], "the reset's removal holds");
  for (let i = 0; i < 3; i++) await f.poll();
  assert.deepEqual(plain(f.S.state.comments), []);
  assert.deepEqual(f.server().comments, []);
});

// A save the desk applied but answered with an error: the tab can't tell it from one the desk
// never took, and keeps the copy it went out with.
async function appliedButFailed(t: Parameters<typeof fixture>[0]) {
  const f = await fixture(t);
  f.desk.failingAfter = true;
  f.S.state.comments.push({ ...structuredClone(reviewerComment), id: "doubtful" });
  f.h.persist();
  assert.equal(await f.h.saver.settled(), false, "the tab counts the save as failed");
  assert.deepEqual(
    f.server().comments.map((c: { id: string }) => c.id),
    ["doubtful"],
    "the desk holds it",
  );
  f.desk.failingAfter = false;
  return f;
}

test("a comment the reviewer deletes after a save the desk applied but failed doesn't come back", async (t) => {
  const f = await appliedButFailed(t);
  await f.h.deleteComment("doubtful");
  await f.poll();
  assert.equal(await f.h.saver.settled(), true);
  assert.deepEqual(f.server().comments, [], "the desk was told the comment went");
  for (let i = 0; i < 2; i++) await f.poll();
  assert.deepEqual(plain(f.S.state.comments), [], "and the tab doesn't get it back");
});

test("a comment the reviewer keeps after a save the desk applied but failed is on the desk once", async (t) => {
  const f = await appliedButFailed(t);
  f.S.state.comments[0].body = "Edited";
  f.h.persist();
  await f.poll();
  assert.equal(await f.h.saver.settled(), true);
  assert.deepEqual(
    f.server().comments.map((c: { id: string; body: string }) => [c.id, c.body]),
    [["doubtful", "Edited"]],
  );
  await f.poll();
  assert.deepEqual(
    plain(f.S.state.comments.map((c: { id: string; body: string }) => [c.id, c.body])),
    [["doubtful", "Edited"]],
  );
});

test("a sign-off withdrawn after a Send the desk applied but failed stays withdrawn", async (t) => {
  const f = await outageFixture(t);
  f.S.state.reviewedFiles = ["a.ts"];
  f.S.state.reviewedFileHashes = { "a.ts": "H" };
  f.desk.failingAfter = true;
  assert.equal(await f.h.send(""), false, "the tab counts the Send as failed");
  assert.deepEqual(f.server().reviewedFiles, ["a.ts"], "the desk holds the sign-off");
  f.desk.failingAfter = false;
  f.S.state.reviewedFiles = [];
  f.S.state.reviewedFileHashes = {};
  f.h.persist();
  assert.equal(await f.h.saver.settled(), true);
  assert.deepEqual(f.server().reviewedFiles, [], "the desk was told the sign-off went");
  for (let i = 0; i < 2; i++) await f.poll();
  assert.deepEqual(plain(f.S.state.reviewedFiles), []);
});

test("a Reset pressed while a save is out posts once it has landed, and the desk's review is empty", async (t) => {
  const f = await fixture(t);
  let release!: () => void;
  f.desk.holdSave = new Promise<void>((resolve) => (release = resolve));
  f.S.state.comments.push({ ...structuredClone(reviewerComment), id: "first" });
  f.h.persist();
  f.S.state.comments.push({ ...structuredClone(reviewerComment), id: "second" });
  f.h.persist();
  assert.equal(f.h.saver.inFlight(), true, "the first save is out, the second waits on it");
  const reset = f.h.resetWholeReview();
  release();
  await reset;
  assert.deepEqual(f.server().comments, [], "no save of the tab's landed on top of the reset");
  assert.deepEqual(plain(f.S.state.comments), []);
  assert.equal(await f.h.saver.settled(), true);
  await f.poll();
  assert.deepEqual(f.server().comments, []);
  assert.deepEqual(plain(f.S.state.comments), []);
});

test("no save goes out while a Reset is out; one due meanwhile goes from the reset review", async (t) => {
  const f = await fixture(t);
  let release!: () => void;
  f.desk.holdReset = new Promise<void>((resolve) => (release = resolve));
  const reset = f.h.resetWholeReview();
  await until(() => f.requests.includes("/api/reset"));
  f.S.state.comments.push({ ...structuredClone(reviewerComment), id: "meanwhile" });
  f.h.persist();
  assert.equal(f.saves.length, 0, "the save waits for the reset's answer");
  release();
  await reset;
  assert.equal(await f.h.saver.settled(), true);
  assert.deepEqual(f.server().comments, []);
  assert.equal(f.saves.length, 0, "the reset review left nothing to send");
});

test("a Reset whose tab's save can't land doesn't post, and says so", async (t) => {
  const f = await fixture(t);
  f.desk.down = true;
  f.S.state.comments.push({ ...structuredClone(reviewerComment), id: "held" });
  f.h.persist();
  assert.equal(await f.h.saver.settled(), false);
  await f.h.resetWholeReview();
  assert.ok(!f.requests.includes("/api/reset"), "the reset never went out");
  assert.match(f.S.toastMsg, /reset/i);
  assert.deepEqual(
    f.S.state.comments.map((c: { id: string }) => c.id),
    ["held"],
    "the tab keeps the reviewer's work",
  );
});

// Tab A holds a doubtful copy from a Send the desk applied but failed; the comment both tabs hold
// is at v0. Each tab's edit lands as a save.
async function doubtfulBesideAnotherTab(t: Parameters<typeof fixture>[0]) {
  const { a, b } = await twoTabs(t);
  a.update({ comments: [{ ...structuredClone(reviewerComment), body: "v0" }] });
  for (const f of [a, b]) {
    f.S.state.comments = [{ ...structuredClone(reviewerComment), body: "v0" }];
    f.confirm();
  }
  const edit = async (f: typeof a, body: string) => {
    f.S.state.comments[0].body = body;
    f.h.persist();
    assert.equal(await f.h.saver.settled(), true);
  };
  return { a, b, edit };
}

test("a doubtful copy is settled by the desk's review a light read takes, and overwrites nothing", async (t) => {
  const { a, b, edit } = await doubtfulBesideAnotherTab(t);
  a.desk.failingAfter = true;
  assert.equal(await a.h.send(""), false);
  a.desk.failingAfter = false;
  await edit(b, "v1");
  await a.poll();
  assert.equal(a.S.state.comments[0].body, "v1", "A took B's edit through the read");
  await edit(b, "v2");
  // A's next save is about something else.
  await a.h.acceptChange("b-change", "rejected");
  assert.equal(await a.h.saver.settled(), true);
  assert.equal(a.server().comments[0].body, "v2", "B's newer edit stands");
  assert.equal(a.S.state.comments[0].body, "v2");
});

test("a doubtful copy takes a merged answer's records as the desk's, not the reviewer's", async (t) => {
  const { a, b, edit } = await doubtfulBesideAnotherTab(t);
  await edit(b, "v1");
  // A, behind, has a save out; a Send goes meanwhile, which the desk applies but fails.
  let release!: () => void;
  a.desk.holdSave = new Promise<void>((resolve) => (release = resolve));
  await a.h.approveFile("a.ts", { advance: false });
  a.desk.failingAfter = true;
  assert.equal(await a.h.send(""), false);
  a.desk.failingAfter = false;
  // The save lands, and its merged answer brings B's v1 into A.
  release();
  assert.equal(await a.h.saver.settled(), true);
  assert.equal(a.S.state.comments[0].body, "v1");
  await edit(b, "v2");
  await a.h.acceptChange("b-change", "rejected");
  assert.equal(await a.h.saver.settled(), true);
  assert.equal(a.server().comments[0].body, "v2", "B's newer edit stands");
  assert.equal(a.S.state.comments[0].body, "v2");
});

test("a Reset pressed while one is out does nothing, and the first keeps saves held until its answer", async (t) => {
  const f = await fixture(t);
  let release!: () => void;
  f.desk.holdReset = new Promise<void>((resolve) => (release = resolve));
  const first = f.h.resetWholeReview();
  await until(() => f.requests.includes("/api/reset"));
  await f.h.resetWholeReview();
  assert.equal(f.requests.filter((r) => r === "/api/reset").length, 1, "one reset went out");
  f.S.state.comments.push({ ...structuredClone(reviewerComment), id: "meanwhile" });
  f.h.persist();
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(f.saves.length, 0, "saves still wait for the first reset's answer");
  release();
  await first;
  assert.equal(await f.h.saver.settled(), true);
  assert.deepEqual(f.server().comments, []);
  assert.deepEqual(plain(f.S.state.comments), []);
});

// Catch the time limit of the tab's next request to the desk, so a test can run it out at once.
function catchTimeLimit(
  f: Awaited<ReturnType<typeof fixture>>,
  t: { after: (fn: () => void) => void },
) {
  const originalTimeout = f.win.setTimeout.bind(f.win);
  const limit: { expire?: () => void } = {};
  f.win.setTimeout = ((callback: () => void, ms: number, ...args: any[]) => {
    if (ms === 25_000) limit.expire = callback;
    return originalTimeout(callback, ms, ...args);
  }) as any;
  t.after(() => (f.win.setTimeout = originalTimeout));
  return limit;
}

test("a Reset the desk never answers is given up: the tab keeps its review, and saves go again", async (t) => {
  const f = await fixture(t);
  f.S.state.comments = [{ ...structuredClone(reviewerComment), id: "kept" }];
  f.update({ comments: [{ ...structuredClone(reviewerComment), id: "kept" }] });
  f.confirm();
  const limit = catchTimeLimit(f, t);
  f.desk.hangReset = "before";
  const reset = f.h.resetWholeReview();
  await until(() => f.requests.includes("/api/reset"));
  f.S.state.comments.push({ ...structuredClone(reviewerComment), id: "meanwhile" });
  f.h.persist();
  assert.ok(limit.expire, "the reset has a time limit");
  limit.expire!();
  await reset;
  assert.match(f.S.toastMsg, /not reset/);
  assert.equal(await f.h.saver.settled(), true, "the held save went out and landed");
  assert.deepEqual(
    f.server().comments.map((c: { id: string }) => c.id),
    ["kept", "meanwhile"],
  );
  assert.deepEqual(
    f.S.state.comments.map((c: { id: string }) => c.id),
    ["kept", "meanwhile"],
  );
});

test("a Reset the desk applied but never answered: the tab ends with the reset review and what came since", async (t) => {
  const f = await fixture(t);
  f.S.state.comments = [{ ...structuredClone(reviewerComment), id: "old" }];
  f.update({ comments: [{ ...structuredClone(reviewerComment), id: "old" }] });
  f.confirm();
  const limit = catchTimeLimit(f, t);
  f.desk.hangReset = "after";
  const reset = f.h.resetWholeReview();
  await until(() => f.requests.includes("/api/reset"));
  f.S.state.comments.push({ ...structuredClone(reviewerComment), id: "meanwhile" });
  f.h.persist();
  limit.expire!();
  await reset;
  assert.match(f.S.toastMsg, /not reset/);
  assert.equal(await f.h.saver.settled(), true);
  assert.deepEqual(
    f.server().comments.map((c: { id: string }) => c.id),
    ["meanwhile"],
    "the desk's reset review, with the reviewer's comment since",
  );
  assert.deepEqual(
    plain(f.S.state.comments.map((c: { id: string }) => c.id)),
    ["meanwhile"],
    "the save's merged answer brought the reset review to the tab",
  );
});

test("a Reset the desk answers with an error leaves the review as it is, and says so", async (t) => {
  const f = await fixture(t);
  f.S.state.comments = [{ ...structuredClone(reviewerComment), id: "kept" }];
  f.update({ comments: [{ ...structuredClone(reviewerComment), id: "kept" }] });
  f.confirm();
  const deskFetch = f.win.fetch.bind(f.win);
  f.win.fetch = (async (url: string, options: any) =>
    url === "/api/reset"
      ? { ok: false, status: 500, json: async () => ({ code: "INTERNAL" }) }
      : deskFetch(url, options)) as any;
  await f.h.resetWholeReview();
  assert.match(f.S.toastMsg, /not reset/);
  assert.deepEqual(
    f.S.state.comments.map((c: { id: string }) => c.id),
    ["kept"],
  );
});

test("a guide swap keeps the topic threads the tab hasn't saved, and drops what the guide dropped", async (t) => {
  const f = await fixture(t);
  const message = (id: string, body: string) => ({
    id,
    role: "user",
    intent: "action",
    body,
    createdAt: "2026-11-13T10:00:00Z",
    updatedAt: "2026-11-13T10:00:00Z",
  });
  const thread = (id: string, topic: string, part: string) => ({
    id,
    target: { topic, part },
    title: `Title ${topic}`,
    intent: "change",
    status: "open",
    comments: [message(`${id}-m`, `Change ${id}`)],
  });
  // Saved: a request on a body block of t1, and a question on t2, which the next guide drops.
  f.S.state.topicThreads = [
    thread("kept", "t1", "body:1"),
    { ...thread("gone", "t2", "title"), intent: "question" },
  ];
  f.update({ topicThreads: JSON.parse(JSON.stringify(f.S.state.topicThreads)) });
  f.confirm();
  // The tab makes a thread and replies in the kept one; their save hasn't reached the desk.
  let land!: () => void;
  f.desk.holdSave = new Promise<void>((resolve) => (land = resolve));
  f.S.state.topicThreads.push(thread("fresh", "t1", "recorded"));
  f.S.state.topicThreads[0].comments.push(message("reply", "And the docs."));
  f.h.persist();
  // Meanwhile the agent attaches a new guide: t1's block moved down two lines, t2 is gone.
  f.update({
    ...updateFor("guide", "swapped"),
    topicThreads: [{ ...thread("kept", "t1", "body:3"), quote: "Para." }],
  });
  const owner = f.poll();
  await until(() => f.pending.length === 1);
  f.pending[0]!.release();
  // The poll goes on to wait for the held save before it reads anything more.
  await until(() => f.S.state.guide?.title === "swapped");
  // Out of the tab's realm, as plain data.
  const threads = JSON.parse(JSON.stringify(f.S.state.topicThreads));
  land();
  await owner;
  assert.deepEqual(
    threads.map((x: any) => [x.id, x.target.part]),
    [
      ["kept", "body:3"],
      ["fresh", "recorded"],
    ],
  );
  assert.deepEqual(
    threads[0].comments.map((m: any) => m.body),
    ["Change kept", "And the docs."],
    "the unsaved reply stays, on the thread where the guide put it",
  );
  await f.h.saver.settled();
  // The next save carries what was unsaved: the desk ends with both, and nothing it dropped.
  f.h.persist();
  await f.h.saver.settled();
  assert.deepEqual(
    f.server().topicThreads.map((x: any) => [x.id, x.target.part, x.comments.length]),
    [
      ["kept", "body:3", 2],
      ["fresh", "recorded", 1],
    ],
  );
});

test("a new guide that cost a topic its sign-off drops it in the tab too, and keeps one not saved yet", async (t) => {
  const f = await fixture(t);
  // Saved: t1 and t2 settled.
  const topics = Object.fromEntries(
    [1, 2, 3].map((n) => [
      `t${n}`,
      { blocks: [], blockLines: [], lines: 1, coverHash: `h${n}`, textHash: `w${n}` },
    ]),
  );
  f.S.state.topics = topics;
  f.S.state.settledTopics = {
    t1: { hash: "h1", textHash: "w1", round: 1 },
    t2: { hash: "h2", textHash: "w2", round: 1 },
  };
  f.update({ topics, settledTopics: plain(f.S.state.settledTopics) });
  f.confirm();
  // The tab settles t3, and its save has not gone out. Meanwhile the agent attaches a new guide
  // with revised wording for t2: the desk drops t2's sign-off.
  f.S.state.settledTopics = {
    ...f.S.state.settledTopics,
    t3: { hash: "h3", textHash: "w3", round: 1 },
  };
  f.update({
    ...updateFor("guide", "swapped"),
    topics: { ...topics, t2: { ...topics.t2!, textHash: "new" } },
    settledTopics: { t1: { hash: "h1", textHash: "w1", round: 1 } },
  });
  const owner = f.poll();
  await until(() => f.pending.length === 1);
  f.pending[0]!.release();
  await owner;
  assert.equal(f.S.state.guide?.title, "swapped");
  // A later guide that restored t2's wording would otherwise show it settled here alone.
  assert.deepEqual(Object.keys(plain(f.S.state.settledTopics)), ["t1", "t3"]);
  // The drop was the desk's: the next save sends the tab's own sign-off and nothing about t2.
  f.h.persist();
  await f.h.saver.settled();
  assert.deepEqual(plain(f.saves.at(-1).changes.settledTopics), {
    changed: [{ id: "t3", hash: "h3", textHash: "w3", round: 1 }],
    removed: [],
  });
  assert.deepEqual(Object.keys(f.server().settledTopics).sort(), ["t1", "t3"]);
});

test("a delayed merged save answer cannot restore a sign-off after wording changes and returns", async (t) => {
  const f = await fixture(t);
  const original = { blocks: [], blockLines: [], lines: 1, coverHash: "h", textHash: "original" };
  f.S.state.topics = { a: original };
  f.update({ topics: { a: original }, saveNumber: 1 }); // force a merged answer
  let release!: () => void;
  f.desk.holdSaveAnswer = new Promise<void>((resolve) => (release = resolve));
  f.S.state.settledTopics = { a: { hash: "h", textHash: "original", round: 1 } };
  f.h.persist();
  await until(() => f.server().saveNumber === 2);
  try {
    for (const [index, textHash] of ["new text", "original"].entries()) {
      f.update({
        ...updateFor("guide", `guide ${index}`),
        topics: { a: { ...original, textHash } },
        settledTopics: {},
      });
      const polling = f.poll();
      await until(() => f.pending.length === index + 1);
      f.pending[index]!.release();
      await polling;
      assert.deepEqual(plain(f.S.state.settledTopics), {});
    }
  } finally {
    release();
  }
  await f.h.saver.settled();
  assert.deepEqual(plain(f.S.state.settledTopics), {});
  f.S.state.comments.push({ id: "unrelated", path: "a.ts", role: "user", body: "Note" });
  f.h.persist();
  await f.h.saver.settled();
  assert.equal(f.saves.at(-1).changes.settledTopics, undefined);
  assert.deepEqual(f.server().settledTopics, {});
});

test("a second tab takes the cleared warning when a topic is settled and reset", async (t) => {
  const f = await fixture(t);
  const stamp = {
    blocks: [],
    blockLines: [],
    lines: 1,
    coverHash: "h",
    textHash: "revised",
    changed: "text",
  };
  f.S.state.topics = { a: stamp };
  f.update({ topics: { a: { ...stamp } }, settledTopics: {} });
  f.confirm();
  const settled = { hash: "h", textHash: "revised", round: 1 };
  for (const [index, settledTopics] of [{ a: settled }, {}].entries()) {
    f.update({
      topics: { a: { ...stamp, changed: undefined } },
      saveNumber: index + 1,
      settledTopics,
    });
    await f.poll();
  }
  assert.deepEqual(plain(f.S.state.settledTopics), {});
  assert.equal(f.S.state.topics.a.changed, undefined);
});

test("a guide snapshot overtaken by a merged save cannot undo a topic reset", async (t) => {
  const f = await fixture(t);
  const original = { blocks: [], blockLines: [], lines: 1, coverHash: "h", textHash: "original" };
  f.S.state.topics = { a: original };
  let release!: () => void;
  f.desk.holdSave = new Promise<void>((resolve) => (release = resolve));
  f.S.state.comments.push({ id: "local", path: "a.ts", role: "user", body: "Note" });
  f.h.persist();

  const revised = updateFor("guide", "revised");
  f.update({
    ...revised,
    saveNumber: 1,
    topics: { a: { ...original, textHash: "revised" } },
    settledTopics: { a: { hash: "h", textHash: "revised", round: 1 } },
  });
  const oldPoll = f.poll();
  await until(() => f.pending.length === 1);
  f.update({ saveNumber: 2, settledTopics: {} });
  release();
  await f.h.saver.settled();
  assert.equal(f.server().saveNumber, 3);
  f.pending[0]!.release();
  await oldPoll;
  assert.notEqual(f.S.state.guide?.title, "revised");
  assert.deepEqual(plain(f.S.state.settledTopics), {});

  const nextPoll = f.poll();
  await until(() => f.pending.length === 2);
  f.pending[1]!.release();
  await nextPoll;
  assert.equal(f.S.state.guide?.title, "revised");
  assert.deepEqual(plain(f.S.state.settledTopics), {});
  assert.equal(f.S.state.comments.at(-1)?.id, "local");
});

test("an overview-only reload preserves a re-settlement queued behind a reset", async (t) => {
  const f = await fixture(t);
  const stamp = { blocks: [], blockLines: [], lines: 1, coverHash: "h", textHash: "original" };
  const original = { hash: "h", textHash: "original", round: 1, settlementId: "first" };
  f.S.state.topics = { a: stamp };
  f.S.state.settledTopics = { a: original };
  const guide = updateFor("guide", "original").guide;
  f.S.state.guide = guide;
  f.update({ guide, topics: { a: stamp }, settledTopics: { a: original } });
  f.confirm();
  let release!: () => void;
  f.desk.holdSaveAnswer = new Promise<void>((resolve) => (release = resolve));
  f.S.state.settledTopics = {};
  f.h.persist();
  await until(() => f.server().saveNumber === 1);
  const queued = { ...original, settlementId: "second" };
  try {
    assert.deepEqual(f.server().settledTopics, {});
    f.S.state.settledTopics = { a: queued };
    f.h.persist();
    f.update({ guide: { ...guide, overview: "overview changed" } });
    const polling = f.poll();
    await until(() => f.pending.length === 1);
    f.pending[0]!.release();
    await polling;
    assert.deepEqual(plain(f.S.state.settledTopics), { a: queued });
  } finally {
    release();
  }
  await f.h.saver.settled();
  assert.deepEqual(f.server().settledTopics, { a: queued });
});

test("a wording round trip between polls invalidates a delayed settlement acknowledgement", async (t) => {
  const f = await fixture(t);
  const original = { blocks: [], blockLines: [], lines: 1, coverHash: "h", textHash: "original" };
  f.S.state.topics = { a: original };
  f.update({ topics: { a: original } });
  let release!: () => void;
  f.desk.holdSaveAnswer = new Promise<void>((resolve) => (release = resolve));
  f.S.state.settledTopics = { a: { hash: "h", textHash: "original", round: 1 } };
  f.h.persist();
  await until(() => f.server().saveNumber === 1);
  try {
    for (const textHash of ["revised", "original"]) {
      const saved = f.server();
      const next = { ...saved, topics: { a: { ...original, textHash } } };
      carryTopicSignOffs(next, saved);
      f.update(next);
    }
    assert.deepEqual(f.server().settledTopics, {});
    let finished = false;
    const polling = f.poll().then(() => (finished = true));
    await until(() => finished || f.pending.length === 1);
    f.pending[0]?.release();
    await polling;
    assert.equal(f.pending.length, 1, "the poll sees the revision even though the wording matches");
  } finally {
    release();
  }
  await f.h.saver.settled();
  assert.deepEqual(plain(f.S.state.settledTopics), {});
  const nextPoll = f.poll();
  await nextPoll;
  assert.equal(f.pending.length, 1, "an unchanged revision does not require another full state");
  f.S.state.comments.push({ id: "unrelated", path: "a.ts", role: "user", body: "Note" });
  f.h.persist();
  await f.h.saver.settled();
  assert.equal(f.saves.at(-1).changes.settledTopics, undefined);
  assert.deepEqual(f.server().settledTopics, {});
});
