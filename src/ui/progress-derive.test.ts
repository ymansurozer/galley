import { test } from "node:test";
import assert from "node:assert/strict";
import { approvePreview, decisionsProgress } from "./progress-derive.js";
import type { TopicsReview } from "./topics-derive";
import type { GuideStage } from "../types";

const pending = { outOfFlow: false, state: "pending" } as const;

test("approvePreview: lines mode, the open file's changed lines ahead of the fill", () => {
  // 40 of 200 lines reviewed (20%); the open file weighs 60 lines.
  assert.deepEqual(approvePreview({ done: 40, total: 200, pct: 20 }, { weight: 60, ...pending }), {
    tail: 30,
    after: 50,
  });
});

test("approvePreview: files mode, one file's share", () => {
  // 2 of 6 files (33%); a file weighs 1, so approving it lands on 3 of 6.
  assert.deepEqual(approvePreview({ done: 2, total: 6, pct: 33 }, { weight: 1, ...pending }), {
    tail: 17,
    after: 50,
  });
});

test("approvePreview: the tail ends where the rounded progress will land", () => {
  // 1/3 → 33% now; approving 1 more of 3 lands on 67%, so the tail is 34, not 33.
  assert.deepEqual(approvePreview({ done: 1, total: 3, pct: 33 }, { weight: 1, ...pending }), {
    tail: 34,
    after: 67,
  });
});

test("approvePreview: a skimmed or pure-rename file left the flow, so it has no tail", () => {
  assert.equal(
    approvePreview(
      { done: 40, total: 200, pct: 20 },
      { weight: 60, outOfFlow: true, state: "pending" },
    ),
    null,
  );
});

test("approvePreview: a file already signed off has no tail", () => {
  const p = { done: 100, total: 200, pct: 50 };
  assert.equal(approvePreview(p, { weight: 60, outOfFlow: false, state: "approved" }), null);
  assert.equal(
    approvePreview(p, { weight: 60, outOfFlow: false, state: "changes-requested" }),
    null,
  );
});

test("approvePreview: no open file, no tail", () => {
  assert.equal(approvePreview({ done: 40, total: 200, pct: 20 }, null), null);
});

// ── Decisions mode ──
// Blocks k1..k4 weigh 10, 20, 30 and 40 lines. Topic a claims k1 and k2 (30 lines), b claims k2 and
// k3 (50, sharing k2 with a), c claims k4 (40), and d is page-only. 20 more lines are skimmed, so
// 100 of the review's 120 changed lines are unskimmed.
const WEIGHT: Record<string, number> = { k1: 10, k2: 20, k3: 30, k4: 40 };
const CLAIMS: Record<string, string[]> = { a: ["k1", "k2"], b: ["k2", "k3"], c: ["k4"], d: [] };
const decisionStages = (ids = Object.keys(CLAIMS)): GuideStage[] => [
  {
    id: "s",
    label: "S",
    groups: [
      {
        id: "g",
        title: "G",
        topics: ids.map((id) => ({ id, title: id, recorded: "r", body: "b", covers: [] })),
      },
    ],
  },
];
const decisionsReview = (
  settled: Record<string, number> = {},
  round = 1,
  claims = CLAIMS,
): TopicsReview => ({
  round,
  topics: Object.fromEntries(
    Object.entries(claims).map(([id, blocks]) => [
      id,
      {
        blocks,
        blockLines: blocks.map((k) => WEIGHT[k]!),
        lines: blocks.reduce((n, k) => n + WEIGHT[k]!, 0),
        coverHash: `H${id}`,
        textHash: `T${id}`,
      },
    ]),
  ),
  settledTopics: Object.fromEntries(
    Object.entries(settled).map(([id, r]) => [
      id,
      { hash: `H${id}`, textHash: `T${id}`, round: r },
    ]),
  ),
});
const COVERAGE = { totalLines: 120, skimmedLines: 20 };

test("decisionsProgress: the fill is the union of settled topics' lines, shared lines once", () => {
  // a and b share k2: 10 + 20 + 30 = 60 of 100 lines, not 30 + 50 = 80.
  assert.deepEqual(
    decisionsProgress(decisionStages(), decisionsReview({ a: 1, b: 1 }), COVERAGE, null),
    { pct: 60, tail: 0 },
  );
});

test("decisionsProgress: topics settled in an earlier round count toward the fill", () => {
  assert.deepEqual(
    decisionsProgress(decisionStages(), decisionsReview({ a: 1 }, 2), COVERAGE, null),
    { pct: 30, tail: 0 },
  );
});

test("decisionsProgress: the open topic's tail is the lines no settled topic covers", () => {
  const review = decisionsReview({ a: 1 });
  // b's k2 is under a already, so ⇧A on b adds k3 alone.
  assert.deepEqual(decisionsProgress(decisionStages(), review, COVERAGE, "b"), {
    pct: 30,
    tail: 30,
  });
  // c overlaps nothing: its tail is exactly its share of the unskimmed lines, 40 of 100.
  assert.deepEqual(decisionsProgress(decisionStages(), review, COVERAGE, "c"), {
    pct: 30,
    tail: 40,
  });
  // A settled topic has nothing left to add.
  assert.deepEqual(decisionsProgress(decisionStages(), review, COVERAGE, "a"), {
    pct: 30,
    tail: 0,
  });
});

test("decisionsProgress: tops out at 99% while any topic is to do", () => {
  // Every line is under a settled topic, but page-only d is to do.
  assert.deepEqual(
    decisionsProgress(decisionStages(), decisionsReview({ a: 1, b: 1, c: 1 }), COVERAGE, null),
    { pct: 99, tail: 0 },
  );
  // b is the last topic to do, and e (k3) and a (k1, k2) already cover all its lines: the fill
  // still reads 99%, and ⇧A on b, which settles the review, is what takes it to 100%.
  const claims = { ...CLAIMS, e: ["k3"] };
  const review = decisionsReview({ a: 1, c: 1, d: 1, e: 1 }, 1, claims);
  assert.deepEqual(decisionsProgress(decisionStages(Object.keys(claims)), review, COVERAGE, "b"), {
    pct: 99,
    tail: 1,
  });
});

test("decisionsProgress: every topic settled reads 100%, lines outside the guide or not", () => {
  // 20 changed lines are neither under a topic nor skimmed (coverage's uncovered lines).
  assert.deepEqual(
    decisionsProgress(
      decisionStages(),
      decisionsReview({ a: 1, b: 1, c: 1, d: 1 }),
      { totalLines: 120, skimmedLines: 0 },
      null,
    ),
    { pct: 100, tail: 0 },
  );
});

test("decisionsProgress: with no unskimmed lines it counts topics", () => {
  const skimmed = { totalLines: 20, skimmedLines: 20 };
  // 1 of 4 topics settled; ⇧A on another adds one more.
  assert.deepEqual(decisionsProgress(decisionStages(), decisionsReview({ d: 1 }), skimmed, "c"), {
    pct: 25,
    tail: 25,
  });
  // No coverage stamped reads the same.
  assert.deepEqual(
    decisionsProgress(decisionStages(), decisionsReview({ d: 1 }), undefined, null),
    { pct: 25, tail: 0 },
  );
});

test("decisionsProgress: a stamp from an older desk without blockLines weighs nothing", () => {
  const review = decisionsReview({ a: 1, c: 1 });
  // An older desk's stamp for a: blocks and lines, but no per-block counts.
  const { blockLines: _, ...older } = review.topics!.a!;
  review.topics!.a = older as unknown as NonNullable<TopicsReview["topics"]>[string];
  // Only c's 40 lines count. a still covers k1 and k2, at no weight, so b's tail is k3 alone.
  assert.deepEqual(decisionsProgress(decisionStages(), review, COVERAGE, "b"), {
    pct: 40,
    tail: 30,
  });
});
