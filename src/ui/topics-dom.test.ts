import { test } from "node:test";
import assert from "node:assert/strict";
import { Window } from "happy-dom";
import MarkdownIt from "markdown-it";
import createDOMPurify from "dompurify";
import { sourceLine } from "./markdown-source";
import {
  renderTopicPage,
  renderTopicsNav,
  renderTopicsOverview,
  type TopicsOverview,
} from "./topics-dom";
import { estimateMeasure } from "./map-check";
import { layoutMap } from "./map-derive";
import { topicPlaces, topicsNavRows } from "./topics-derive";
import type { GuideStage } from "../types";

const STAGES: GuideStage[] = [
  {
    id: "edge",
    label: "Edge",
    groups: [
      {
        id: "limits",
        title: "Limits",
        topics: [
          { id: "t1", title: "Limit per key", recorded: "r", body: "b", covers: [{ path: "a" }] },
          {
            id: "t2",
            title: "A <long> title that wraps",
            recorded: "r",
            body: "b",
            flag: "Shared keys",
            covers: [{ path: "a" }],
          },
        ],
      },
      {
        id: "store",
        title: "Store",
        topics: [{ id: "t3", title: "Redis", recorded: "r", body: "b", covers: [{ path: "a" }] }],
      },
    ],
  },
  {
    id: "rollout",
    label: "Rollout",
    groups: [
      {
        id: "flags",
        title: "Flags",
        topics: [{ id: "t4", title: "Switch", recorded: "r", body: "b", covers: [{ path: "a" }] }],
      },
    ],
  },
];

const host = () => new Window().document.createElement("div") as unknown as HTMLElement;

test("the sidebar renders stage headers, group rows and only the current group's topic rows", () => {
  const nav = host();
  renderTopicsNav(nav, topicsNavRows(STAGES, "t2"));
  const text = (sel: string) => [...nav.querySelectorAll(sel)].map((el) => el.textContent?.trim());
  assert.deepEqual(text(".walk-cat"), ["Edge", "Rollout"]);
  assert.deepEqual(
    [...nav.querySelectorAll("[data-group]")].map((el) => (el as HTMLElement).dataset.group),
    ["limits", "store", "flags"],
  );
  assert.deepEqual(text("[data-group] .topics-n"), ["0/2", "0/1", "0/1"]);
  assert.ok(nav.querySelector('[data-group="limits"]')?.classList.contains("current"));
  const topics = [...nav.querySelectorAll<HTMLElement>("[data-topic]")];
  assert.deepEqual(
    topics.map((el) => el.dataset.topic),
    ["t1", "t2"],
  );
  // The full title rides the row for hover; the open topic is marked active.
  assert.equal(topics[1]!.title, "A <long> title that wraps");
  assert.equal(topics[1]!.querySelector(".topics-tt")?.textContent, "A <long> title that wraps");
  assert.ok(topics[1]!.classList.contains("active"));
  assert.ok(!topics[0]!.classList.contains("active"));
});

test("a flagged topic's row carries the flag, and an unflagged one doesn't", () => {
  const nav = host();
  renderTopicsNav(nav, topicsNavRows(STAGES, "t1"));
  assert.ok(nav.querySelector('[data-topic="t2"] .crit'));
  assert.equal(nav.querySelector('[data-topic="t1"] .crit'), null);
});

test("the Overview unfolds no group", () => {
  const nav = host();
  renderTopicsNav(nav, topicsNavRows(STAGES, null));
  assert.equal(nav.querySelectorAll("[data-topic]").length, 0);
  assert.equal(nav.querySelectorAll("[data-group].current").length, 0);
});

test("the topic page shows its bar, concern, title, Recorded, body and the Flagged card below the body", () => {
  const page = host();
  const place = topicPlaces(STAGES)[1]!;
  place.topic.concern = "Behaviour";
  renderTopicPage(page, place, (s) => `<p>${s}</p>`);
  assert.equal(page.querySelector(".file-bar .fb-dir")?.textContent?.trim(), "Edge /");
  assert.equal(page.querySelector(".file-bar .fb-name")?.textContent, "Limits");
  assert.equal(page.querySelector(".topic-concern")?.textContent, "Behaviour");
  assert.equal(page.querySelector("h1")?.textContent, "A <long> title that wraps");
  assert.equal(page.querySelector(".topic-recorded")?.textContent, "Recorded: r");
  const parts = [...page.querySelectorAll(".topic-page > *")].map((el) => el.className);
  assert.deepEqual(parts, [
    "topic-meta",
    "topic-title",
    "topic-recorded",
    "topic-body md",
    "topic-flag",
  ]);
  assert.match(page.querySelector(".topic-flag")?.textContent ?? "", /Flagged\s*Shared keys/);
});

test("a topic without a concern or a flag shows neither", () => {
  const page = host();
  renderTopicPage(page, topicPlaces(STAGES)[0]!, (s) => s);
  assert.equal(page.querySelector(".topic-meta"), null);
  assert.equal(page.querySelector(".topic-flag"), null);
});

const OVERVIEW = {
  title: "Rate limiting",
  facts: ["working", "main"],
  added: 3,
  removed: 1,
  summary: "Adds limits.",
  stale: false,
  way: "start" as const,
};

test("the Overview shows the map, and its narrow list, between the summary and the way in", () => {
  const page = host();
  const links = [{ from: "limits", to: "flags", label: "limits" }];
  const layout = layoutMap(STAGES, links, estimateMeasure())!;
  renderTopicsOverview(page, { ...OVERVIEW, map: { layout, stages: STAGES, links } }, (s) => s);
  const sections = [...page.querySelectorAll(".topics-overview > *")].map((el) => el.className);
  assert.deepEqual(sections, ["go-card", "topics-map", "go-card topics-end"]);
  const map = page.querySelector(".topics-map")!;
  assert.deepEqual(
    [...map.querySelectorAll<HTMLElement>(".map-box")].map((b) => b.dataset.group),
    ["limits", "store", "flags"],
  );
  assert.equal(map.querySelectorAll(".map-link").length, 1);
  assert.equal(map.querySelectorAll(".map-list-row").length, 3);
});

test("the Overview has no map without one", () => {
  const page = host();
  renderTopicsOverview(page, OVERVIEW, (s) => s);
  assert.equal(page.querySelector(".topics-map"), null);
});

// t1 settled in round 2 (the current one), t3 and t4 in round 1.
const SETTLED = {
  round: 2,
  topics: Object.fromEntries(
    ["t1", "t2", "t3", "t4"].map((id) => [
      id,
      { blocks: [], blockLines: [], lines: 1, coverHash: `H${id}` },
    ]),
  ),
  settledTopics: {
    t1: { hash: "Ht1", round: 2 },
    t3: { hash: "Ht3", round: 1 },
    t4: { hash: "Ht4", round: 1 },
  },
};

test("each group shows done out of this round's topics and its mark; a topic's mark is a button", () => {
  const nav = host();
  renderTopicsNav(nav, topicsNavRows(STAGES, "t2", SETTLED));
  const text = (sel: string) => [...nav.querySelectorAll(sel)].map((el) => el.textContent?.trim());
  // Store's and Flags' one topic each was settled in round 1: nothing is left in this round's count.
  assert.deepEqual(text("[data-group] .topics-n"), ["1/2"]);
  assert.ok(nav.querySelector('[data-group="limits"] .st.pending'));
  assert.ok(nav.querySelector('[data-group="store"] .st.approved'));
  const t1 = nav.querySelector('[data-topic="t1"] button[data-mark="t1"]');
  assert.equal(t1?.getAttribute("aria-label"), "Reset to do");
  assert.ok(t1?.querySelector(".st.approved"));
  const t2 = nav.querySelector('[data-topic="t2"] button[data-mark="t2"]');
  assert.equal(t2?.getAttribute("aria-label"), "Settle topic");
  assert.ok(t2?.querySelector(".st.pending"));
});

test("topics settled in an earlier round fold into one closed row under the group", () => {
  const nav = host();
  renderTopicsNav(nav, topicsNavRows(STAGES, "t3", SETTLED));
  const fold = nav.querySelector<HTMLElement>("[data-earlier]");
  assert.equal(fold?.dataset.earlier, "store");
  assert.equal(fold?.textContent?.trim(), "1 settled in round 1");
  assert.equal(fold?.getAttribute("aria-expanded"), "true", "the open topic is in it");
  const closed = host();
  renderTopicsNav(closed, topicsNavRows(STAGES, "t2", { ...SETTLED, round: 3 }));
  assert.equal(closed.querySelector("[data-earlier]")?.getAttribute("aria-expanded"), "false");
  assert.deepEqual(
    [...closed.querySelectorAll<HTMLElement>("[data-topic]")].map((el) => el.dataset.topic),
    ["t2"],
    "t1, from round 2, is folded away in round 3",
  );
});

test("the bar offers Settle Topic on a topic to do, and Settled with Reset once settled", () => {
  const page = host();
  const place = topicPlaces(STAGES)[0]!;
  renderTopicPage(page, place, (s) => s, { settled: false });
  const settle = page.querySelector('.file-bar [data-act="settle"]');
  assert.match(settle?.textContent ?? "", /Settle Topic/);
  assert.equal(page.querySelector('.file-bar [data-act="reset"]'), null);
  renderTopicPage(page, place, (s) => s, { settled: true });
  assert.equal(page.querySelector('.file-bar [data-act="settle"]'), null);
  assert.equal(page.querySelector(".file-bar .fb-state")?.textContent, "Settled");
  assert.equal(page.querySelector('.file-bar [data-act="reset"]')?.textContent, "Reset");
});

test("a reopened topic names what changed above its title", () => {
  const page = host();
  const place = topicPlaces(STAGES)[0]!;
  for (const [changed, label] of [
    ["text", "Topic text changed"],
    ["code", "Covered code changed"],
    ["both", "Topic text and covered code changed"],
    [true, "Topic changed"],
  ] as const) {
    renderTopicPage(page, place, (s) => s, { settled: false, changed });
    assert.equal(page.querySelector(".topic-meta .topic-changed")?.textContent, label);
  }
  renderTopicPage(page, place, (s) => s, { settled: false });
  assert.equal(page.querySelector(".topic-changed"), null);
});

test("the Overview's way in reads Start, Continue, or Send once every topic is settled", () => {
  const overview = (way: TopicsOverview["way"]) => {
    const page = host();
    renderTopicsOverview(
      page,
      {
        title: "T",
        facts: ["repo", "round 2"],
        added: 1,
        removed: 0,
        summary: "s",
        stale: false,
        way,
      },
      (s) => s,
    );
    return page;
  };
  assert.match(
    overview("start").querySelector('[data-act="start"]')?.textContent ?? "",
    /Start Review/,
  );
  assert.match(
    overview("continue").querySelector('[data-act="start"]')?.textContent ?? "",
    /Continue Review/,
  );
  const done = overview("send");
  assert.equal(done.querySelector(".topics-all")?.textContent, "Every topic is settled.");
  assert.match(done.querySelector('[data-act="start"]')?.textContent ?? "", /Send Review/);
  assert.match(done.querySelector(".go-sub")?.textContent ?? "", /round 2/);
});

test("coverage evidence shares the topic page with sign-off controls and the body renderer", () => {
  const page = host();
  renderTopicPage(
    page,
    topicPlaces(STAGES)[1]!,
    (s) => `<p>${s}</p>`,
    { settled: false },
    {
      share: '<span class="topic-share">6.7%</span>',
      points: '<details class="topic-points"><summary>Points to</summary></details>',
    },
  );
  const bar = page.querySelector(".topics-bar")!;
  assert.ok(bar.querySelector(".topic-share"));
  assert.ok(bar.querySelector('[data-act="settle"]'));
  // The share sits at the bar's right end, just left of the actions group: the blockers chip is
  // prepended into that group at run time, so the share never lands between the chip and the button.
  assert.deepEqual(
    [...bar.children].map((c) => c.className),
    ["fb-path", "fb-grow", "topic-share", "fb-actions"],
  );
  assert.equal(page.querySelector(".topic-page")?.lastElementChild?.className, "topic-points");
  assert.match(page.querySelector(".topic-body")?.textContent ?? "", /b/);
});

test("a topic whose diagram cannot be drawn is still settled, and its redraw keeps the source shown", async () => {
  // No diagrams bundle is served under test, so the page's own load fails, as an invalid
  // diagram's drawing does: the source is shown in its place.
  const window = new Window();
  const page = window.document.createElement("div") as unknown as HTMLElement;
  const renderer = new MarkdownIt({ html: false }).use(sourceLine);
  const purify = createDOMPurify(window as never);
  const md = (s: string) => purify.sanitize(`<div>${renderer.render(s)}</div>`);
  const first = topicPlaces(STAGES)[0]!;
  const body = "Why.\n\n```mermaid\nflowchart LR\nA --> --> B\n```\n";
  const place = { ...first, topic: { ...first.topic, body } };
  const shown = async () => {
    const until = Date.now() + 2000;
    while (!page.querySelector(".topic-diagram-notice") && Date.now() < until)
      await new Promise((resolve) => setTimeout(resolve, 5));
  };
  renderTopicPage(page, place, md, { settled: false });
  await shown();
  assert.match(
    page.querySelector(".topic-diagram-notice")?.textContent ?? "",
    /could not be drawn/,
  );
  assert.ok(page.querySelector('.file-bar [data-act="settle"]'), "it can still be settled");
  renderTopicPage(page, place, md, { settled: true });
  await shown();
  assert.equal(page.querySelector(".file-bar .fb-state")?.textContent, "Settled");
  assert.equal(
    page.querySelector(".topic-diagram pre code")?.textContent,
    "flowchart LR\nA --> --> B\n",
  );
});

test("a settled topic can still show inline title and body changes from the sent round", () => {
  const page = host();
  const renderer = new MarkdownIt({ html: false }).use(sourceLine);
  const purify = createDOMPurify(page.ownerDocument.defaultView as never);
  const md = (s: string) => purify.sanitize(`<div>${renderer.render(s)}</div>`);
  const place = topicPlaces(STAGES)[0]!;
  const previous = {
    round: 1,
    title: "Retry once",
    body: "Keep the draft. Retry once when the desk reconnects.\n\nClosing the tab ends recovery.",
  };
  place.topic = {
    ...place.topic,
    title: "Retry twice",
    body: "Keep the draft. Retry twice when the desk reconnects.\n\nOffer Retry.\n\nClosing the tab ends recovery.",
  };
  renderTopicPage(page, place, md, { settled: true, previous });
  assert.equal(
    page.querySelector(".topic-sent-changes")?.textContent,
    "Topic text changed since round 1",
  );
  assert.equal(page.querySelector("h1 del")?.textContent, "once");
  assert.equal(page.querySelector("h1 ins")?.textContent, "twice");
  assert.equal(page.querySelector(".topic-body del")?.textContent, "once");
  assert.equal(page.querySelector(".topic-body ins")?.textContent, "twice");
  assert.equal(page.querySelector(".topic-body p[data-topic-added]")?.textContent, "Offer Retry.");
  assert.match(
    page.querySelector('.topic-body p[data-line="5"]')?.textContent ?? "",
    /^Closing the tab ends recovery\.$/,
  );
  assert.equal(page.textContent?.match(/Closing the tab/g)?.length, 1);
});

test("code-only changes, exact returns to sent wording and topics without a baseline use ordinary text", () => {
  const place = topicPlaces(STAGES)[0]!;
  const page = host();
  for (const stand of [
    { settled: false },
    { settled: false, previous: { ...place.topic, round: 2 }, changed: "code" as const },
    { settled: false, previous: { ...place.topic, round: 2 }, changed: "text" as const },
  ]) {
    renderTopicPage(page, place, (s) => `<p>${s}</p>`, stand);
    assert.equal(page.querySelector(".topic-title")?.textContent, place.topic.title);
    assert.equal(page.querySelector(".topic-sent-changes, ins, del, [data-topic-history]"), null);
    if (stand.changed === "code")
      assert.equal(page.querySelector(".topic-changed")?.textContent, "Covered code changed");
  }
});

test("both readings retain authored punctuation and spacing across inline runs", () => {
  const place = topicPlaces(STAGES)[0]!;
  const before = "Café:\t retry “once.”\nNext.";
  const after = "Café:  retry “twice!”\nNext.";
  const page = host();
  renderTopicPage(page, { ...place, topic: { ...place.topic, title: after } }, (s) => s, {
    settled: false,
    previous: { title: before, body: place.topic.body, round: 1 },
  });
  const title = page.querySelector(".topic-title")!;
  const reading = (omit: string) =>
    [...title.childNodes]
      .filter((node) => node.nodeName !== omit)
      .map((node) => node.textContent)
      .join("");
  assert.equal(reading("INS"), before);
  assert.equal(reading("DEL"), after);
  assert.deepEqual(
    [...title.querySelectorAll("del")].map((el) => el.textContent),
    ["\t", "once."],
  );
  assert.deepEqual(
    [...title.querySelectorAll("ins")].map((el) => el.textContent),
    [" ", "twice!"],
  );
});
