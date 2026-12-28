  // ---- the old way: working Onshape's dialogs and menus with real input (part of page.js) ----
  // This breaks the project's first rule and is on its way out. Each act.* here is replaced by a call of
  // Onshape's own function once that has been tried live. When none is left, delete this file, uiEntry in
  // page.js, and input() with the __osbInput binding on the Rust side. Do not add to it.
  // Real keyboard and mouse input, performed by vibeCAD. It only answers while a tool runs.
  const pending = new Map();
  let inputs = 0;
  const input = (...steps) => new Promise((yes, no) => {
    const id = ++inputs;
    pending.set(id, { yes, no });
    window.__osbInput(JSON.stringify({ id, steps }));
    setTimeout(() => { if (pending.delete(id)) no(new Stop("BRIDGE_ERROR", "vibeCAD did not perform the input")); }, 8000);
  });

  const press = (key, mods = 0) => input({ k: "key", key, mods });

  /// Clicks the middle of an element, after checking that nothing covers it.
  async function click(e, { count = 1, button = "left", what = "a control" } = {}) {
    if (!visible(e)) stop("BRIDGE_ERROR", `${what} is not on screen`);
    e.scrollIntoView({ block: "nearest" });
    const spot = () => {
      const b = e.getBoundingClientRect();
      for (const [fx, fy] of [[0.5, 0.5], [0.25, 0.5], [0.75, 0.5], [0.5, 0.25]]) {
        const x = b.x + b.width * fx, y = b.y + b.height * fy, top = document.elementFromPoint(x, y);
        if (top && (e.contains(top) || top.contains(e))) return { x, y };
      }
      return null;
    };
    const at = await until(spot, 1500);
    if (!at) stop("BRIDGE_ERROR", `${what} is covered by something else. Is the window too small?`);
    await input({ k: "click", ...at, count, button });
  }

  async function choose(item) {
    const find = () => [...document.querySelectorAll(".context-menu-item")].filter((x) => visible(x) && x.innerText.trim().replace(/…$/, "") === item);
    const found = await until(() => (find().length ? find() : null), 2000);
    if (found?.length !== 1 || found[0].matches(".disabled, .context-menu-disabled")) { await press("Escape"); stop("UNSUPPORTED", `Onshape does not offer "${item}" here`); }
    const b = found[0].getBoundingClientRect(), top = document.elementFromPoint(b.x + b.width / 2, b.y + b.height / 2);
    if (top && found[0].contains(top)) return click(found[0], { what: item });
    // In a small window the menu runs off the edge, so walk to the item with the keyboard.
    for (let i = 0; i < 40; i++) {
      await press("ArrowDown");
      if (found[0].matches(".context-menu-hover, .hover")) return press("Enter");
    }
    await press("Escape");
    stop("BRIDGE_ERROR", `"${item}" does not fit in the window. Ask the user to make it larger.`);
  }
  // ---- the steps still done this way ----
  act.turnView = async (view, fit) => {
    attempt(() => document.activeElement.blur());
    document.querySelector("canvas")?.focus?.();
    await press({ front: "1", back: "2", left: "3", right: "4", top: "5", bottom: "6", isometric: "7" }[view], 8);
    await wait(700);
    if (fit) { await press("f"); await wait(600); }
  };
  const uiEntry = {
    inputDone: (id, error) => { const p = pending.get(id); pending.delete(id); if (p) error ? p.no(new Stop("BRIDGE_ERROR", error)) : p.yes(); },
    input,
  };

  act.setCode = async (ed, text) => {
    ed.focus();
    await press("a", 2);
    await input({ k: "text", text });
  };
  act.toggleNotices = () => click([...document.querySelectorAll(".notice-pane-toggle-button")].find(visible), { what: "FeatureScript notices" });
  act.commitCode = () => click(commitButton(), { what: "Commit" });
  const tabElement = (id) => document.querySelector(`.os-tab-bar-tab[data-id="${CSS.escape(id)}"]`);
  act.openTab = (t) => click(tabElement(t.id), { what: t.name });
  act.duplicateTab = async (t) => {
    await click(tabElement(t.id), { button: "right", what: t.name });
    await choose("Duplicate");
  };
  act.renameTab = async (t, name) => {
    await click(tabElement(t.id), { button: "right", what: t.name });
    await choose("Rename");
    const box = await until(() => { const e = document.activeElement; return e?.matches("input, textarea, [contenteditable=true]") && tabElement(t.id).contains(e) ? e : null; }, 2500);
    if (!box) { await press("Escape"); stop("BRIDGE_ERROR", "The tab name could not be edited"); }
    await press("a", 2);
    await input({ k: "text", text: name });
    await press("Enter");
  };

