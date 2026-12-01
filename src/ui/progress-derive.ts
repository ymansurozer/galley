import type { GuideStage, TopicCoverage } from "../types";
import { topicPlaces, topicSettled, type TopicAt, type TopicsReview } from "./topics-derive";

// Pure derivations for the top bar's progress edge, from progressDetail()'s values and its inputs
// (store-free, so they unit-test). progress.ts is the store-reading side; Code mode's progress
// itself stays progressDetail's.

export type Progress = { done: number; total: number; pct: number };

// The open step as progress sees it: its weight (changed lines, or 1 counting files), whether it
// left the flow (fully skimmed or a pure rename), and its review state.
export type OpenFile = {
  weight: number;
  outOfFlow: boolean;
  state: "pending" | "approved" | "changes-requested";
};

// What ⇧A on the open file would add: the tail ahead of the fill, in points of the bar, and where
// the bar would land. Progress credits a file once it's signed off, so only a pending in-flow file
// has a tail. `after` rounds as progressDetail rounds, so the fill glides exactly into the tail.
export function approvePreview(
  p: Progress,
  open: OpenFile | null,
): { tail: number; after: number } | null {
  if (!open || open.outOfFlow || open.state !== "pending" || !p.total) return null;
  const after = Math.round(((p.done + open.weight) / p.total) * 100);
  return { tail: after - p.pct, after };
}

// Decisions mode's strip: the unskimmed changed lines under at least one settled topic (earlier
// rounds' included), out of all unskimmed lines, the denominator each topic page's share uses. A
// line under two settled topics counts once. The tail is what ⇧A on the open topic would add while
// it is to do: its lines no settled topic covers yet. Topics win any overlap with a skim, so every
// line under a topic is in the denominator. Each block weighs what the desk counted when it stamped
// the topic (TopicStamp.blockLines), so the strip agrees with the page's share. The review isn't
// done while a topic is to do, even one with no lines left to add, so the fill tops out at 99%
// until every topic is settled, and reads 100% then, lines outside the guide or not. A review with
// no unskimmed lines counts topics instead. One pass over the topics' blocks: it runs on every
// render.
export function decisionsProgress(
  stages: GuideStage[],
  review: TopicsReview,
  coverage: Pick<TopicCoverage, "totalLines" | "skimmedLines"> | undefined,
  open: TopicAt,
): { pct: number; tail: number } {
  const places = topicPlaces(stages);
  const total = places.length;
  if (!total) return { pct: 0, tail: 0 };
  const unskimmed = coverage ? coverage.totalLines - coverage.skimmedLines : 0;
  const covered = new Set<string>();
  // The lines under `id`'s blocks that `covered` doesn't hold yet, added to it when `claim`.
  const add = (id: string, claim: boolean) => {
    const stamp = review.topics?.[id];
    let n = 0;
    // A desk still running older code sends stamps without blockLines to a tab that loaded newer
    // ui.js (a package upgraded, or `pnpm dev` rebuilding the UI under a live desk). Read its
    // blocks as weighing nothing rather than throw on every render.
    const weights = stamp?.blockLines ?? [];
    stamp?.blocks.forEach((key, i) => {
      if (covered.has(key)) return;
      n += weights[i] ?? 0;
      if (claim) covered.add(key);
    });
    return n;
  };
  let done = 0;
  let lines = 0;
  for (const { topic } of places)
    if (topicSettled(review, topic.id)) {
      done++;
      lines += add(topic.id, true);
    }
  const ahead =
    open !== null && places.some((p) => p.topic.id === open) && !topicSettled(review, open);
  // The fill once `settled` topics, holding `under` lines, are settled.
  const fill = (settled: number, under: number) => {
    if (settled >= total) return 100;
    const share = unskimmed > 0 ? under / unskimmed : settled / total;
    return Math.min(99, Math.round(share * 100));
  };
  const pct = fill(done, lines);
  if (!ahead) return { pct, tail: 0 };
  return { pct, tail: fill(done + 1, lines + add(open, false)) - pct };
}
