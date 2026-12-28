  // ---- the old way: working Onshape's dialogs and menus with real input (part of page.js) ----
  // This breaks the project's first rule and is on its way out. Each act.* here is replaced by a call of
  // Onshape's own function once that has been tried live. When none is left, delete this file, uiEntry in
  // page.js, and input() with the __osbInput binding on the Rust side. Do not add to it.
  // Real keyboard and mouse input, performed by the bridge. It only answers while a tool runs.
  const pending = new Map();
  let inputs = 0;
  const input = (...steps) => new Promise((yes, no) => {
    const id = ++inputs;
    pending.set(id, { yes, no });
    window.__osbInput(JSON.stringify({ id, steps }));
    setTimeout(() => { if (pending.delete(id)) no(new Stop("BRIDGE_ERROR", "The bridge did not perform the input")); }, 8000);
  });

  const field = (id) => attempt(() => dialog().querySelector(`.os-parameter-list-item[data-parameter-id="${CSS.escape(id)}"]`));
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

  const cancel = async () => {
    for (let i = 0; i < 3 && dialog(); i++) {
      const b = dialog().querySelector("[data-automation=cancel-button]");
      await attempt(() => click(b, { what: "Cancel" }), Promise.resolve())?.catch?.(() => {});
      await until(() => !dialog(), 1500);
    }
    return !dialog();
  };

  async function openFeature(id) {
    const n = findFeature(id);
    selectionList().reset([]);
    for (let i = 0; i < 3; i++) {
      const row = document.querySelector(`.os-list-item[feature-id="${CSS.escape(n.getFeatureId())}"] .os-list-item-name`);
      if (!row) stop("BRIDGE_ERROR", `${nodeName(n)} is not visible in the feature list. Is it inside a closed folder?`);
      await click(row, { count: 2, what: nodeName(n) });
      if (await until(() => dialog()?.querySelector("[data-parameter-id]"), 1800)) return n;
    }
    stop("BRIDGE_ERROR", `The dialog of ${nodeName(n)} did not open`);
  }

  // What the open dialog shows now.
  const shown = {
    choice: (e) => e.querySelector(".option.os-active")?.dataset.enumParamValue ?? null,
    boolean: (e) => { const v = e.querySelector("[data-parameter-value]")?.dataset.parameterValue; return v === undefined ? null : v === "true"; },
    quantity: (e) => e.querySelector("input.os-param-number")?.value ?? null,
    text: (e) => e.querySelector("input:not([type=checkbox]), textarea")?.value ?? null,
  };

  async function setField(p, want, before) {
    const kind = paramKind(p), id = p.parameterId;
    const e = await until(() => { const x = field(id); return visible(x) ? x : null; }, 2500);
    if (!e) stop("INVALID_PARAMETER", `${id} is not shown in the dialog with these values`, { only_when: rule(p.visibilityCondition) });
    if (kind === "choice") {
      const tab = e.querySelector(`[data-enum-param-value="${CSS.escape(want)}"]`);
      if (tab) {
        if (shown.choice(e) !== want) await click(tab, { what: id });
        if (!(await until(() => shown.choice(field(id)) === want, 2000))) stop("BRIDGE_ERROR", `${id} did not change`);
        return;
      }
      const label = p.optionNames[p.options.indexOf(want)], box = e.querySelector("osx-select");
      if (!box) stop("UNSUPPORTED", `${id} uses a control the bridge does not know yet`);
      if (box.innerText.trim() === label) return;
      await click(box, { what: id });
      const rows = await until(() => { const r = [...document.querySelectorAll("[role=option]")].filter((x) => visible(x) && x.innerText.trim() === label); return r.length ? r : null; }, 2000);
      if (rows?.length !== 1) { await press("Escape"); stop("BRIDGE_ERROR", `The option "${label}" of ${id} was not offered exactly once`); }
      await click(rows[0], { what: label });
      if (!(await until(() => field(id)?.querySelector("osx-select")?.innerText.trim() === label, 2000))) stop("BRIDGE_ERROR", `${id} did not change`);
    } else if (kind === "boolean") {
      const now = shown.boolean(e) ?? before;
      if (now === want) return;
      await click(e.querySelector("label.os-param-checkbox .os-checkbox-indicator, .os-param-icon-button") ?? e, { what: id });
      if (shown.boolean(e) !== null && !(await until(() => shown.boolean(field(id)) === want, 2000))) stop("BRIDGE_ERROR", `${id} did not change`);
    } else if (kind === "quantity" || kind === "text") {
      const box = e.querySelector(kind === "quantity" ? "input.os-param-number" : "input:not([type=checkbox]), textarea");
      if (!box) stop("UNSUPPORTED", `${id} uses a control the bridge does not know yet`);
      await click(box, { what: id });
      await press("a", 2);
      await input({ k: "text", text: want });
      await press("Tab");
      await wait(60);
    } else if (kind === "geometry") {
      const list = e.querySelector(".os-param-query-list");
      if (!list) stop("UNSUPPORTED", `${id} uses a control the bridge does not know yet`);
      if (!list.className.includes("os-param-query-list-focus")) await click(list.querySelector(".os-param-query-list-label") ?? list, { what: id });
      if (!(await until(() => field(id)?.querySelector(".os-param-query-list-focus"), 2000))) stop("BRIDGE_ERROR", `${id} could not be activated`);
      selectionList().reset(want.map(pickOf));
      const count = () => field(id)?.querySelectorAll(".os-param-selection-list-entry").length;
      if (!(await until(() => count() === want.length, 3000))) stop("INVALID_PARAMETER", `Onshape accepted ${count()} of the ${want.length} items for ${id}`, { accepts: filter(p.filter) });
    } else stop("UNSUPPORTED", `${id} cannot be set by the bridge yet`);
  }

  /// Sets fields one by one, waits for Onshape's result, then accepts or cancels.
  async function fill(rows, base, preview, report = () => ({ parts: parts().map(({ id, name, box }) => ({ id, name, box })) })) {
    const seen = recalculated();
    try {
      for (const { p, v } of rows) {
        const n = seen.count();
        await setField(p, v, base[p.parameterId]);
        if (["choice", "boolean"].includes(paramKind(p))) await until(() => seen.count() > n, 1200);
      }
      const n = seen.count();
      await until(() => seen.count() > n, 1500);
      await wait(180);
      const title = dialog()?.querySelector(".ns-dialog-title.has-regen-error");
      const error = title ? title.dataset.bsOriginalTitle ?? "Onshape could not build this" : null;
      if (error || preview) {
        const result = error ? null : report();
        if (!(await cancel())) stop("BRIDGE_ERROR", "The dialog could not be closed. Ask the user to cancel it.");
        await settled();
        if (error) stop("REGEN_ERROR", `${error} The change was cancelled.`);
        return result;
      }
      await click(dialog().querySelector("[data-automation=ok-button]"), { what: "Accept" });
      if (!(await until(() => !dialog(), 5000))) stop("BRIDGE_ERROR", "Onshape did not accept the dialog");
      await settled();
      return null;
    } catch (e) {
      if (dialog()) { await cancel(); await settled(); }
      throw e;
    } finally { seen.end(); }
  }

  /// Starts a feature from tool search, and checks that the right one opened.
  async function startTool(spec) {
    const name = spec.getDisplayName(), type = spec.gbtSpec.featureType, ns = spec.gbtSpec.namespace || "";
    for (let pick = 0; pick < 5; pick++) {
      selectionList().reset([]);
      await press("c", 1);
      const box = await until(() => { const e = document.activeElement; return e?.matches(".os-search-box-input") ? e : null; }, 2000);
      if (!box) stop("BRIDGE_ERROR", "Tool search did not open");
      await input({ k: "text", text: name });
      const rows = await until(() => { const r = [...document.querySelectorAll(".command-search-list .tool-label")].filter((e) => visible(e) && e.innerText.trim() === name); return r.length ? r : null; }, 2500);
      if (!rows?.[pick]) { await press("Escape"); stop("UNSUPPORTED", `Tool search does not offer "${name}" in this tab`); }
      await click(rows[pick], { what: name });
      if (!(await until(() => dialog()?.querySelector("[data-parameter-id]"), 5000))) stop("BRIDGE_ERROR", `The dialog of ${name} did not open`);
      await wait(150);
      const open = dialog().closest("[feature-type]")?.getAttribute("feature-type");
      const draft = [...model().featureIdToFeature.values()].at(-1);
      if (open === type && (!ns || !draft || draft.featureType !== type || (draft.namespace || "") === ns)) return;
      await cancel();
    }
    stop("NOT_FOUND", `No tool named "${name}" matched the requested type`);
  }

  async function menu(id, item) {
    const e = document.querySelector(`.os-list-item[feature-id="${CSS.escape(id)}"] .os-list-item-name`);
    if (!e) stop("BRIDGE_ERROR", "That feature is not visible in the list. Is it inside a closed folder?");
    selectionList().reset([]);
    await click(e, { button: "right", what: "the feature" });
    await choose(item);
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
  async function rename(id, name) {
    await menu(id, "Rename");
    const box = await until(() => { const e = document.activeElement; return e?.matches("input, textarea") ? e : null; }, 2000);
    if (!box) stop("BRIDGE_ERROR", "The name could not be edited");
    await press("a", 2);
    await input({ k: "text", text: name });
    await press("Enter");
    if (!(await until(() => nodeName(findFeature(id)) === name, 4000))) stop("BRIDGE_ERROR", "Onshape did not store the new name");
    await settled();
  }

  // ---- the steps still done this way ----
  act.changeFeature = async ({ id, rows, base, preview }) => { await openFeature(id); return fill(rows, base, preview); };
  act.addFeature = async ({ spec, rows, base, preview }) => { await startTool(spec); return fill(rows, base, preview); };
  act.renameFeature = rename;
  act.organizeFeature = (action, id) => action === "roll_to_end" ? menu(featureNodes().at(-1).getFeatureId(), "Roll to end")
    : menu(id, { suppress: "Suppress", unsuppress: "Unsuppress", delete: "Delete", roll_to_here: "Roll to here" }[action]);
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

  act.insertPart = async (part, added) => {
    const close = async () => { if (insertDialog()) { await click(insertDialog().querySelector(".ns-dialog-button-cancel"), { what: "Cancel" }); await until(() => !insertDialog(), 2000); } };
    await click(toolButton("insertPartOrAssembly"), { what: "Insert" });
    if (!(await until(insertDialog, 4000))) stop("BRIDGE_ERROR", "The insert dialog did not open");
    const names = () => [...(insertDialog()?.querySelectorAll(".child-item-container .select-item-dialog-item-name") ?? [])].filter(visible);
    let last = -1;
    await until(() => { const n = names().length, same = n > 0 && n === last; last = n; return same; }, 5000, 300);
    const offered = names(), hit = offered.filter((e) => e.textContent.trim() === part.trim());
    if (hit.length !== 1) {
      const list = offered.map((e) => e.textContent.trim());
      await close();
      if (hit.length) stop("AMBIGUOUS", `${hit.length} parts are named "${part}". Ask the user to insert it, or rename one.`);
      stop("NOT_FOUND", `The insert dialog does not offer a part named "${part}"`, { parts: list });
    }
    await click(hit[0], { what: part });
    if (!(await until(added, 8000))) { await close(); stop("BRIDGE_ERROR", "Nothing was inserted. It may need a configuration, which the bridge cannot choose yet."); }
    const ok = insertDialog()?.querySelector(".ns-dialog-button-ok");
    if (ok) await click(ok, { what: "Accept" });
    if (!(await until(() => !insertDialog(), 4000))) stop("BRIDGE_ERROR", "The part was inserted but the dialog stayed open. Ask the user to close it.");
  };

  const insertDialog = () => { const e = document.querySelector("#assembly-insert-dialog"); return visible(e) ? e : null; };
  const toolButton = (command) => [...document.querySelectorAll(`[command-id="${command}"]`)].find((e) => visible(e) && !e.classList.contains("disabled"))
    ?? stop("UNSUPPORTED", `Onshape does not offer ${command} here`);
  act.addMate = async ({ sides, rows, base, preview, report }) => {
    selectionList().reset([]);
    await click(toolButton("mate"), { what: "Mate" });
    if (!(await until(() => field("mateConnectorsQuery"), 5000))) { await cancel(); stop("BRIDGE_ERROR", "The mate dialog did not open"); }
    await wait(400);
    try {
      const kind = rows.find((r) => r.p.parameterId === "mateType");
      await setField(kind.p, kind.v, base.mateType);
      const list = () => field("mateConnectorsQuery")?.querySelector(".os-param-query-list");
      if (!list()?.className.includes("os-param-query-list-focus")) await click(list()?.querySelector(".os-param-query-list-label") ?? list(), { what: "Mate connectors" });
      if (!(await until(() => list()?.className.includes("os-param-query-list-focus"), 2000))) stop("BRIDGE_ERROR", "The mate connector list could not be activated");
      const count = () => field("mateConnectorsQuery")?.querySelectorAll(".os-param-selection-list-entry").length ?? 0;
      for (const [i, s] of sides.entries()) {
        const c = attempt(() => btTs.injector.ElementService.getDocumentController().getActiveMateListController().getActiveFeatureController().implicitMateConnectorController);
        if (!c?.onInferenceSelected) stop("BRIDGE_ERROR", "Onshape's mate dialog has changed, so the point cannot be chosen by reference");
        c.onInferenceSelected({ deterministicId: s.id, secondDeterministicId: "", occurrence: s.n.getOccurrence(), inferenceType: s.code, coordinateSystem: null,
          sourceIsFeature: false, isInContextEntity: false, isPartStudioMateConnector: false, isInstanceOrigin: false, meshPointData: null });
        if (!(await until(() => count() === i + 1, 6000))) stop("REGEN_ERROR", `Onshape did not accept the ${s.text}. The mate was cancelled.`);
        await wait(200);
      }
      return await fill(rows.filter((r) => r !== kind), base, preview, report);
    } catch (e) {
      if (dialog()) { await cancel(); await settled(); }
      throw e;
    }
  };

  // "Unfix", "Unsuppress" and "Show" have not been seen in the menu. If a label differs, choose() refuses.
  const INSTANCE_MENU = { fix: "Fix", unfix: "Unfix", suppress: "Suppress", unsuppress: "Unsuppress", hide: "Hide", show: "Show", delete: "Delete" };
  act.organizeInstance = async (action, id, name) => {
    const row = rowOf(id), leaf = row && [...row.querySelectorAll("*")].find((e) => !e.children.length && visible(e) && e.textContent.trim() === name);
    if (!leaf) stop("BRIDGE_ERROR", `${name} is not visible in the instance list`);
    selectionList().reset([]);
    await click(leaf, { button: "right", what: name });
    await choose(INSTANCE_MENU[action]);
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

