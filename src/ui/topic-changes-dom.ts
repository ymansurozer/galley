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

// Align prose across formatting nodes. Other inline elements delimit runs, preserving
// current links and footnote references while the surrounding text changes.
function proseParts(el: Element) {
  const parts: { nodes: Text[]; boundary?: Element }[] = [];
  let nodes: Text[] = [];
  function walk(parent: Element): boolean {
    for (const child of parent.childNodes) {
      if (child.nodeType === 3) {
        nodes.push(child as Text);
      } else if (child.nodeType === 1) {
        const inline = child as Element;
        if (!INLINE.test(inline.tagName)) {
          parts.push({ nodes, boundary: inline });
          nodes = [];
        } else if (!walk(inline)) return false;
      } else return false;
    }
    return true;
  }
  if (!walk(el)) return;
  parts.push({ nodes });
  return parts;
}

function sameBoundary(old?: Element, now?: Element) {
  if (!old || !now) return old === now;
  if (old.tagName !== "A" || now.tagName !== "A") return old.outerHTML === now.outerHTML;
  const attrs = (el: Element) =>
    el.getAttributeNames().filter((name) => name !== "href" && name !== "title");
  const names = attrs(old);
  return (
    names.length === attrs(now).length &&
    names.every((name) => old.getAttribute(name) === now.getAttribute(name))
  );
}

function projectChanges(
  block: Element,
  part: NonNullable<ReturnType<typeof proseParts>>[number],
  diff: DocumentFragment,
) {
  const doc = block.ownerDocument;
  const { nodes, boundary } = part;
  if (!nodes.length) {
    if (boundary) boundary.before(diff);
    else block.append(diff);
    return;
  }
  const fragments = nodes.map(() => doc.createDocumentFragment());
  let index = 0;
  let pos = 0;
  for (const node of Array.from(diff.childNodes)) {
    if (node.nodeName === "DEL") {
      if (pos === nodes[index]!.length && index + 1 < nodes.length) {
        index++;
        pos = 0;
      }
      fragments[index]!.append(node);
      continue;
    }
    const value = node.textContent ?? "";
    for (let at = 0; at < value.length; ) {
      const size = Math.min(nodes[index]!.length - pos, value.length - at);
      if (!size) {
        index++;
        pos = 0;
        continue;
      }
      const text = value.slice(at, at + size);
      fragments[index]!.append(node.nodeName === "INS" ? run(doc, "ins", text) : text);
      at += size;
      pos += size;
    }
  }
  nodes.forEach((node, i) => node.replaceWith(fragments[i]!));
}

function markLinkEdit(link: Element, label: string, before: string, after: string) {
  const doc = link.ownerDocument;
  const change = markHistorical(doc.createElement("span"));
  change.className = "topic-link-change";
  change.append(label, " ", run(doc, "del", before), " ", run(doc, "ins", after));
  link.after(change);
}

function planProse(
  before: Element,
  after: Element,
  budget: { left: number },
  apply: Array<() => void>,
) {
  const old = proseParts(before);
  const current = proseParts(after);
  if (!old || !current || old.length !== current.length) return false;
  for (const [i, part] of current.entries()) {
    const previous = old[i]!;
    if (!sameBoundary(previous.boundary, part.boundary)) return false;
    const oldText = previous.nodes.map((node) => node.data).join("");
    const newText = part.nodes.map((node) => node.data).join("");
    if (oldText !== newText) {
      const diff = wordChanges(after.ownerDocument, oldText, newText, budget);
      if (!diff) return false;
      apply.push(() => projectChanges(after, part, diff));
    }
    if (part.boundary?.tagName === "A") {
      const link = part.boundary;
      const priorLink = previous.boundary!;
      if (priorLink.innerHTML !== link.innerHTML) {
        const planned = apply.length;
        if (!planProse(priorLink, link, budget, apply)) return false;
        // Deleted label text reads inline but never contributes to the live link name.
        if (apply.length > planned) {
          const label = link.cloneNode(true) as Element;
          for (const img of label.querySelectorAll("img"))
            img.replaceWith(img.getAttribute("alt") ?? "");
          for (const br of label.querySelectorAll("br")) br.replaceWith(" ");
          apply.push(() => link.setAttribute("aria-label", label.textContent ?? ""));
        }
      }
      for (const attr of ["title", "href"]) {
        const prior = priorLink.getAttribute(attr) ?? "";
        const value = link.getAttribute(attr) ?? "";
        if (prior !== value)
          apply.push(() =>
            markLinkEdit(link, attr === "href" ? "Link destination" : "Link title", prior, value),
          );
      }
    }
  }
  return true;
}

function markProse(before: Element, after: Element, budget: { left: number }) {
  if (before.tagName !== after.tagName || !PROSE.test(after.tagName)) return;
  if (before.outerHTML.length + after.outerHTML.length > INLINE_CHARS) return;
  const apply: Array<() => void> = [];
  if (!planProse(before, after, budget, apply)) return;
  for (const mark of apply) mark();
  return apply.length ? "marked" : "source";
}

// A compact disclosure makes source syntax inspectable when the reading itself shows
// no text changes. The diff is bounded, and all source goes through text nodes.
function showSource(
  host: HTMLElement,
  changes: ReadonlyArray<readonly [string, string]>,
  budget: { left: number },
) {
  const doc = host.ownerDocument;
  const details = doc.createElement("details");
  details.className = "topic-source-changes";
  const summary = doc.createElement("summary");
  summary.textContent = "Markdown source changes";
  details.append(summary);
  for (const [before, after] of changes) {
    const source = doc.createElement("pre");
    const diff = wordChanges(doc, before, after, budget);
    if (diff) source.append(diff);
    else source.append(run(doc, "del", before), "\n", run(doc, "ins", after));
    details.append(source);
  }
  host.append(details);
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

// Options with omitted or false flags render the same badges. Preserve their source edits
// in the disclosure when the option controls themselves have no visible change to show.
function sameOptionReading(
  before: NonNullable<ReturnType<typeof readBodyOptions>>,
  after: NonNullable<ReturnType<typeof readBodyOptions>>,
) {
  return (
    before.options.length === after.options.length &&
    before.options.every((old, i) => {
      const now = after.options[i]!;
      return (
        old.label === now.label &&
        (old.note || "") === (now.note || "") &&
        !!old.ships === !!now.ships &&
        !!old.recommended === !!now.recommended
      );
    })
  );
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

// Source stamps survive sanitisation. Slices between stamps keep invisible syntax
// beside the block it affects, even when other parts of the topic changed visibly.
function blockSources(body: string, blocks: Block[]) {
  const lines = body.split("\n");
  const sources = new Map<Block, string>();
  let end = lines.length;
  for (const block of [...blocks].reverse()) {
    const start = Number(block.el.dataset.line) - 1;
    if (start >= 0 && start < end) {
      sources.set(block, lines.slice(start, end).join("\n").trim());
      end = start;
    }
  }
  return { sources, prefix: sources.size || !blocks.length ? lines.slice(0, end).join("\n") : "" };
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
  const sourceA = blockSources(before, a);
  const sourceB = blockSources(after, b);
  const sourceChanges: Array<[string, string]> = [];
  if (sourceA.prefix !== sourceB.prefix) sourceChanges.push([sourceA.prefix, sourceB.prefix]);
  const noteSource = (old: Block, now: Block) => {
    const prior = sourceA.sources.get(old);
    const current = sourceB.sources.get(now);
    if (prior !== undefined && current !== undefined && prior !== current)
      sourceChanges.push([prior, current]);
  };
  const sameReading =
    exact.length === a.length &&
    a.length === b.length &&
    exact.every(([i, j]) => keyFor(a[i]!.el) === keyFor(b[j]!.el));
  for (const [i, j] of exact) {
    const old = a[i]!;
    const now = b[j]!;
    if (old.key !== "options" || (previous && current && sameOptionReading(previous, current)))
      noteSource(old, now);
  }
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
      const prose = markProse(old[i]!.el, now[j]!.el, budget);
      if (prose) {
        if (prose === "source") noteSource(old[i]!, now[j]!);
        continue;
      }
      remove(old[i]!, now[j]);
      add(now[j]!);
    }
  });
  if (sameReading && !sourceChanges.length) sourceChanges.push([before, after]);
  if (sourceChanges.length) showSource(host, sourceChanges, budget);
}
