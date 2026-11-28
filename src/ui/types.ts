import type {
  AgentActivity,
  AppMode,
  BridgeMessage,
  BridgeNav,
  BridgeShot,
  ForwardedKey,
  ReviewState,
  ReviewComment,
  ChangeState,
  Decision,
  DeskMessage,
  DeskStatus,
  FileContentsPayload,
  GuideFile,
  IndexEntry,
  PickedTarget,
  PinRect,
  PollPayload,
  Rect,
  ReviewFile,
  ReviewRead,
  ReviewerDelta,
  ReviewerSave,
  SaveAnswer,
  SaveStamp,
  ThreadMessage,
  UiAnnotationRecord,
  UiCaps,
  UiElement,
  UiMark,
  UiMarkElement,
  UiMarkTarget,
  UiPage,
  UiPlacement,
  UiProxyInfo,
  UiSource,
  UiTarget,
} from "../types";
import type { Step } from "./steps";
import type { WalkRow } from "./walkthrough";
import type { Presence } from "./topbar-derive";
import type { TrailEntry } from "./thread-derive";
import type { Reach } from "./reach-derive";
import type { DeskPin } from "./uilane-derive";
import type { OpenRequest, RequestRow } from "./requests-derive";

export type Side = "additions" | "deletions";
export type DiffStyle = "split" | "unified";

// User preferences (persisted to ~/.galley/settings.json via /api/settings), applied live.
// diffStyle stays separate (its own toolbar toggle); these are the rest of the settings panel.
export type Settings = {
  lineDiffType: "word-alt" | "word" | "char" | "none";
  diffIndicators: "bars" | "classic" | "none";
  hunkSeparators: "line-info" | "simple" | "metadata" | "line-info-basic";
  overflow: "scroll" | "wrap";
  // Row add/remove tint emphasis: full (default), subtle (faint row + stronger word
  // emphasis), off (no row tint — focus entirely on the word diff).
  lineHighlight: "full" | "subtle" | "off";
  // UI chrome palette: "dark" (default) or "light". Drives the [data-theme] attribute on
  // <html> (which swaps the CSS custom-property palette) and the @pierre diff themeType.
  // Independent of `theme` below — any code theme can pair with either appearance.
  appearance: "dark" | "light";
  theme: string; // Shiki bundled theme (dark or light) — applies to the diff AND comment code
  font: string; // key into the FONTS map — code font (diff + comment/markdown code)
  uiFont: string; // key into the SANS_FONTS map — UI chrome font (non-code)
  fontSize: number; // px — code font size (diff + comment code)
  tabSize: number; // columns — rendered width of tab characters in the diff
  showUnchanged: boolean;
  // Diff view: "collapse" (default) folds long unchanged runs into a "N unmodified lines"
  // separator; "expand" renders every line (mapped to @pierre's expandUnchanged flag).
  unchangedLines: "collapse" | "expand";
  // How guided-review progress is weighted: "lines" (changed lines per file — finishing a
  // bigger change advances more) or "files" (every file counts the same).
  progressBy: "lines" | "files";
  // Which sidebar pane a guided desk opens with; `w` toggles per-session from there. The stored
  // values predate the panes' names: "tree" is Files, "walkthrough" is Review.
  sidebarDefault: "tree" | "walkthrough";
  // Default view for a markdown file: "auto" (new/unchanged → rendered, changed → source so the
  // diff shows first), or force "rendered"/"source". The toolbar toggle still overrides per file.
  markdownView: "auto" | "rendered" | "source";
  stageOnAccept: boolean;
  // Per-change Keep/Undo: the decision bar on each pending hunk and ⇧Y/⇧N. Off, the reviewer
  // reads the diff and signs off file by file — Approve still accepts every pending hunk, and a
  // hunk already decided keeps its verdict (and its look) either way.
  perChangeVerdicts: boolean;
  // Command template for "Open in editor" ({repo}/{file}/{line} placeholders). A machine
  // preference like the rest — empty falls back to the OS opener (see src/editor.ts).
  editorCommand: string;
};

// A previewed file (opened from the project tree via /api/file to read/comment on an unchanged
// file) is a UI-only construct: it never rides the wire or persistence, so it carries its single
// contents inline (old === new, no diff) rather than through the on-demand /api/file-contents
// fetch that lean ReviewFiles use. contents.ts reads previewContents for it; everything else
// treats it as an ordinary (zero-hunk) ReviewFile.
export type PreviewFile = ReviewFile & { previewContents: string };

// The line/range the action popover + composer currently target. These are DISPLAY
// coordinates (the rendered diff's gutter numbers, which drift from real file lines once
// decisions are replayed) — convert via D.lineMap before persisting (see submitComment).
export type Selection = { side: Side; lineNumber: number; endLine?: number };

// ── File-tree rows (pure data the x-for template renders) ──────────────────
export type FileReviewState = "pending" | "approved" | "changes-requested";

export type DirRow = {
  kind: "dir";
  key: string;
  depth: number;
  name: string;
  cls: string;
  // Inline `--depth:N` custom property — .node derives padding + indent guides from it.
  style: string;
  full: string;
  dirCaret: string;
  open: boolean;
  changed: boolean;
};

export type FileRow = {
  kind: "file" | "test";
  key: string;
  depth: number;
  name: string;
  cls: string;
  style: string;
  path: string;
  fileIndex: number | undefined;
  testToggle: boolean;
  testKey: string;
  testCaret: string;
  changeType: "new" | "modified" | "deleted" | null;
  // Single review-state badge (null = unchanged file / showing the test caret instead).
  state: FileReviewState | null;
  // The guide marked this whole file skimmable — a muted indicator, not a state shout.
  skim: boolean;
  // Pure rename (issue 01): the old path, shown as a "← old" arrow in the Skimmed group.
  movedFrom?: string;
};

// The collapsed "Skimmed · N files" group header at the bottom of the tree (issue 07). Fully-
// skimmed files leave the main listing and gather under it; clicking toggles per-session expand,
// and its member FileRows follow only while `open`.
export type SkimGroupRow = {
  kind: "skimgrp";
  key: string;
  count: number;
  open: boolean;
  caret: string;
};

export type TreeRow = DirRow | FileRow | SkimGroupRow;

// Internal nodes used while building the tree (not rendered directly).
export type TreeFile = {
  name: string;
  index: number | undefined;
  changed: boolean;
  path: string;
  tests: TreeFile[];
  folded?: boolean;
};
export type TreeNode = {
  name: string;
  full: string;
  dirs: Map<string, TreeNode>;
  files: TreeFile[];
  changed: boolean;
};

// ── Diff annotations (our payload handed to @pierre/diffs' renderAnnotation) ─
export type ThreadMeta = {
  type: "thread";
  path: string;
  side: Side;
  lineNumber: number;
  status: "open" | "resolved";
  comments: ReviewComment[];
};
export type ChangeMeta = {
  type: "change";
  id: string;
  side: Side;
  lineNumber: number;
  title: string;
  path: string;
};
// An inline composer slot injected on the fly for a new line comment (reply/edit render
// inside the thread, not as their own annotation). lineNumber is the display line the
// composer anchors under — it re-derives from S.selected on every render, so it tracks
// the selection across decision replays like any other annotation.
export type ComposerMeta = {
  type: "composer";
  side: Side;
  lineNumber: number;
  path: string;
};
// The collapse/expand strip standing in for a skimmed change block. Anchored at the block's
// last display line (like the change bar); when collapsed, skim.ts hides the block's rows so
// the strip is all that shows. `collapsed` flips the caret/label and whether rows are hidden.
export type SkimMeta = {
  type: "skim";
  id: string;
  side: Side;
  lineNumber: number;
  label: string;
  collapsed: boolean;
};
export type AnnotationMeta = ThreadMeta | ChangeMeta | ComposerMeta | SkimMeta;
export type AnnotationInput = { side: Side; lineNumber: number; metadata: AnnotationMeta };

// ── @pierre/diffs imperative island ────────────────────────────────────────
type Pierre = typeof import("@pierre/diffs");
// The diff lib's classes/instance/parsed-diff are kept OUT of the reactive store
// (an Alpine Proxy breaks the library's element-identity checks). Plain holder.
// The four refs are wired once at import (difflib.ts) and never read before that,
// so they're non-null; the parsed `fileDiff` and rendered `instance` come and go.
export type DiffHolder = {
  FileDiff: Pierre["FileDiff"];
  parseDiffFromFile: Pierre["parseDiffFromFile"];
  processFile: Pierre["processFile"];
  diffAcceptRejectHunk: Pierre["diffAcceptRejectHunk"];
  // FileDiff is generic over its annotation metadata — ours is AnnotationMeta.
  instance: import("@pierre/diffs").FileDiff<AnnotationMeta> | null;
  // LRU of rendered diffs keyed by file + view options (see diffKey). Each instance lives in
  // its own wrapper element; only the active wrapper is mounted in #diff, the rest stay
  // detached (held here) with their DOM + @pierre highlight cache intact — so re-opening a
  // visited file re-mounts instantly without re-tokenizing.
  diffCache: Map<
    string,
    { wrapper: HTMLElement; inst: import("@pierre/diffs").FileDiff<AnnotationMeta> }
  >;
  fileDiff: import("@pierre/diffs").FileDiffMetadata | null;
  // The raw diff `fileDiff` was replayed from — what ChangeState positions index. Cleared with
  // `fileDiff` on every file switch, and null for a view-only render, which has no blocks.
  rawFileDiff: import("@pierre/diffs").FileDiffMetadata | null;
  // Raw ↔ display line mapping for the current file's rendered (replayed) diff.
  // Rebuilt by replayDecisions on every render; null = identity (no decisions / view-only).
  lineMap: import("./linemap").LineMap | null;
};

// ── The single reactive store ──────────────────────────────────────────────
// Data fields are the source of truth; the methods are attached in main.ts for
// the Alpine chrome to call as $store.g.* (hence optional on the data literal).
export interface Store {
  state: ReviewState;
  projectFiles: string[];
  expandedDirs: Set<string>;
  collapsedDirs: Set<string>;
  diffStyle: DiffStyle;
  fileIndex: number;
  // The current step's part of state.files[fileIndex] (see steps.ts): a guide-entry index, "rest",
  // or undefined for the whole file. Set only by selectStep (and reseatStep after a reload).
  stepPart: Step["part"];
  // A non-review file (e.g. an unchanged file) the reviewer opened to read/comment on.
  // When set, it's the "current file" instead of state.files[fileIndex].
  preview: PreviewFile | null;
  // True while a (non-cached) diff render is in flight — drives the "Rendering…" indicator.
  rendering: boolean;
  awaitingAgent: boolean;
  // Transient desk-liveness from /api/state (DeskStatus fields). Held OUTSIDE
  // S.state so they never ride a /api/save round-trip into the persisted review.
  agentActivity: string | null;
  // Each distinct activity line this tab saw, the steps a waiting question shows (thread-derive).
  agentTrail: readonly TrailEntry[];
  // Question message ids whose ask didn't reach the desk. No agent has them, so their pending
  // answer says so instead of "Thinking…" until a Send carries them. Tab memory only.
  undeliveredAsks: Set<string>;
  agentListening: boolean;
  agentRecentlyActive: boolean;
  queuedQuestions: number;
  queuedReviews: number;
  // Derived by one effect in main.ts: the agent's presence, whether every in-flow file's sign-off
  // is current (Send Review turns primary), and the sidebar's open change requests.
  presence: Presence;
  reviewDone: boolean;
  requests: RequestRow[];
  lastBaseDiffHash: string | null;
  selected: Selection;
  // An inline composer (new / reply / edit) is open. Exactly one at a time; the composer's
  // text lives in composerBody so it survives the diff DOM rebuild (see composer.ts).
  composerOpen: boolean;
  toastMsg: string;
  // The toast's action button label ("Undo"), "" for a plain toast (store.ts toast()).
  toastAction: string;
  // A shortcut the toast names, drawn as keycaps after its text ("" for none).
  toastKeys: string;
  // Pending "go to line" digits typed in the diff ("" = inactive). Drives the goline pill;
  // ↵ / idle timeout commits the jump, Esc cancels (see cursor.ts goline section).
  golineBuffer: string;
  composerBody: string;
  editingCommentId: string | null;
  settings: Settings;
  settingsOpen: boolean;
  // Which tab the settings modal shows ("shortcuts" = the keyboard map). A small confirm dialog
  // backs the destructive shortcuts (⇧R / ⇧S); confirmMsg is the prompt text, "" when closed.
  settingsTab: "settings" | "shortcuts";
  confirmMsg: string;
  // The Send modal (⇧S / Send button): a receipt (sendMsg) plus an optional overall note the
  // reviewer types for the agent. sendOpen toggles it; sendNote is ephemeral (cleared each open,
  // never persisted). ⌘↵ sends, Enter is a newline, Esc cancels.
  sendOpen: boolean;
  sendMsg: string;
  // What the receipt holds back ("Not sent: …"), under sendMsg when there are no lanes; "" for none.
  sendNotSent: string;
  // With topics: how many are settled and how many are still to do; "" without.
  sendTopics: string;
  sendNote: string;
  // Send was confirmed and waits on new annotations' screenshots (capped): the dialog says so.
  sendFinishing: boolean;
  // Send was confirmed and its request is out; the dialog closes once the desk took it.
  sending: boolean;
  // The last confirmed Send did not reach the desk, or the desk answered with an error: the dialog
  // stays open with the note and says the review was not sent.
  sendFailed: boolean;
  sendStale: boolean;
  // The banner under the top bar while the desk can't take the tab's changes (reach.ts).
  reach: Reach;
  // Guided review: when true (and a guide is attached) the center shows the Overview page
  // instead of the diff. Selecting any file (tree or Start) drops back to the diff.
  overviewOpen: boolean;
  // Which sidebar pane is showing when a guide is attached (no guide → tabs hidden, tree
  // only). Per-session like overviewOpen; settings.sidebarDefault seeds it at init.
  sidebarTab: "tree" | "walkthrough";
  // The sidebar's Change requests list is expanded. Per-session, starts collapsed; `]` / `[`
  // expand it, so the list they step through stays in sight.
  requestsOpen: boolean;
  // The one resolved thread expanded as its card (rests.ts threadKey: path, side and raw line);
  // every other resolved thread rests as a row, and open threads always show as cards.
  // Per-session.
  openThread: string | null;
  // Narrow widths (≤1100px): the file tree is an off-canvas left drawer, hidden by default so
  // the diff owns the screen. Toggled by the header hamburger / ⇧B; auto-closed on file select.
  // Inert on desktop — the drawer styles are media-gated, so the tree stays side-by-side there.
  treeDrawerOpen: boolean;
  // Wide widths: the sidebar is collapsed to its rail of icons (its button in the brand row, ⇧B).
  // Per-session, starts expanded; inert at narrow widths, where the sidebar is the drawer.
  sidebarCollapsed: boolean;
  // file mode: how a markdown file is shown — "rendered" (comark/markdown-it preview,
  // comment on blocks) or "source" (@pierre/diffs raw/diff).
  fileView: "rendered" | "source";
  // Per-session skim expand state: change ids (block-level) and `file:<path>` keys (file-level)
  // the reviewer expanded. Not persisted — collapse is display-only and resets each session.
  skimExpanded: Set<string>;
  // Paths of oversized files the reviewer chose to "Load diff anyway" on (issue 05). Once loaded,
  // a file renders its real diff for the rest of the session instead of the summary card. Per-
  // session and never persisted — the oversized stamp is server-owned and re-derived on reload.
  loadedOversized: Set<string>;
  // Which mode the centre shows: the diff ("code"), the proxied app ("ui"), or the guide's topics
  // ("topics", labelled Decisions). Only the modes the desk has (appview.ts views): no "ui" without
  // a UI target, only "ui" on a UI-only desk (a target and no diff), "topics" with a guide that
  // has topics.
  view: View;
  // Where Decisions mode is: the Overview (null) or the open topic's id. Not persisted: a tab load
  // opens on the Overview.
  topicAt: string | null;
  // The first state is in and the view fits the desk's lanes. Until then the lane chrome stays
  // hidden, so a UI-only desk doesn't flash the code lane on load (or the reverse).
  ready: boolean;
  // DeskStatus.uiProxy / reloadGeneration — desk-process liveness, held outside S.state like the
  // agent fields above. reloadGeneration is the last one the tab adopted (see adoptUiStatus).
  uiProxy: UiProxyInfo | null;
  reloadGeneration: number;
  uiRefreshGeneration: number | null;
  // The app in the UI view, as the iframe was last pointed or the bridge last reported.
  app: AppFrame;
  viewport: Viewport;
  // The chrome bar's "W × H" readout (plus the scale for a scaled-down preset).
  frameLabel: string;
  // Interact (the app gets the pointer and keys) or Annotate (a click picks an element). Only the
  // UI view sends it to the app; the code view leaves the app in Interact.
  appMode: AppMode;
  // How many elements the reviewer has ⇧-clicked in the app, waiting for ⇧'s release (the bridge
  // reports it). While there are some, Esc drops them before it leaves Annotate.
  pendingPicks: number;
  // The annotation whose card is open and whose target is outlined on the page.
  selectedAnnotation: string | null;
  // The annotations the page on screen has reported a placement for since the app arrived on it:
  // the Unplaced tray trusts only these, not what an earlier visit found. Never saved.
  lookedFor: Set<string>;
  // The target just picked in Annotate mode, or the page: while set, the floating composer is open
  // on it.
  annotationDraft: AnnotationDraft | null;
  // The annotation whose thread holds the open composer (a reply, or an edit of one of its
  // messages). Null for the code lane's composers and the floating one.
  composerAnnotation: string | null;
  // The part of a topic the composer for a new topic thread is open on, with the text it showed
  // when the composer opened (a new guide may arrive before the thread is made), and the topic
  // thread whose card holds the open composer (a reply, or an edit of one of its messages). Both
  // null for the other lanes' composers.
  topicDraft: { topic: string; part: string; option?: string; quote?: string } | null;
  composerTopic: string | null;
  // The Send dialog's receipt split by lane, when the desk has a UI lane (code is null on a
  // UI-only desk), each lane's line with what it holds back under it. Null without a UI lane: the
  // dialog reads the code line inline in sendMsg, with sendNotSent under it.
  sendLanes: { code: string | null; codeNotSent: string; ui: string; uiNotSent: string } | null;
  // The enlarged screenshot: whose, and which of its two images. Null when closed.
  shotView: { id: string; kind: "crop" | "viewport" } | null;

  treeRows?: () => TreeRow[];
  // Both resolve once the file has rendered. selectFile opens the whole file; selectStep a step.
  selectFile?: (i: number) => Promise<void>;
  selectStep?: (step: Step) => Promise<void>;
  previewFile?: (path: string) => Promise<void>;
  toggleDir?: (full: string, changed: boolean) => void;
  toggleAllDirs?: () => void;
  treeAnyOpen?: () => boolean;
  toggleTestDir?: (key: string) => void;
  toggleSkimGroup?: () => void;
  setSidebarTab?: (tab: Store["sidebarTab"]) => void;
  rowClick?: (r: TreeRow) => void;
  setStyle?: (style: DiffStyle) => void;
  setFileView?: (view: "rendered" | "source") => Promise<void>;
  isMarkdownFile?: () => boolean;
  // A sidebar row's status icon: sign the file (or a Walkthrough row's part) off in place, or reset
  // a finished one. statusHint labels the icon with what a click will do, read on hover/focus
  // rather than bound per row.
  statusClick?: (path: string, e: MouseEvent, part?: Step["part"]) => void;
  statusHint?: (el: HTMLElement, path: string, part?: Step["part"]) => void;
  runToastAction?: () => void;
  splitApplies?: () => boolean;
  applySettings?: () => void;
  openInEditor?: () => Promise<void>;
  openSettings?: () => void;
  closeSettings?: () => void;
  hasGuide?: () => boolean;
  openOverview?: () => void;
  startGuided?: () => void;
  guideNext?: () => void;
  guidePrev?: () => void;
  walkthroughRows?: () => WalkRow[];
  saveComment?: () => void;
  ask?: () => void;
  requestChange?: () => void;
  reset?: () => Promise<void>;
  send?: (overallNote?: string, confirmedRevision?: number | null) => Promise<boolean | "stale">;
  // Keyboard navigation (keys.ts): file stepping in either mode, confirm-dialog answers, and the
  // grouped binding list the help overlay renders.
  nextFile?: () => void;
  prevFile?: () => void;
  treeStep?: (dir: 1 | -1) => void;
  // Going to one of the open change requests (requests.ts), from its sidebar row.
  openRequest?: (r: OpenRequest) => void;
  // The top bar's title and "project · mode" subtitle (topbar-derive.ts).
  deskTitle?: () => string;
  deskSubtitle?: () => string;
  confirmYes?: () => void;
  confirmNo?: () => void;
  promptFinish?: () => void;
  promptTopicsFinish?: () => void;
  confirmSend?: () => void;
  sendConfirm?: () => Promise<void>;
  sendCancel?: () => void;
  // The banner's words, and the command that starts this desk again (reach-derive.ts).
  reachMessage?: () => { title: string; detail: string };
  restartCommand?: () => string;
  helpGroups?: () => { group: string; items: { combo: string; desc: string }[] }[];
  // The UI lane (appview.ts): the Code/UI switch, and the chrome bar's controls over the iframe.
  hasUi?: () => boolean;
  uiOnly?: () => boolean;
  setView?: (view: View) => void;
  // The modes the desk has, in the switch's order, and the one ⇧U goes to next.
  views?: () => View[];
  nextView?: () => View;
  appHost?: () => string;
  appBack?: () => void;
  appForward?: () => void;
  appRefresh?: () => void;
  appGo?: (input: string) => void;
  setViewport?: (viewport: Viewport) => void;
  setAppMode?: (mode: AppMode) => void;
  annotatePage?: () => void;
  pagePins?: () => DeskPin[];
  unplacedPins?: () => DeskPin[];
  selectAnnotation?: (id: string | null) => void;
  closeShot?: () => void;
  shotSrc?: () => string;
  shotTitle?: () => string;
}

// The centre's modes (Store.view).
export type View = "code" | "ui" | "topics";

// A picked target awaiting its first message: the page and target the annotation will record,
// and where the target sits now in the app's viewport (the floating composer stays beside it).
// A page target has no anchor: the composer sits at the stage's top right.
export type AnnotationDraft = {
  page: UiPage;
  target: UiTarget;
  anchor: Rect | null;
  attachScreenshot: boolean;
};

export type Viewport = "desktop" | "tablet" | "mobile" | "fit";

export type AppFrame = {
  // The iframe has been pointed at the app at least once (it then stays alive across view switches).
  loaded: boolean;
  route: string;
  title: string;
  // A bridge has handshaken on the current page. Off on the waiting page, non-HTML pages, and pages
  // carrying a previous desk process's token, and from refresh dispatch until ready returns;
  // the controls then fall back to resetting the src.
  connected: boolean;
  canGoBack: boolean | null;
  canGoForward: boolean | null;
  // The agent ran `galley reload` since the app was last (re)loaded: the "App updated" pill.
  stale: boolean;
};

export type {
  AgentActivity,
  AppMode,
  BridgeMessage,
  BridgeNav,
  BridgeShot,
  ForwardedKey,
  ReviewState,
  ReviewComment,
  ChangeState,
  Decision,
  DeskMessage,
  DeskStatus,
  FileContentsPayload,
  GuideFile,
  IndexEntry,
  PickedTarget,
  PinRect,
  PollPayload,
  Rect,
  ReviewRead,
  ReviewerDelta,
  ReviewerSave,
  SaveAnswer,
  SaveStamp,
  ThreadMessage,
  UiAnnotationRecord,
  UiCaps,
  UiElement,
  UiMark,
  UiMarkElement,
  UiMarkTarget,
  UiPage,
  UiPlacement,
  UiProxyInfo,
  UiSource,
  UiTarget,
};
