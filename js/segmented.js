// Big "segmented" buttons in place of the menu's drop-down lists: one tap
// instead of open-list-then-aim, easy with gloves. The <select> stays the
// source of truth (the app reads and writes it); the buttons only mirror it.
const SELECTS = [
  { id: "promptLang", cols: 2 },
  { id: "startMode", cols: 2 },
  { id: "baseMap", cols: 1 },
];

export function enhanceSegmented(select, cols = 2) {
  if (!select || select.dataset.segmented) return null;
  select.dataset.segmented = "1";
  const group = document.createElement("div");
  group.className = "seg";
  group.style.setProperty("--seg-cols", String(cols));
  group.setAttribute("role", "radiogroup");
  const label = document.querySelector(`label[for="${select.id}"]`);
  if (label?.id) group.setAttribute("aria-labelledby", label.id);
  else if (label) group.setAttribute("aria-label", label.textContent.trim());
  const buttons = [...select.options].map((o) => {
    const b = document.createElement("button");
    b.type = "button";
    b.className = "segbtn";
    b.dataset.value = o.value;
    b.setAttribute("role", "radio");
    b.textContent = o.textContent;
    b.addEventListener("click", () => {
      if (select.value !== o.value) {
        select.value = o.value;
        select.dispatchEvent(new Event("change", { bubbles: true }));
      }
      sync(); // the app may refuse the change and put the old value back
    });
    return b;
  });
  group.append(...buttons);
  function sync() {
    for (const b of buttons) {
      const on = b.dataset.value === select.value;
      b.setAttribute("aria-checked", String(on));
      b.classList.toggle("on", on);
    }
  }
  select.classList.add("seg-source");
  select.insertAdjacentElement("afterend", group);
  select.addEventListener("change", sync);
  sync();
  return { sync };
}

const syncs = SELECTS.map(({ id, cols }) =>
  enhanceSegmented(document.getElementById(id), cols),
).filter(Boolean);
// The app sets some values from code (restored settings, a ride started from
// elsewhere): look again whenever the menu is opened or touched.
const sidebar = document.getElementById("sidebar");
if (sidebar) {
  const all = () => syncs.forEach((s) => s.sync());
  new MutationObserver(all).observe(sidebar, {
    attributes: true,
    attributeFilter: ["class"],
  });
  sidebar.addEventListener("pointerdown", all, true);
}
