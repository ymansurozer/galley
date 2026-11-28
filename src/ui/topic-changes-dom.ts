import { diffWordsWithSpace } from "diff";
import { matchGaps, orderedMatches } from "./topic-changes-derive";
import { parseTopicBody } from "./topics-body-derive";
import { parseOptions } from "./topics-options-derive";
import { markHistorical } from "./topic-history-dom";
import { historicalOptions } from "./topics-options-dom";

const INLINE_BUDGET = 24_576;
const BLOCK_WORK = 65_536;
const INLINE_CHARS = 4096;
const PROSE = /^(P|H[1-6])$/;
const INLINE = /^(STRONG|EM|S|CODE)$/;
const words = (text: string) => text.match(/[\p{L}\p{M}\p{N}_]+|\s+|[^\s]/gu) ?? [];
const whitespace = /^\s+$/;

function run(doc: Document, tag: "ins" | "del", text: string) {
  const el = doc.createElement(tag);
  el.textContent = text;
  if (tag === "del") markHistorical(el);
  return el;
}

function wordChanges(doc: Document, before: string, after: string, budget: { left: number }) {
  const size = before.length + after.length;
  if (size > INLINE_CHARS || size > budget.left) return;
  budget.left -= size;
  // Unlike diffWords, this preserves whitespace so each reading can be recovered exactly.
  // Bound both the aggregate input and jsdiff's edit distance before falling back to blocks.
  const changes = diffWordsWithSpace(before, after, { maxEditLength: 128 });
  if (!changes) return;
  const fragment = doc.createDocumentFragment();
  let removed = "";
  let added = "";
  const flush = () => {
    // A shared space inside a replacement belongs to both readings. At the end of
    // a replacement draw it once, outside its marks.
    let suffix = 0;
    while (suffix < removed.length && suffix < added.length) {
      const last = removed.at(-1 - suffix)!;
      if (last !== added.at(-1 - suffix) || !whitespace.test(last)) break;
      suffix++;
    }
    const oldRun = removed.slice(0, removed.length - suffix);
    const newRun = added.slice(0, added.length - suffix);
    if (oldRun) fragment.append(run(doc, "del", oldRun));
    if (newRun) fragment.append(run(doc, "ins", newRun));
    if (suffix) fragment.append(added.slice(-suffix));
    removed = added = "";
  };
  for (const { value, added: insertion, removed: deletion } of changes) {
    if (insertion) added += value;
    else if (deletion) removed += value;
    else if ((removed || added) && whitespace.test(value)) {
      removed += value;
      added += value;
    } else {
      flush();
      fragment.append(value);
    }
  }
  flush();
  return fragment;
}

// Title remains the existing current anchor. Replacing an oversized title uses whole runs.
export function markTitleChanges(title: HTMLElement, before: string, after: string) {
  const doc = title.ownerDocument;
  const diff = wordChanges(doc, before, after, { left: INLINE_CHARS });
  title.replaceChildren(...(diff ? [diff] : [run(doc, "del", before), run(doc, "ins", after)]));
}

function keyFor(el: Element) {
  // Source line stamps move with their blocks. Other rendered attributes still matter:
  // a reference link can acquire a different destination without changing its paragraph source.
  return el.outerHTML.replace(/<[^>]+>/g, (tag) => tag.replace(/ data-line="\d+"/g, ""));
}

// Change text in place when inline structure is shared, retaining unchanged links and references.
// Altered interactive/structured nodes use block comparison so history never lives inside a link.
function textPairs(a: Node, b: Node, pairs: Array<[string, Text]>): boolean {
  if (a.nodeType === 3 && b.nodeType === 3) {
    if (a.nodeValue !== b.nodeValue) pairs.push([a.nodeValue ?? "", b as Text]);
    return true;
  }
  if (a.nodeType !== 1 || b.nodeType !== 1) return false;
  const old = a as Element;
  const current = b as Element;
  if (old.outerHTML === current.outerHTML) return true;
  return (
    old.tagName === current.tagName &&
    INLINE.test(old.tagName) &&
    old.attributes.length === 0 &&
    current.attributes.length === 0 &&
    childrenPair(a, b, pairs)
  );
}

function childrenPair(a: Node, b: Node, pairs: Array<[string, Text]>): boolean {
  return (
    a.childNodes.length === b.childNodes.length &&
    [...a.childNodes].every((node, i) => textPairs(node, b.childNodes[i]!, pairs))
  );
}

function markProse(before: Element, after: Element, budget: { left: number }) {
  if (before.tagName !== after.tagName || !PROSE.test(after.tagName)) return false;
  if (before.outerHTML.length + after.outerHTML.length > INLINE_CHARS) return false;
  const pairs: Array<[string, Text]> = [];
  if (!childrenPair(before, after, pairs) || !pairs.length) return false;
  const changes = pairs.map(([old, node]) =>
    wordChanges(after.ownerDocument, old, node.data, budget),
  );
  if (changes.some((change) => !change)) return false;
  pairs.forEach(([, node], i) => node.replaceWith(changes[i]!));
  return true;
}

function historicalBlock(el: Element, options: ReturnType<typeof readBodyOptions>) {
  const doc = el.ownerDocument;
  if (options && el.tagName === "PRE" && el.getAttribute("data-line") === String(options.line))
    el = historicalOptions(doc, options.options);
  // Remove all source/interaction addresses and document IDs before inserting this sanitized copy.
  // Links keep their readable labels. Native controls are normally only task-list checkboxes.
  for (const node of [el, ...el.querySelectorAll("*")]) {
    for (const name of node.getAttributeNames())
      if (name.startsWith("data-") || name === "id" || name === "tabindex")
        node.removeAttribute(name);
    if (node.matches("a, area")) node.removeAttribute("href");
    if (node.matches("button, input, select, textarea")) node.setAttribute("disabled", "");
  }
  const wrap = markHistorical(doc.createElement("div"));
  wrap.className = "topic-removed-block";
  const label = doc.createElement("div");
  label.className = "topic-change-label";
  label.textContent = "Removed";
  wrap.append(label, el);
  return wrap;
}

// Read authored options for comparison. The live controls still use the desk's stamped options.
export function readBodyOptions(body: string) {
  const fence = parseTopicBody(body).find((block) => block.kind === "options");
  const options = fence && parseOptions(fence.text);
  return fence && options ? { line: fence.line, options } : undefined;
}

type Block = { el: HTMLElement; key: string; words: Set<string> };
function blocks(host: ParentNode, pairedOptionsLine?: number): Block[] {
  return [...host.children].map((child) => {
    const el = child as HTMLElement;
    return {
      el,
      key:
        el.tagName === "PRE" && el.dataset.line === String(pairedOptionsLine)
          ? "options"
          : keyFor(el),
      words: new Set(
        PROSE.test(el.tagName) ? words((el.textContent ?? "").slice(0, 512).toLowerCase()) : [],
      ),
    };
  });
}

// Compare two whole sanitized Markdown documents, then decorate only the live nodes. In
// particular, footnotes and reference links still resolve across their original fences.
export function markBodyChanges(
  host: HTMLElement,
  before: string,
  after: string,
  md: (source: string) => string,
) {
  const old = host.ownerDocument.createElement("template");
  old.innerHTML = md(before);
  const previous = readBodyOptions(before);
  const current = previous && readBodyOptions(after);
  const a = blocks(old.content, current && previous?.line);
  const b = blocks(host, current?.line);
  const exact = orderedMatches(a, b, (a, b) => Number(a.key === b.key), BLOCK_WORK);
  const budget = { left: INLINE_BUDGET };
  const remove = (block: Block, next: Block | undefined) =>
    host.insertBefore(historicalBlock(block.el, previous), next?.el ?? null);
  const add = ({ el }: Block) => {
    el.dataset.topicAdded = "";
    const label = host.ownerDocument.createElement("div");
    label.className = "topic-change-label added";
    label.textContent = "Added";
    el.before(label);
  };
  matchGaps(exact, a.length, b.length, (startA, endA, startB, endB) => {
    const old = a.slice(startA, endA);
    const now = b.slice(startB, endB);
    const aligned = orderedMatches(
      old,
      now,
      (a, b) =>
        a.el.tagName === b.el.tagName
          ? 1 + [...b.words].filter((word) => word.trim() && a.words.has(word)).length
          : 0,
      4096,
      () => false,
    );
    matchGaps(aligned, old.length, now.length, (oa, endO, na, endN) => {
      for (const block of old.slice(oa, endO)) remove(block, now[na] ?? b[endB]);
      for (const block of now.slice(na, endN)) add(block);
    });
    for (const [i, j] of aligned) {
      if (markProse(old[i]!.el, now[j]!.el, budget)) continue;
      remove(old[i]!, now[j]);
      add(now[j]!);
    }
  });
}
