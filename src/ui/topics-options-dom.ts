import type { TopicOption } from "../types";
import { orderedMatches } from "./topic-changes-derive";
import { markHistorical } from "./topic-history-dom";

function tags(option: TopicOption) {
  return [option.ships && "What ships", option.recommended && "Agent recommends"].filter(
    (tag): tag is string => typeof tag === "string",
  );
}

function text(doc: Document, className: string, value: string) {
  const span = doc.createElement("span");
  span.className = className;
  span.textContent = value;
  return span;
}

function historicalOption(doc: Document, option: TopicOption) {
  const row = doc.createElement("div");
  row.className = "topic-option-history";
  row.append(text(doc, "topic-option-label", option.label));
  for (const tag of tags(option)) row.append(text(doc, "topic-option-tag", tag));
  if (option.note) row.append(text(doc, "topic-option-note", option.note));
  return row;
}

// The options from a removed fence remain legible as text without any part or radio controls.
export function historicalOptions(doc: Document, options: readonly TopicOption[]) {
  const section = doc.createElement("section");
  section.append(text(doc, "topic-options-label", "Options"));
  for (const option of options) section.append(historicalOption(doc, option));
  return section;
}

function historyRow(doc: Document, label: string) {
  const row = markHistorical(doc.createElement("div"));
  row.className = "topic-option-previous";
  row.append(text(doc, "topic-change-label", label));
  return row;
}

// Text-only DOM keeps labels and notes safe even inside agent-authored replies.
export function optionsList(
  doc: Document,
  options: readonly TopicOption[],
  selected: number,
  requested: boolean,
  pick: (index: number) => void,
  previous?: readonly TopicOption[],
): HTMLElement {
  const section = doc.createElement("section");
  section.className = "topic-options";
  const title = doc.createElement("div");
  title.className = "topic-options-label";
  title.textContent = "Options";
  const list = doc.createElement("div");
  list.setAttribute("role", "radiogroup");
  list.setAttribute("aria-label", "Options");
  section.append(title, list);
  const pairs = new Map(
    orderedMatches(previous ?? [], options, (a, b) => Number(a.label === b.label), 16_384).map(
      ([a, b]) => [b, a] as const,
    ),
  );
  let previousIndex = 0;
  const removedUntil = (end: number) => {
    if (!previous) return;
    for (; previousIndex < end; previousIndex++) {
      const row = historyRow(doc, "Removed option");
      row.append(historicalOption(doc, previous[previousIndex]!));
      list.append(row);
    }
  };
  options.forEach((option, index) => {
    const match = pairs.get(index);
    if (match !== undefined) removedUntil(match);
    const old = match === undefined ? undefined : previous?.[match];
    if (old) previousIndex++;
    const oldTags = old ? tags(old) : [];
    const currentTags = tags(option);
    const row = doc.createElement("div");
    row.dataset.optionPart = `option:${index + 1}`;
    if (previous && !old) row.append(text(doc, "topic-change-label added", "Added option"));
    if (old) {
      const removedTags = oldTags.filter((tag) => !currentTags.includes(tag));
      const oldNote = old.note !== option.note ? old.note : undefined;
      if (removedTags.length || oldNote) {
        const history = historyRow(doc, "Previously");
        for (const tag of removedTags) history.append(text(doc, "topic-option-tag", tag));
        if (oldNote) history.append(text(doc, "topic-option-note", oldNote));
        row.append(history);
      }
    }
    const button = doc.createElement("button");
    button.type = "button";
    button.className = "topic-option";
    button.setAttribute("role", "radio");
    button.tabIndex = index === (selected < 0 ? 0 : selected) ? 0 : -1;
    button.setAttribute("aria-checked", String(index === selected));
    button.append(text(doc, "topic-option-label", option.label));
    for (const tag of [
      ...currentTags,
      requested && index === selected && "Change requested",
    ].filter(Boolean)) {
      const badge = doc.createElement("span");
      badge.className =
        "topic-option-tag" +
        (tag === "Agent recommends"
          ? " recommended"
          : tag === "Change requested"
            ? " requested"
            : "");
      badge.textContent = String(tag);
      if (old && currentTags.includes(String(tag)) && !oldTags.includes(String(tag))) {
        const added = doc.createElement("ins");
        added.append(badge);
        button.append(added);
      } else button.append(badge);
    }
    if (option.note) {
      const note = doc.createElement(old && option.note !== old.note ? "ins" : "span");
      note.className = "topic-option-note";
      note.textContent = option.note;
      button.append(note);
    }
    button.onclick = (event) => {
      if (!event.shiftKey) pick(index);
    };
    button.onkeydown = (event) => {
      if (event.key === " " || event.key === "Enter") {
        event.preventDefault();
        event.stopPropagation();
        pick(index);
        return;
      }
      if (!["ArrowDown", "ArrowUp", "ArrowLeft", "ArrowRight"].includes(event.key)) return;
      event.preventDefault();
      event.stopPropagation();
      const next =
        (index + (["ArrowDown", "ArrowRight"].includes(event.key) ? 1 : options.length - 1)) %
        options.length;
      const target = list.querySelectorAll<HTMLButtonElement>(".topic-option")[next];
      button.tabIndex = -1;
      if (target) {
        target.tabIndex = 0;
        target.focus();
      }
    };
    row.append(button);
    list.append(row);
  });
  removedUntil(previous?.length ?? 0);
  return section;
}
