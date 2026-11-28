import { S, noteUnplaced, postSend, toast } from "./store";
import { screenshotsInFlight, screenshotsSettled } from "./uilane";
import { updateAwaitingDom } from "./annotations";
import { renderTopics } from "./topics";

// Confirm the Send modal: the typed note (trimmed; empty → omitted) rides along as the one-time
// overall instruction. Cancel leaves the review untouched. New annotations' screenshots still being
// captured or uploaded go too if they land within SHOTS_WAIT_MS, while the dialog says so; past
// it, those annotations go without them, as when a capture fails.
// The dialog closes only once the desk took the review. When it didn't (no answer, or an error
// answer), the dialog stays open with the note as typed and says the review was not sent.
// A Send's answer belongs to the dialog it was sent from: once that one is cancelled, a dialog
// opened since holds a note the request never carried, so the answer leaves it alone and a toast
// says how the earlier Send went.
const SHOTS_WAIT_MS = 15_000;
let sendWait = 0;
let dialog = 0;
let receiptRevision: number | null = null;
let retainedNote: string | undefined;
const topicRevision = () => S.state?.topicRevision ?? null;

// The receipt describes the state on which it opened. Even if a poll redraws the
// topic behind it, a confirmation must still refer to that receipt.
export function prepareSendReceipt() {
  dialog++;
  receiptRevision = topicRevision();
  S.sendNote = retainedNote ?? "";
  retainedNote = undefined;
  S.sendFailed = S.sendStale = false;
}
export async function sendConfirm() {
  if (S.sendFinishing || S.sending || S.sendStale) return;
  const confirmedRevision = receiptRevision;
  if (confirmedRevision !== topicRevision()) {
    S.sendStale = true;
    return;
  }
  const sentFrom = dialog;
  const draft = S.sendNote;
  if (screenshotsInFlight()) {
    const wait = ++sendWait;
    S.sendFinishing = true;
    await screenshotsSettled(SHOTS_WAIT_MS);
    // Cancelled while it waited, and maybe confirmed again since.
    if (wait !== sendWait || !S.sendFinishing) return;
    S.sendFinishing = false;
    if (confirmedRevision !== topicRevision()) {
      S.sendStale = true;
      return;
    }
  }
  S.sendFailed = false;
  S.sending = true;
  const sent = await S.send?.(draft.trim(), confirmedRevision);
  if (!S.sendOpen || sentFrom !== dialog) {
    if (sent === "stale") {
      // Escape can dismiss the receipt before the desk replies. Restore that draft
      // on the next receipt only while no newer receipt has claimed the note box.
      if (sentFrom === dialog) retainedNote = draft;
      return toast(
        "Topics changed. Review the updated wording, then confirm Send again.",
        undefined,
        "",
        6000,
      );
    }
    return toast(sent === true ? "Review sent" : "Could not send review");
  }
  S.sending = false;
  if (sent === true) S.sendOpen = false;
  else if (sent === "stale") S.sendStale = true;
  else S.sendFailed = true;
}
export function sendCancel() {
  if (S.sendStale) retainedNote = S.sendNote;
  S.sendStale = false;
  S.sending = false;
  S.sendOpen = false;
  S.sendNote = "";
  S.sendFinishing = false;
  S.sendFailed = false;
}

// A stale receipt needs a new confirmation. Other outcomes tell whether the desk took the review.
export async function send(
  overallNote = "",
  confirmedRevision = topicRevision(),
): Promise<boolean | "stale"> {
  // The same changes a save carries, since the desk's confirmed copy (store.ts): the server merges
  // them and builds the result from its own authoritative state. overallNote is a one-time
  // instruction for the whole review; the server reads it off the body and never persists it (see
  // /api/send).
  const reply = await postSend(overallNote, confirmedRevision);
  if (reply?.answer?.code === "STALE_TOPIC_SEND") return "stale";
  if (!reply?.ok || !reply.answer?.sent) return false;
  noteUnplaced(reply.answer);
  S.awaitingAgent = true;
  S.undeliveredAsks.clear(); // the questions went with the review
  // The Send started the next round (types.ts, ReviewState.round). Decisions draws by it: the
  // Overview names the round, and the sidebar folds what was settled before it. The poll redraws
  // only for a round another tab started, since this tab's own is already in S.state by then.
  if (reply.answer.round) {
    S.state.round = reply.answer.round;
    if (S.view === "topics") renderTopics();
  }
  // The change requests went with it: their held bands go now, not on the next poll.
  updateAwaitingDom();
  return true;
}
