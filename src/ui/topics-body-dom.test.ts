import { test } from "node:test";
import assert from "node:assert/strict";
import { Window } from "happy-dom";
import MarkdownIt from "markdown-it";
import footnote from "markdown-it-footnote";
import createDOMPurify from "dompurify";
import { sourceLine } from "./markdown-source";
import { diagramFit, diagramLoader, renderTopicBody } from "./topics-body-dom";
import { markParts, underPart } from "./topicthreads-dom";

function fixture() {
  const window = new Window();
  const host = window.document.createElement("div") as unknown as HTMLElement;
  const renderer = new MarkdownIt({ html: false }).use(footnote).use(sourceLine);
  const purify = createDOMPurify(window as never);
  return { host, md: (s: string) => purify.sanitize(`<div>${renderer.render(s)}</div>`) };
}

test("a sanitised Mermaid fence becomes a placeholder with its source line", async () => {
  const { host, md } = fixture();
  const seen: string[] = [];
  let finish!: (value: { renderDiagram: (source: string) => HTMLElement }) => void;
  const loading = new Promise<{ renderDiagram: (source: string) => HTMLElement }>((resolve) => {
    finish = resolve;
  });
  const body =
    'Before\n\n```mermaid\nflowchart LR\nA["<img src=x onerror=alert(1)>"] --> B\n```\nAfter';
  const done = renderTopicBody(
    host,
    body,
    (s) => {
      seen.push(s);
      return md(s);
    },
    () => loading,
  );
  assert.deepEqual(seen, [body]);
  assert.match(host.querySelector(".topic-diagram")!.textContent!, /Loading diagram/);
  assert.equal((host.querySelector(".topic-diagram") as HTMLElement).dataset.line, "3");
  assert.equal(host.querySelector("img"), null);
  finish({
    renderDiagram: () => {
      const diagram = host.ownerDocument.createElement("div");
      diagram.textContent = "Drawn";
      return diagram;
    },
  });
  await done;
  assert.match(host.textContent!, /Drawn/);
});

test("reference links and footnotes resolve across a diagram in one markdown document", async () => {
  const { host, md } = fixture();
  await renderTopicBody(
    host,
    "[Read more][ref] and a note[^one].\n\n```mermaid\nA --> B\n```\n\nAnother note[^two].\n\n[ref]: https://example.com/reference\n[^one]: First note\n[^two]: Second note",
    md,
    async () => {
      throw new Error("network");
    },
  );
  assert.equal(
    host.querySelector('a[href="https://example.com/reference"]')?.textContent,
    "Read more",
  );
  assert.equal(host.querySelectorAll(".footnotes li").length, 2);
  const ids = [...host.querySelectorAll("[id]")].map((el) => el.id);
  assert.equal(new Set(ids).size, ids.length);
});

test("a load failure preserves source as code and leaves following prose usable", async () => {
  const { host, md } = fixture();
  await renderTopicBody(host, "```mermaid\n<bad>\n```\nAfter", md, async () => {
    throw new Error("network");
  });
  assert.equal(host.querySelector("pre code")!.textContent, "<bad>\n");
  assert.match(host.textContent!, /Diagram could not be drawn/);
  assert.match(host.textContent!, /After/);
  assert.equal(host.querySelector("bad"), null);
});

test("a failed bundle import retries on the next load and caches success", async () => {
  let attempts = 0;
  const diagrams = { renderDiagram: () => fixture().host };
  const load = diagramLoader(async () => {
    if (++attempts === 1) throw new Error("network");
    return diagrams;
  });
  const failed = load();
  assert.equal(load(), failed);
  await assert.rejects(failed, /network/);
  assert.equal(await load(), diagrams);
  assert.equal(await load(), diagrams);
  assert.equal(attempts, 2);
});

test("a lines fence becomes the block's place, with its source line and no code of its own", async () => {
  const { host, md } = fixture();
  await renderTopicBody(host, "Why.\n\n```lines\nsrc/a.ts:1-4\n```\n", md, () => {
    throw new Error("no diagram to load");
  });
  const place = host.querySelector<HTMLElement>(".topic-lines")!;
  assert.equal(place.dataset.line, "3");
  assert.equal(place.textContent, "");
  assert.equal(host.querySelector("pre"), null);
});

test("a drawing up to a third wider than its column is scaled to it; a wider one scrolls as drawn", async () => {
  // The topic's column is 656 px; a third over it is 874.67 px.
  const fitOf = async (drawn: number) => {
    const { host, md } = fixture();
    await renderTopicBody(host, "```mermaid\nflowchart LR\nA --> B\n```", md, async () => ({
      renderDiagram: (_source, doc) => {
        const wrap = doc.createElement("div");
        Object.defineProperty(wrap, "clientWidth", { value: 656 });
        wrap.innerHTML = `<svg class="pele" viewBox="0 0 ${drawn} 64" width="${drawn}" height="64"></svg>`;
        return wrap;
      },
    }));
    return (host.querySelector(".topic-diagram") as HTMLElement).dataset.fit;
  };
  assert.equal(await fitOf(600), "drawn");
  assert.equal(await fitOf(656), "drawn");
  assert.equal(await fitOf(697), "scaled");
  assert.equal(await fitOf(874), "scaled");
  assert.equal(await fitOf(875), "scrolled");
  assert.equal(await fitOf(1400), "scrolled");
});

test("a diagram whose column is not laid out yet, or that could not be drawn, stays as drawn", () => {
  assert.equal(diagramFit(697, 0), "drawn");
  assert.equal(diagramFit(0, 656), "drawn");
});

test("a diagram is drawn at the text size of the body around it", async () => {
  const { host, md } = fixture();
  host.ownerDocument.body.append(host);
  host.style.fontSize = "12px";
  const sizes: Array<number | undefined> = [];
  await renderTopicBody(host, "```mermaid\nflowchart LR\nA --> B\n```", md, async () => ({
    renderDiagram: (_source, doc, fontSize) => {
      sizes.push(fontSize);
      return doc.createElement("div");
    },
  }));
  assert.deepEqual(sizes, [12]);
});

test("structured history is sanitized and inert while current block addresses and links keep working", async () => {
  const { host } = fixture();
  const window = host.ownerDocument.defaultView!;
  const renderer = new MarkdownIt({ html: false }).use(sourceLine);
  const purify = createDOMPurify(window as never);
  const md = (s: string) => purify.sanitize(`<div>${renderer.render(s)}</div>`);
  const previous = [
    "Retry **once** and [read more][read].",
    "",
    "```lines",
    "private.ts:4-8",
    "```",
    "",
    "> [Old link](https://example.com/old) <img src=x onerror=alert(1)>",
    "",
    "[read]: https://example.com/current",
  ].join("\n");
  const body = [
    "Retry **twice** and [read more][read].",
    "",
    "```lines",
    "public.ts:1-2",
    "```",
    "",
    "New block.",
    "",
    "[read]: https://example.com/current",
  ].join("\n");
  host.className = "topic-body";
  host.ownerDocument.body.append(host);
  await renderTopicBody(host, body, md, undefined, previous);
  assert.equal(host.querySelector("strong del")?.textContent, "once");
  assert.equal(host.querySelector("strong ins")?.textContent, "twice");
  assert.equal(host.querySelectorAll('a[href="https://example.com/current"]').length, 1);
  const history = [...host.querySelectorAll(".topic-removed-block")];
  assert.equal(history.length, 2);
  assert.match(history[0]?.querySelector("pre")?.textContent ?? "", /private\.ts:4-8/);
  assert.equal(history[1]?.querySelector("a")?.getAttribute("href"), null);
  assert.match(history[1]?.textContent ?? "", /Old link <img src=x onerror=alert\(1\)>/);
  assert.equal(host.querySelector("img, [data-topic-history] [data-line]"), null);
  const parts = markParts(
    host.parentElement!,
    ["body:1", "body:3", "body:7"],
    "body:7",
    new Set(["body:7"]),
  );
  assert.equal(parts.get("body:3")?.querySelector(".topic-lines")?.getAttribute("data-line"), "3");
  const comment = underPart(parts.get("body:7")!);
  comment.textContent = "Existing discussion";
  assert.equal(comment.previousElementSibling?.querySelector("p")?.textContent, "New block.");
  const clicks: string[] = [];
  host.addEventListener("click", (event) => {
    clicks.push(
      (event.target as HTMLElement).closest<HTMLElement>("[data-part]")?.dataset.part ?? "",
    );
  });
  const click = (el: Element) =>
    el.dispatchEvent(
      new window.MouseEvent("click", { bubbles: true, cancelable: true, shiftKey: true }),
    );
  assert.equal(click(host.querySelector("strong del")!), false);
  assert.equal(click(history[1]!.querySelector("a")!), false);
  click(host.querySelector("strong ins")!);
  assert.deepEqual(clicks, ["body:1"]);
});

test("an oversized prose edit falls back to labelled whole blocks", async () => {
  const { host } = fixture();
  const renderer = new MarkdownIt().use(sourceLine);
  const previous = "old ".repeat(2500).trim();
  const body = "new ".repeat(2500).trim();
  await renderTopicBody(host, body, (s) => renderer.render(s), undefined, previous);
  assert.equal(host.querySelector(".topic-removed-block p")?.textContent, previous);
  assert.equal(host.querySelector("p[data-topic-added]")?.textContent, body);
  assert.deepEqual(
    [...host.querySelectorAll(".topic-change-label")].map((el) => el.textContent),
    ["Removed", "Added"],
  );
  assert.equal(host.querySelector("ins, del"), null);
});

test("word edits across emphasis boundaries keep one copy of common text and preserve both readings", async () => {
  for (const [before, after, expectedEmphasis] of [
    [
      "Before continuing, retry once and [keep the draft](/draft).",
      "Before continuing, retry **twice** and [keep the draft](/draft).",
      "twice",
    ],
    ["**Once** and _wait_.", "Twice and _wait_.", undefined],
    ["Retry **once and pause**.", "Retry _twice_ and **pause**.", "pause"],
  ] as const) {
    const { host, md } = fixture();
    await renderTopicBody(host, after, md, undefined, before);
    const p = host.querySelector("p[data-line='1']")!;
    const reading = (root: Element, omit: string) => {
      const copy = root.cloneNode(true) as HTMLElement;
      copy.querySelectorAll(omit).forEach((el) => el.remove());
      return copy.textContent ?? "";
    };
    const original = host.ownerDocument.createElement("div");
    original.innerHTML = md(before);
    const current = host.ownerDocument.createElement("div");
    current.innerHTML = md(after);
    assert.equal(reading(p, "ins"), original.querySelector("p")?.textContent);
    assert.equal(reading(p, "del"), current.querySelector("p")?.textContent);
    assert.equal(host.querySelector(".topic-removed-block"), null);
    assert.equal(reading(p, "del").includes("once"), false);
    if (expectedEmphasis)
      assert.equal(reading(p.querySelector("strong")!, "del"), expectedEmphasis);
    if (after.includes("/draft")) {
      assert.equal(host.querySelectorAll('a[href="/draft"]').length, 1);
      assert.equal(host.querySelector("strong ins")?.textContent, "twice");
      assert.equal(host.querySelector("del")?.textContent, "once");
    }
  }
});

test("edited direct and reference link destinations are readable without duplicating prose", async () => {
  const { host, md } = fixture();
  const before = "See [the policy](/v1) and [the plan][plan].\n\n[plan]: /prior";
  const after = "See [the policy](/v2) and [the plan][plan].\n\n[plan]: /next";
  await renderTopicBody(host, after, md, undefined, before);
  assert.equal(host.querySelectorAll("p").length, 1);
  assert.deepEqual(
    [...host.querySelectorAll("a")].map((a) => a.getAttribute("href")),
    ["/v2", "/next"],
  );
  assert.deepEqual(
    [...host.querySelectorAll("del")].map((el) => el.textContent),
    ["/v1", "/prior"],
  );
  assert.deepEqual(
    [...host.querySelectorAll("ins")].map((el) => el.textContent),
    ["/v2", "/next"],
  );
  assert.equal(host.querySelector("a del, [data-topic-history] a"), null);
});

test("identically rendered Markdown exposes its source-only changes", async () => {
  const { host, md } = fixture();
  await renderTopicBody(host, "Ship __fast__ today.", md, undefined, "Ship **fast** today.");
  assert.equal(host.querySelector("p strong")?.textContent, "fast");
  assert.equal(host.querySelectorAll("p").length, 1);
  assert.equal(host.querySelector("details summary")?.textContent, "Markdown source changes");
  const source = host.querySelector("details pre")!;
  const reading = (omit: string) => {
    const copy = source.cloneNode(true) as HTMLElement;
    copy.querySelectorAll(omit).forEach((el) => el.remove());
    return copy.textContent;
  };
  assert.equal(reading("ins"), "Ship **fast** today.");
  assert.equal(reading("del"), "Ship __fast__ today.");
});

test("a syntax-only edit gets its own source excerpt beside a separate visible edit", async () => {
  const { host, md } = fixture();
  await renderTopicBody(
    host,
    "Ship __fast__ today.\n\nRetry twice.",
    md,
    undefined,
    "Ship **fast** today.\n\nRetry once.",
  );
  assert.equal(host.querySelector("p del")?.textContent, "once");
  const source = host.querySelector("details pre")!;
  assert.match(source.textContent ?? "", /fast/);
  assert.doesNotMatch(source.textContent ?? "", /Retry/);
  assert.equal(host.querySelectorAll("details pre").length, 1);
});

test("an unchanged footnote stays live beside a changed word", async () => {
  const { host, md } = fixture();
  const before = "Before continuing, retry once.[^n]\n\n[^n]: Policy note.";
  await renderTopicBody(host, before.replace("once", "twice"), md, undefined, before);
  assert.equal(host.querySelectorAll("sup a").length, 1);
  assert.equal(host.querySelector("p del")?.textContent, "once");
  assert.equal(host.querySelector("p ins")?.textContent, "twice");
});

test("source changes include the reference definitions before the first paragraph", async () => {
  const { host, md } = fixture();
  await renderTopicBody(
    host,
    "[ref]: /next\n\nShip __fast__ today.",
    md,
    undefined,
    "[ref]: /prior\n\nShip **fast** today.",
  );
  const source = host.querySelector("details")!;
  assert.match(source.textContent ?? "", /prior/);
  assert.match(source.textContent ?? "", /next/);
  assert.match(source.textContent ?? "", /fast/);
});

test("a changed link title and destination are both readable next to the live link", async () => {
  const { host, md } = fixture();
  await renderTopicBody(
    host,
    'See [plan](/new "New plan").',
    md,
    undefined,
    'See [plan](/old "Old plan").',
  );
  assert.equal(host.querySelectorAll("p").length, 1);
  assert.equal(host.querySelector("a")?.getAttribute("href"), "/new");
  assert.deepEqual([...host.querySelectorAll("del")].map((el) => el.textContent).sort(), [
    "/old",
    "Old plan",
  ]);
  assert.deepEqual([...host.querySelectorAll("ins")].map((el) => el.textContent).sort(), [
    "/new",
    "New plan",
  ]);
});

test("option source edits are readable when the displayed choices are identical", async () => {
  const { host, md } = fixture();
  const body = (options: string) => ["Choose one.", "", "```options", options, "```"].join("\n");
  const a = '[{"label":"A"},{"label":"B"}]';
  for (const b of [
    '[{"label":"A","recommended":false},{"label":"B"}]',
    '[{"label": "A"}, {"label": "B"}]',
  ]) {
    await renderTopicBody(host, body(b), md, undefined, body(a));
    const excerpt = host.querySelector("details pre");
    assert.ok(excerpt);
    for (const [omit, expected] of [
      ["ins", a],
      ["del", b],
    ] as const) {
      const copy = excerpt.cloneNode(true) as HTMLElement;
      copy.querySelectorAll(omit).forEach((node) => node.remove());
      assert.equal(copy.textContent, ["```options", expected, "```"].join("\n"));
    }
  }
});

test("editing linked words keeps their common text once and the current link actionable", async () => {
  const { host, md } = fixture();
  const before = 'Read [![Verified owner](/seal.png) the old policy](/v1 "Former title") today.';
  const after =
    'Read [![Verified owner](/seal.png) the **new** policy](/v2 "Current title") today.';
  await renderTopicBody(host, after, md, undefined, before);
  const p = host.querySelector("p[data-line='1']")!;
  assert.equal(host.querySelectorAll("p").length, 1);
  const link = p.querySelector("a")!;
  assert.equal(link.getAttribute("href"), "/v2");
  assert.equal(link.getAttribute("aria-label"), "Verified owner the new policy");
  assert.equal(link.querySelector("del")?.textContent, "old");
  assert.equal(link.querySelector("strong ins")?.textContent, "new");
  assert.deepEqual(
    [...p.querySelectorAll(".topic-link-change del")].map((el) => el.textContent),
    ["/v1", "Former title"],
  );
  const reading = (omit: string) => {
    const copy = p.cloneNode(true) as Element;
    copy.querySelectorAll(`.topic-link-change, ${omit}`).forEach((el) => el.remove());
    return copy.textContent;
  };
  assert.equal(reading("ins"), "Read  the old policy today.");
  assert.equal(reading("del"), "Read  the new policy today.");
  let clicks = 0;
  link.addEventListener("click", () => clicks++);
  const mouse = host.ownerDocument.defaultView!.MouseEvent;
  link.querySelector("del")!.dispatchEvent(new mouse("click", { bubbles: true, cancelable: true }));
  assert.equal(clicks, 0);
  link.querySelector("ins")!.dispatchEvent(new mouse("click", { bubbles: true, cancelable: true }));
  assert.equal(clicks, 1);
});
