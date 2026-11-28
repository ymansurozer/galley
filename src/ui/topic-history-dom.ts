// Historical text stays readable while clicks and gestures stop before reaching live topic parts.
export function markHistorical(el: HTMLElement) {
  el.dataset.topicHistory = "";
  // Prevent a historical click from ever reaching a surrounding current part (including shift
  // click and nested delegation). Leave the text in the accessibility tree.
  for (const name of [
    "pointerdown",
    "mousedown",
    "click",
    "auxclick",
    "contextmenu",
    "dragstart",
  ] as const)
    el.addEventListener(name, (event) => {
      event.preventDefault();
      event.stopPropagation();
    });
  return el;
}
