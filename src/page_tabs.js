  // ---- FeatureScript and tabs (part of page.js, which shares its helpers) ----
  function editor() {
    need("Feature Studio");
    const all = [...document.querySelectorAll(".ace_editor")].filter(visible);
    if (all.length !== 1 || !all[0].env?.editor) stop("UNSUPPORTED", "The code editor could not be found");
    return all[0].env.editor;
  }
  const commitButton = () => document.querySelector("[command-id=COMMIT_FEATURE_STUDIO]");
  const uncommitted = () => { const b = commitButton(); return b ? !b.classList.contains("disabled") : null; };
  const paneOpen = () => attempt(() => btTs.injector.FeatureScriptNoticeService.getIsNoticePaneOpen());
  /// The compiler's messages, from the notices pane: each has its text and where it points.
  const readNotices = () => [...document.querySelectorAll(".feature-script-notice-table")].map((t) => {
    const at = [...t.querySelectorAll("tr")].filter((r) => r.querySelector(".notice-location-line-number")).map((r) => ({
      tab: r.querySelector(".notice-location-message")?.textContent.trim() ?? null,
      line: +r.querySelector(".notice-location-line-number").textContent, column: +(r.querySelector(".notice-location-column-number")?.textContent ?? NaN) || null }));
    return { message: t.querySelector(".notice-location-message")?.textContent.trim() ?? null,
      level: t.querySelector(".ace_gutter-cell")?.className.match(/fs-notice-(\w+)/)?.[1] ?? "unknown", at };
  });
  const lines = (t) => t.split("\n");

  read.get_featurescript = () => {
    const code = editor().getValue();
    return { place: place(), code, lines: lines(code).length, uncommitted: uncommitted() ?? unknown("the commit button was not found"),
      notices: paneOpen() ? readNotices() : unknown("the notices pane is closed. write_featurescript opens it and returns the messages") };
  };

  /// Rows of a change to the code, without the unchanged start and end.
  function codeChange(from, to) {
    const a = lines(from), b = lines(to);
    let s = 0, e = 0;
    while (s < a.length && s < b.length && a[s] === b[s]) s++;
    while (e < a.length - s && e < b.length - s && a[a.length - 1 - e] === b[b.length - 1 - e]) e++;
    const old = a.slice(s, a.length - e), now = b.slice(s, b.length - e);
    return [{ what: `Lines ${s + 1} to ${s + Math.max(old.length, 1)}`, from: `${old.length} lines`, to: `${now.length} lines` },
      ...Array.from({ length: Math.max(old.length, now.length) }, (_, i) => ({ what: `${s + i + 1}`, from: old[i] ?? "", to: now[i] ?? "" }))];
  }
  plans.write_featurescript = ({ code, replace, expect }) => {
    const ed = editor(), now = ed.getValue(); checkFree();
    if (ed.getReadOnly()) stop("UNSUPPORTED", "This Feature Studio is read-only");
    if (uncommitted() !== false) stop("USER_BUSY", "The Feature Studio has changes that are not committed. Ask the user to commit or undo them first.");
    if (expect !== undefined && now !== expect) stop("STALE_STATE", "The code was changed since, so it was not reverted");
    if ((code === undefined) === (replace === undefined)) stop("INVALID_PARAMETER", "Give either code (the whole file) or replace (a list of {old, new})");
    let next = code;
    if (replace !== undefined) {
      if (!Array.isArray(replace) || !replace.length) stop("INVALID_PARAMETER", "replace must be a list of {old, new}");
      next = now;
      for (const r of replace) {
        if (typeof r?.old !== "string" || !r.old || typeof r.new !== "string") stop("INVALID_PARAMETER", "Each replacement needs old and new text");
        const n = next.split(r.old).length - 1;
        if (n !== 1) stop(n ? "AMBIGUOUS" : "NOT_FOUND", `This text occurs ${n} times, but must occur once: ${r.old.slice(0, 120)}`);
        next = next.replace(r.old, () => r.new);
      }
    }
    if (typeof next !== "string" || !next.trim()) stop("INVALID_PARAMETER", "The code is empty");
    next = next.replace(/\r\n?/g, "\n");
    if (next.length > 200000) stop("INVALID_PARAMETER", "The code is too long");
    if (next === now) stop("INVALID_PARAMETER", "The code is already as requested");
    return { ...where(), subjects: [place().tab], ed, now, next, changes: codeChange(now, next) };
  };
  edits.write_featurescript = async (a) => {
    const { ed, now, next } = plans.write_featurescript(a), tab = place().tab;
    const put = async (text) => {
      ed.focus();
      await press("a", 2);
      await input({ k: "text", text });
      return !!(await until(() => ed.getValue() === text, 3000));
    };
    let settledCode = false; // the editor holds what we last told the agent it holds
    const restore = async () => {
      settledCode = true;
      if (ed.getValue() === now || (await put(now))) return "The code was put back as it was.";
      return "The old code could NOT be put back. Ask the user to press Ctrl+Z in the editor.";
    };
    const opened = !paneOpen();
    if (opened) {
      await click([...document.querySelectorAll(".notice-pane-toggle-button")].find(visible), { what: "FeatureScript notices" });
      if (!(await until(paneOpen, 2000))) stop("BRIDGE_ERROR", "The notices pane did not open, so errors could not be read. Nothing was changed.");
    }
    // Onshape gives no sign that checking has finished. Messages took about 0.8 s, so wait until they
    // have been still for longer than that.
    const checked = async () => {
      let last = null, since = Date.now(), end = Date.now() + 8000;
      await wait(1000);
      while (Date.now() < end) {
        const t = JSON.stringify(readNotices());
        if (t !== last) { last = t; since = Date.now(); }
        if (Date.now() - since > 1500) break;
        await wait(60);
      }
      return readNotices().filter((n) => !n.at.length || n.at.some((p) => p.tab === tab));
    };
    try {
      if (!(await put(next))) stop("BRIDGE_ERROR", `The editor did not take the code exactly. ${await restore()}`);
      const notices = await checked();
      const blocking = notices.filter((n) => n.level !== "info");
      if (a.preview) return { applied: false, notices, message: await restore() };
      if (blocking.length && a.commit_with_notices !== true) stop("REGEN_ERROR", `Onshape reports ${blocking.length} problem(s), so it was not committed. ${await restore()}`, { notices });
      settledCode = true;
      await click(commitButton(), { what: "Commit" });
      if (!(await until(() => uncommitted() === false, 10000))) stop("BRIDGE_ERROR", "Onshape did not commit the code. It is still in the editor.");
      await settled(); // so the revision we return includes the commit
      if (ed.getValue() !== next) stop("BRIDGE_ERROR", "The committed code differs from what was asked. Read it again.");
      return { applied: true, committed: true, lines: lines(next).length, notices, checked: "Messages were read until they stayed still for 1.5 s. Later ones are possible: use get_featurescript.",
        undo: { tool: "write_featurescript", args: { code: now, expect: next, commit_with_notices: true } } };
    } catch (e) {
      if (!settledCode) e.message += ` ${await restore().catch(() => "The old code may not be back. Ask the user to look at the editor.")}`;
      throw e;
    } finally {
      if (opened && paneOpen()) await click([...document.querySelectorAll(".notice-pane-toggle-button")].find(visible), { what: "FeatureScript notices" }).catch(() => {});
    }
  };

  // ---- tabs ----
  const ICONS = { partstudio: "Part Studio", assembly: "Assembly", "feature-studio-element": "Feature Studio" };
  const tabs = () => [...document.querySelectorAll(".os-tab-bar-tab[data-id]")].map((e) => ({
    id: e.dataset.id, name: e.querySelector(".os-tab-name")?.textContent.trim() ?? null, type: ICONS[e.dataset.iconSrc] ?? `other (${e.dataset.iconSrc ?? "?"})`, open: e.classList.contains("active") }));
  function findTab(ref) {
    const all = tabs(), found = all.some((t) => t.id === ref) ? all.filter((t) => t.id === ref) : all.filter((t) => t.name === ref);
    if (!found.length) stop("NOT_FOUND", `There is no tab "${ref}" in the tab bar`, { tabs: all });
    if (found.length > 1) stop("AMBIGUOUS", `${found.length} tabs are named "${ref}". Use an ID.`, { candidates: found });
    return found[0];
  }
  const tabElement = (id) => document.querySelector(`.os-tab-bar-tab[data-id="${CSS.escape(id)}"]`);
  read.list_tabs = () => ({ document: place().document, tabs: tabs(), note: "Tabs inside a closed folder are not listed." });
  read.open_tab = async ({ tab }) => {
    const t = findTab(tab);
    if (t.open) return { opened: t, already: true };
    if (dialog() || visible(document.querySelector(".ns-dialog-title"))) stop("USER_BUSY", "A dialog is open in Onshape. Ask the user to finish or close it.");
    await click(tabElement(t.id), { what: t.name });
    if (!(await until(() => location.pathname.endsWith(`/e/${t.id}`) && findTab(t.id).open && kindOfTab(), 12000))) stop("BRIDGE_ERROR", `${t.name} did not finish opening. Try reading it again.`);
    return { opened: findTab(t.id), note: "Read again before editing: the revision has changed." };
  };
  plans.manage_tab = ({ action, tab, name }) => {
    checkFree();
    if (!["rename", "duplicate"].includes(action)) stop(["delete", "create", "move"].includes(action) ? "UNSUPPORTED" : "INVALID_PARAMETER", "Only rename and duplicate are built. The user can do the rest from the tab's menu.");
    const t = findTab(tab);
    if (action === "rename" && (typeof name !== "string" || !name.trim() || name.length > 200)) stop("INVALID_PARAMETER", "name is needed");
    if (action === "rename" && t.name === name) stop("INVALID_PARAMETER", "It already has that name");
    return { ...where(), subjects: [action], t, changes: [{ what: `${action} tab ${t.name}`, from: action === "rename" ? t.name : "", to: action === "rename" ? name : "" }] };
  };
  edits.manage_tab = async (a) => {
    const { t } = plans.manage_tab(a), before = new Set(tabs().map((x) => x.id));
    if (a.preview) stop("UNSUPPORTED", "This action has no preview");
    await click(tabElement(t.id), { button: "right", what: t.name });
    await choose(a.action === "rename" ? "Rename" : "Duplicate");
    if (a.action === "duplicate") {
      const added = await until(() => { const n = tabs().filter((x) => !before.has(x.id)); return n.length ? n : null; }, 15000);
      if (added?.length !== 1) stop("BRIDGE_ERROR", "The copy did not appear as one new tab. Is a dialog open?");
      return { applied: true, tab: added[0], undo_note: "The bridge cannot delete tabs. The user can, from the tab's menu." };
    }
    const box = await until(() => { const e = document.activeElement; return e?.matches("input, textarea, [contenteditable=true]") && tabElement(t.id).contains(e) ? e : null; }, 2500);
    if (!box) { await press("Escape"); stop("BRIDGE_ERROR", "The tab name could not be edited"); }
    await press("a", 2);
    await input({ k: "text", text: a.name });
    await press("Enter");
    if (!(await until(() => findTab(t.id).name === a.name, 5000))) stop("BRIDGE_ERROR", "Onshape did not store the new name");
    return { applied: true, tab: findTab(t.id), undo: { tool: "manage_tab", args: { action: "rename", tab: t.id, name: t.name } } };
  };

  // ---- sidebar apps ----
  read.list_panels = () => {
    const all = [...document.querySelectorAll('[data-automation^="content-pane-toggle-Extension-"]')].filter(visible);
    return { panels: all.map((e) => ({ id: e.dataset.automation.split("-").at(-1), name: e.dataset.bsOriginalTitle || unknown("it has no name") })),
      learned: [], note: "The bridge cannot operate sidebar apps yet." };
  };

