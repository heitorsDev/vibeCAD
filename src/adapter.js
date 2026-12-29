// The only code that knows Onshape's internals. Read-only.
// It runs on Onshape document pages and reports state through window.__osbSend.
(() => {
  if (window !== window.top || window.__osbLoaded) return;
  const allowed = __OSB_HOSTS__;
  const host = location.hostname;
  if (!allowed.some((h) => host === h || host.endsWith("." + h))) return;
  // The header is loading this page again, so what it shows now is not reported.
  if (document.documentElement?.hasAttribute("data-vibecad-reload")) return;
  window.__osbLoaded = true;

  const MAX_SELECTION = 20;
  const MEASURE_SETTLE_MS = 400;
  const SURFACES = { 0: "planar face", 1: "cylindrical face" };
  const EDGES = { 1: "straight edge", 3: "circular edge" };
  const attempt = (f, fallback = null) => {
    try { const v = f(); return v === undefined ? fallback : v; } catch { return fallback; }
  };
  const visible = (e) => !!e && e.getClientRects().length > 0;

  let list = null, model = null, subs = [];
  let modelRev = 0, modelChangedAt = null, selectionAt = 0;
  let busy = null, focusedAt = Date.now(), last = "", lastSent = 0, sent = 0;

  const mgr = () => window.btTs?.selectionMgr;
  const readList = () =>
    attempt(() => mgr().getAllSelectionLists().find((l) => l._listName === "selectionList"));
  const readModel = () => attempt(() => mgr().getElementModelForUsage(0));

  function target() {
    const m = location.pathname.match(/^\/documents\/([0-9a-f]+)\/(w|v|m)\/([0-9a-f]+)\/e\/([0-9a-f]+)/);
    if (!m) return null;
    const cut = document.title.lastIndexOf(" | ");
    const kind =
      document.querySelector(".ace_editor") && visible(document.querySelector(".ace_editor")) ? "Feature Studio"
      : model && "occurrencePath" in model ? "Assembly"
      : model && "numberOfDefaultFeaturesInPartStudio" in model ? "Part Studio"
      : null;
    return {
      document_id: m[1], workspace_type: m[2], workspace_id: m[3], tab_id: m[4],
      document: cut > 0 ? document.title.slice(0, cut) : null,
      tab: cut > 0 ? document.title.slice(cut + 3) : null,
      tab_type: kind, editable: m[2] === "w",
    };
  }

  function describe(s) {
    const meta = s.entityMetaData;
    const g = meta?.geometries?.[0];
    let kind = null;
    if (g && g.surfaceType !== undefined) kind = SURFACES[g.surfaceType] ?? `face (surface code ${g.surfaceType})`;
    else if (g && g.edgeType !== undefined) kind = EDGES[g.edgeType] ?? `edge (curve code ${g.edgeType})`;
    const f = attempt(() => mgr().getFeatureAssociatedWithSelection(s));
    const feature = Array.isArray(f) ? f[0] : f;
    return {
      id: s.selectionId ?? null,
      kind,
      type_code: s.type ?? null,
      part: meta?.bodyMetaData?.name ?? null,
      feature: feature?.gbtmfeature?.name ?? feature?.name ?? null,
      feature_id: feature?.gbtmfeature?.featureId ?? meta?.featureIds?.[0] ?? null,
      instance_path: s.occurrence?.path ? [...s.occurrence.path] : null,
    };
  }

  function measurement(count) {
    if (count === null) return { state: "unknown" };
    if (!count) return { state: "none" };
    if (Date.now() - selectionAt < MEASURE_SETTLE_MS) return { state: "pending" };
    const area = document.querySelector(".element-measurement-area");
    const text = visible(area) ? area.innerText.replace(/\s*\n\s*/g, "; ").trim() : "";
    return text ? { state: "ready", text } : { state: "unavailable" };
  }

  function snapshot() {
    const selection = list ? attempt(() => list.toArray()) : null;
    const errors = attempt(() => model.regenErrors.errors.length);
    const dialog = document.querySelector(".ns-dialog-title");
    return {
      target: target(),
      selection: selection && {
        total: selection.length,
        items: selection.slice(0, MAX_SELECTION).map((s) => attempt(() => describe(s), { id: null, kind: null })),
      },
      measurement: measurement(selection ? selection.length : null),
      errors,
      dialog: visible(dialog) ? dialog.innerText.trim() : null,
      busy,
      poor_connection: [...document.querySelectorAll("[class*=connection]")]
        .some((e) => visible(e) && /poor connection/i.test(e.innerText)),
      model_rev: modelRev,
      model_changed_at: modelChangedAt,
      focused_at: focusedAt,
      probes: {
        selection: !!list,
        selection_events: !!list?.eventObservable?.subscribe,
        feature_link: typeof mgr()?.getFeatureAssociatedWithSelection === "function",
        model: !!model,
        model_changes: !!model?.nodesChangedSubject?.subscribe,
        busy: !!model?.isOperationInProgressSubject?.subscribe,
        errors: errors !== null,
      },
    };
  }

  function send(force) {
    if (window.__osbPaused) return;
    const snap = attempt(snapshot, { failed: true });
    const text = JSON.stringify(snap);
    const now = Date.now();
    if (!force && text === last && now - lastSent < 2000) return;
    last = text; lastSent = now;
    attempt(() => window.__osbSend(JSON.stringify(numbered(snap))));
  }
  const numbered = (snap) => ({ sent_at: Date.now(), order: [performance.timeOrigin, ++sent], ...snap });
  // A tool's answer takes this along, so that its revision already counts what the tool changed.
  window.__osbReport = () => { rebind(); return numbered(snapshot()); };

  function rebind() {
    const nextList = readList(), nextModel = readModel();
    if (nextList === list && nextModel === model) return;
    subs.forEach((s) => attempt(() => s.unsubscribe()));
    subs = []; list = nextList; model = nextModel; busy = null; selectionAt = Date.now();
    const on = (subject, f) => attempt(() => subs.push(subject.subscribe(f)));
    if (list) on(list.eventObservable, () => {
      selectionAt = Date.now();
      send(true);
      setTimeout(send, MEASURE_SETTLE_MS + 20);
    });
    if (model) {
      on(model.nodesChangedSubject, () => { modelRev++; modelChangedAt = Date.now(); setTimeout(send, 0); });
      on(model.isOperationInProgressSubject, (v) => { busy = !!v; setTimeout(send, 0); });
    }
  }

  window.addEventListener("focus", () => { focusedAt = Date.now(); send(); });
  window.addEventListener("pointerdown", () => { focusedAt = Date.now(); }, true);
  setInterval(() => {
    if (window.__osbPaused || !location.pathname.startsWith("/documents/")) return;
    rebind();
    send();
  }, 500);
})();
