import { test } from "node:test";
import assert from "node:assert/strict";
import { Window } from "happy-dom";
import { optionsList } from "./topics-options-dom";
import { markParts, underPart } from "./topicthreads-dom";
test("options render safe labels, tags, selection, notes and commentable parts", () => {
  const doc = new Window().document as unknown as Document;
  const picked: number[] = [];
  const host = doc.createElement("div");
  host.append(
    optionsList(
      doc,
      [
        { label: "What exists", ships: true },
        { label: "<img src=x onerror=alert(1)>", recommended: true, note: "A note" },
      ],
      1,
      true,
      (i) => picked.push(i),
    ),
  );
  assert.equal(host.querySelectorAll('[role="radio"]').length, 2);
  assert.equal(host.querySelectorAll("img").length, 0);
  assert.match(host.textContent!, /What ships/);
  assert.match(host.textContent!, /Agent recommends/);
  assert.match(host.textContent!, /Change requested/);
  assert.match(host.textContent!, /A note/);
  assert.equal(host.querySelector('[aria-checked="true"]')?.textContent?.startsWith("<img"), true);
  const marked = markParts(host, ["option:1", "option:2"], "option:2", new Set());
  assert.equal(marked.size, 2);
  underPart(marked.get("option:2")!).textContent = "Thread here";
  (host.querySelector('[role="radio"]') as HTMLButtonElement).click();
  assert.deepEqual(picked, [0]);
});

test("arrows only move option focus; Space and Enter pick", () => {
  const doc = new Window().document as unknown as Document;
  const press = (key: string) =>
    new doc.defaultView!.KeyboardEvent("keydown", { key, bubbles: true });
  const picked: number[] = [];
  const list = optionsList(doc, [{ label: "A", ships: true }, { label: "B" }], 0, false, (i) =>
    picked.push(i),
  );
  doc.body.append(list);
  const buttons = list.querySelectorAll<HTMLButtonElement>(".topic-option");
  buttons[0]!.focus();
  buttons[0]!.dispatchEvent(press("ArrowDown"));
  assert.equal(doc.activeElement, buttons[1]);
  assert.deepEqual(picked, []);
  buttons[1]!.dispatchEvent(press(" "));
  buttons[1]!.dispatchEvent(press("Enter"));
  assert.deepEqual(picked, [1, 1]);
});

test("option history shows both authored choices and leaves current option parts active", () => {
  const doc = new Window().document as unknown as Document;
  const picked: number[] = [];
  const list = optionsList(
    doc,
    [
      { label: "A", note: "Still the same note" },
      { label: "B", ships: true, recommended: true, note: "New note" },
      { label: "D" },
    ],
    1,
    false,
    (i) => picked.push(i),
    [
      { label: "A", ships: true, recommended: true, note: "Still the same note" },
      { label: "C", note: "<b>Literal old note</b>" },
      { label: "B", note: "Old note" },
    ],
  );
  doc.body.append(list);
  const a = list.querySelector('[data-option-part="option:1"]')!;
  assert.match(
    a.querySelector("[data-topic-history]")?.textContent ?? "",
    /Previously.*What ships.*Agent recommends/,
  );
  assert.equal(a.textContent?.match(/Still the same note/g)?.length, 1);
  const b = list.querySelector('[data-option-part="option:2"]')!;
  assert.deepEqual(
    [...b.querySelectorAll("button ins")].map((el) => el.textContent),
    ["What ships", "Agent recommends", "New note"],
  );
  assert.match(b.querySelector("[data-topic-history]")?.textContent ?? "", /Old note/);
  const removed = [...list.querySelectorAll("[data-topic-history]")].find((el) =>
    el.textContent?.includes("Removed option"),
  )!;
  assert.match(removed.textContent ?? "", /C.*<b>Literal old note<\/b>/);
  assert.equal(removed.querySelector("button, b, [data-option-part]"), null);
  assert.match(
    list.querySelector('[data-option-part="option:3"]')?.textContent ?? "",
    /Added option.*D/,
  );
  const marked = markParts(list, ["option:1", "option:2", "option:3"], "option:2", new Set());
  assert.equal(marked.size, 3);
  let bubbled = false;
  list.addEventListener("click", () => (bubbled = true));
  (a.querySelector("[data-topic-history] .topic-option-tag") as HTMLElement).click();
  (removed.querySelector(".topic-option-label") as HTMLElement).click();
  assert.equal(bubbled, false);
  assert.deepEqual(picked, []);
  (b.querySelector("button") as HTMLButtonElement).click();
  assert.deepEqual(picked, [1]);
});
