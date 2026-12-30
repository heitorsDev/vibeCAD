  // ---- changing features through Onshape's own functions (part of page.js) ----
  // Nothing here clicks or types. Sketches and assemblies use the first part too. Run in real Onshape, client 1.225.
  const command = (name, ...args) => {
    const id = btTs.commands?.[name] ?? stop("BRIDGE_ERROR", `Onshape no longer has the command ${name}`);
    btTs.getCommandDispatcher().trigger(id, ...args);
  };
  const features = () => attempt(() => btTs.injector.ElementService.getDocumentController().getActiveFeatureListController()) ?? stop("UNAVAILABLE", "The feature list has not loaded yet");
  const mateList = () => attempt(() => btTs.injector.ElementService.getDocumentController().getActiveMateListController()) ?? stop("UNAVAILABLE", "The mate list has not loaded yet");
  const inAssembly = () => attempt(() => model().isAssembly()) === true;
  const editorList = () => (inAssembly() ? mateList() : features());
  const openEditor = () => attempt(() => editorList().getActiveFeatureController());
  /// What Onshape has stored for a feature: its parameters and type. In an assembly the page only has these for
  /// the feature that is open, not for the others.
  const featureOf = (id) => attempt(() => { if (!inAssembly()) return model().featureIdToFeature.get(id); const c = openEditor(); return editorId(c) === id ? c.featureModel.getFeatureMsg() : null; });
  const CLOSE = { cancel: 0, accept: 1 }; // Onshape's own codes for how a dialog ends
  async function closeFeature(how) {
    if (!openEditor()) return true;
    editorList().commitOrCancelAnyPendingEditsAndCloseFeatureDialog(CLOSE[how]);
    const closed = await until(() => !openEditor() && !dialog(), 5000);
    await settled();
    return !!closed;
  }
  const constraintValue = (c) => (c.parameters ?? []).find((p) => p.expression !== undefined && !/^(local|external)/.test(p.parameterId));
  /// Every feature and sketch value. While a feature is open this already shows the draft, and after a cancel
  /// Onshape puts the old values back a moment later. So a cancel is done when this is what it was before.
  const stored = () => inAssembly() ? JSON.stringify([assemblyState(), mateIds().map(mateState)]) : JSON.stringify([...model().featureIdToFeature].map(([id, f]) => [id, (f.parameters ?? []).map((p) => [p.parameterId, raw(p)]),
    (f.entities ?? []).map((e) => [e.entityId, e.startParam, e.endParam, e.geometry?.pntX, e.geometry?.pntY, e.geometry?.xCenter, e.geometry?.yCenter, e.geometry?.radius]),
    (f.constraints ?? []).map((k) => [k.entityId, constraintValue(k)?.expression])]));
  const raw = (p) => p.queries ? p.queries.map((q) => [q.featureId ?? null, ...(q.deterministicIds ?? [])]) : p.items ? p.items.map((i) => (i.parameters ?? []).map(raw)) : p.expression ?? p.value ?? null;
  /// Cancels, and says whether everything is confirmed to be as it was.
  const abandon = async (was) => await closeFeature("cancel").catch(() => false) && !!(await until(() => stored() === was, 8000, 100));
  const UNSURE = "vibeCAD could not confirm that everything was put back. Read the model again.";

  // ---- one open feature ----
  const paramOf = (id, param) => attempt(() => featureOf(id).parameters.find((p) => p.parameterId === param));

  async function setParameter(c, id, { p, v }) {
    const key = p.parameterId, kind = paramKind(p), now = () => paramOf(id, key), done = () => holds(p, now(), v);
    const mine = c.featureModel.getParameter(key) ?? stop("INVALID_PARAMETER", `${key} is not in this feature`);
    if (attempt(() => mine.getIsReadOnly())) stop("INVALID_PARAMETER", `${key} cannot be changed here`);
    if (kind !== "geometry" && done()) return;
    if (kind === "quantity") mine.setQuantityExpression(v);
    else if (kind === "choice") mine.setEnumValue(v); // an unknown option is ignored without an error, hence the check below
    else if (kind === "boolean") { mine.setBooleanValue(v); mine.confirmEditing(); }
    else if (kind === "text") mine.setStringValue(v);
    else if (kind === "geometry") {
      const before = JSON.stringify(raw(now() ?? {}));
      c.setSelectionFocusToParameter(mine);
      selectionList().reset(v.map(pickOf));
      // The number alone proves nothing if as many items were chosen before.
      await until(() => JSON.stringify(raw(now() ?? {})) !== before && done(), 3000);
    } else stop("UNSUPPORTED", `${key} cannot be set by vibeCAD yet`);
    if (!(await until(done, 4000))) stop("INVALID_PARAMETER", `Onshape did not take the value for ${key}`, { stored: label(plain(now())), ...(kind === "geometry" ? { accepts: filter(p.filter) } : {}) });
  }

  const editorId = (c) => attempt(() => c.featureModel.get("featureId")) ?? attempt(() => c.getFeatureId());
  const partsNow = () => ({ parts: parts().map(({ id, name, box }) => ({ id, name, box })) });
  /// Opens a feature with `open`, sets its values, waits for the result, then accepts or cancels.
  /// `setPoints` sets what is not a plain value, such as a mate's points. `report` is what a preview returns.
  async function throughEditor(open, ready, rows, preview, { setPoints, report = partsNow } = {}) {
    const was = stored(), seen = recalculated();
    let id = null;
    try {
      selectionList().reset([]);
      open();
      const c = await until(() => { const x = openEditor(); return x && ready(x.featureModel, x) ? x : null; }, 10000) ?? stop("BRIDGE_ERROR", "Onshape did not open the feature");
      id = editorId(c);
      await settled();
      const n = seen.count();
      if (setPoints) await setPoints(c, id);
      for (const row of rows) await setParameter(c, id, row);
      if (rows.length || setPoints) await until(() => seen.count() > n, 2000);
      await settled(300);
      // A new feature starts with an error until its result arrives.
      await until(() => !c.featureModel.getHasRegenError(), 1500);
      if (c.featureModel.getHasRegenError()) stop("REGEN_ERROR", `${attempt(() => c.featureModel.get("regenErrorMsg")) || "Onshape could not build this."} The change was cancelled.`);
      if (preview) {
        const result = report();
        if (!(await abandon(was))) stop("BRIDGE_ERROR", `The preview was cancelled, but ${UNSURE}`);
        return { preview: result };
      }
      if (!(await closeFeature("accept"))) stop("BRIDGE_ERROR", "Onshape did not accept the feature");
    } catch (e) {
      const clean = await abandon(was).catch(() => false);
      if (e instanceof Stop) {
        // If it never opened, it may still open late. So that is not certain.
        if (clean && id) e.data = { ...e.data, applied: false };
        else if (!e.message.includes(UNSURE)) e.message += ` ${UNSURE}`;
      }
      throw e;
    } finally { seen.end(); }
    // Onshape turns an accept into a cancel when it finds a value invalid, and then takes about half a second to
    // put the old values back. So believe the values only after they have stayed.
    await wait(800);
    await settled();
    if (inAssembly()) return mateIds().includes(id) ? { id } : stop("REGEN_ERROR", "Onshape closed the feature without keeping it.", stored() === was ? { applied: false } : {});
    const lost = rows.filter((r) => !holds(r.p, paramOf(id, r.p.parameterId), r.v));
    if (!model().featureIdToFeature.has(id) || (rows.length && lost.length === rows.length)) stop("REGEN_ERROR", "Onshape closed the feature without keeping the change.", stored() === was ? { applied: false } : {});
    return { id };
  }

  act.changeFeature = ({ id, rows, preview }) => throughEditor(() => command("OPEN_FEATURE_WITH_ID", id),
    (m) => m.get("featureId") === id && rows.every((r) => m.getParameter(r.p.parameterId)), rows, preview);
  act.addFeature = ({ spec, rows, preview }) => {
    const type = spec.gbtSpec.featureType, had = new Set(model().featureIdToFeature.keys());
    // Custom features need their namespace. Only built-in ones were run live.
    return throughEditor(() => command("CREATE_FEATURE", type, attempt(() => spec.getNamespace()) || spec.gbtSpec.namespace || ""),
      (m) => m.get("featureType") === type && !had.has(m.get("featureId")) && rows.every((r) => m.getParameter(r.p.parameterId)), rows, preview);
  };

  act.renameFeature = async (id, name) => {
    const n = findFeature(id);
    features().sendRenameMsg({ isDefaultFeature: false, elementId: location.pathname.split("/e/")[1].split("/")[0], featureId: id, nodeId: n.getNodeId(), newName: name });
    if (!(await until(() => nodeName(findFeature(id)) === name, 5000))) stop("BRIDGE_ERROR", "Onshape did not store the new name");
    await settled();
  };
  act.organizeFeature = async (action, id) => {
    const n = id && findFeature(id), list = features();
    selectionList().reset([]);
    if (action === "delete") list.onNodeDelete([n]);
    else if (action === "suppress" || action === "unsuppress") list.onNodeSuppress([n.getNodeId()], action === "suppress");
    else list.contextMenuRollbackBarReorder(action === "roll_to_here" ? n : null);
  };

  // ---- assemblies ----
  /// A mate's points are given to Onshape's own handler for a chosen inference, as data. That call worked by hand.
  act.addMate = ({ type, sides, rows, preview, report }) => {
    const had = new Set(mateIds()), POINTS_IN = "mateConnectorsQuery";
    const setPoints = async (c, id) => {
      const list = c.featureModel.getParameter(POINTS_IN), points = c.implicitMateConnectorController;
      if (!list || !points?.onInferenceSelected) stop("BRIDGE_ERROR", "Onshape's mate has changed, so its points cannot be chosen by reference");
      const count = () => paramOf(id, POINTS_IN)?.queries?.length ?? 0;
      for (const [i, s] of sides.entries()) {
        c.setSelectionFocusToParameter(list);
        points.onInferenceSelected({ deterministicId: s.id, secondDeterministicId: "", occurrence: s.n.getOccurrence(), inferenceType: s.code, coordinateSystem: null,
          sourceIsFeature: false, isInContextEntity: false, isPartStudioMateConnector: false, isInstanceOrigin: false, meshPointData: null });
        if (!(await until(() => count() === i + 1, 6000))) stop("REGEN_ERROR", `Onshape did not accept the ${s.text}. The mate was cancelled.`);
        await settled();
      }
    };
    return throughEditor(() => command("START_ASSEMBLY_TOOL", "mate", type), (m, c) => !had.has(editorId(c)) && m.getParameter(POINTS_IN) && m.getParameter("mateType"), rows, preview, { setPoints, report });
  };

  /// The stored values of a mate. Onshape sends them only when it is opened, so it is opened and cancelled.
  act.readMate = async (id) => {
    const was = stored();
    command("OPEN_FEATURE_WITH_ID", id);
    const f = await until(() => featureOf(id), 6000);
    await settled();
    const parameters = f ? Object.fromEntries(featureOf(id).parameters.map((p) => [p.parameterId, p])) : null;
    return (await abandon(was)) ? parameters : null;
  };

  /// Onshape's list of what can be inserted only exists while its Insert panel is open. So the panel opens for a
  /// moment; nothing in it is clicked or filled in. Everything inserted is one step in the document's history.
  async function throughInsertPanel(prepare, count) {
    const service = attempt(() => btTs.injector.AssemblyService), widget = attempt(() => btTs.injector.SelectItemWidgetService);
    const tree = attempt(() => btTs.injector.ElementService.getDocumentController().getActiveAssemblyTreeController());
    if (!service || !widget || !tree) stop("BRIDGE_ERROR", "Onshape's insert functions were not found");
    const was = stored(), before = new Set(instanceIds()), panel = () => service.currentOpenAssemblyDialog;
    const added = () => instanceIds().filter((id) => !before.has(id));
    tree.openInsertDialog();
    try {
      const { name, chosen, kinds } = await prepare(widget, panel);
      for (let i = 0; i < count; i++) {
        let failed = null;
        Promise.resolve(tree.insertIntoAssembly(chosen, 0, false, kinds)).catch((x) => { failed = x ?? "no reason given"; });
        if (!(await until(() => failed || added().length === i + 1, 15000)) || failed) stop("BRIDGE_ERROR", `Onshape did not insert ${name}${failed ? `: ${failed.message ?? failed}` : ""}`);
      }
      await settled();
      if (count) service.closeAssemblyInsert(); else service.cancelInsertDialog();
      if (!(await until(() => !panel(), 5000))) stop("BRIDGE_ERROR", "Onshape did not finish the insert");
    } catch (x) {
      attempt(() => panel() && service.cancelInsertDialog());
      const clean = await until(() => !panel() && stored() === was, 8000, 100);
      if (x instanceof Stop) { if (clean) x.data = { ...x.data, applied: false }; else x.message += ` ${UNSURE}`; }
      throw x;
    }
    await settled();
    return added();
  }

  /// Chooses a configuration of a tab in the Insert panel, and waits until its parts are those of that configuration.
  async function configure(e, name, wanted) {
    const defs = attempt(() => [...e.insertable.getConfigurationParameters()], []), now = () => attempt(() => [...e.getConfigurationForCurrentInsertables()], []);
    if (!(await until(() => !e.isLoadingConfiguration && now().length, 10000))) stop("BRIDGE_ERROR", `The configurations of ${name} did not load`);
    const rows = defs.map((d) => ({ name: d.parameterName, value: attempt(() => d.options.find((o) => o.option === d.defaultValue).optionName) ?? "its default", ...(d.options ? { choices: d.options.map((o) => o.optionName) } : {}) }));
    if (!wanted) stop("INVALID_PARAMETER", `${name} has configurations. Say which in configuration, or give {} for the defaults.`, { options: rows });
    const values = new Map(defs.filter((d) => d.options).map((d) => [d.parameterId, d.defaultValue]));
    for (const [k, v] of Object.entries(wanted)) {
      const d = defs.find((x) => x.parameterName === k || x.parameterId === k) ?? stop("NOT_FOUND", `${name} has no configuration input "${k}"`, { options: rows });
      if (!d.options) stop("UNSUPPORTED", `"${k}" is not a list of choices. vibeCAD can only choose from lists yet, so ask the user to insert this one.`);
      values.set(d.parameterId, (d.options.find((o) => o.optionName === v || o.option === v) ?? stop("INVALID_PARAMETER", `${k} cannot be "${v}"`, { options: rows })).option);
    }
    const right = (list) => [...values].every(([id, v]) => list?.find((p) => p.parameterId === id)?.value === v);
    if (!right(now())) e.setConfiguration(now().map((p) => { const c = p.clone(); if (values.has(c.parameterId)) c.value = values.get(c.parameterId); return c; }));
    const children = () => attempt(() => [...e.getChildViewModels()], []);
    if (!(await until(() => !e.isLoadingConfiguration && e.isSelectedConfigurationLoaded !== false && right(now()) && children().every((v) => right(v.getConfigurationForCurrentInsertables())), 20000))) stop("BRIDGE_ERROR", `Onshape did not load this configuration of ${name}`);
  }

  /// Another Onshape document, from its link or ID: which document and which version. Onshape can only link to a version.
  async function otherDocument(link) {
    const text = String(link).trim(), m = text.match(/^(?:https:\/\/[^/]*onshape\.com)?\/?documents\/(?:d\/)?([0-9a-f]{24})(?:\/([vw])\/([0-9a-f]{24}))?(?:\/e\/([0-9a-f]{24}))?/i) ?? text.match(/^([0-9a-f]{24})$/i);
    if (!m) stop("INVALID_PARAMETER", "document must be the link of an Onshape document, or its 24-character ID");
    const [, id, kind, at, tab] = m, I = btTs.injector;
    if (location.pathname.startsWith(`/documents/${id}/`)) return null; // this document
    if (!attempt(() => I.DocumentService.get) || !attempt(() => I.DocumentVersionResource.query)) stop("BRIDGE_ERROR", "Onshape's document functions were not found");
    const limit = (p) => Promise.race([p, wait(15000).then(() => stop("BRIDGE_ERROR", "Onshape did not answer about that document"))]);
    const document = await limit(Promise.resolve(I.DocumentService.get(id))).catch((e) => { throw e instanceof Stop ? e : new Stop("NOT_FOUND", "Onshape could not open that document. It may not exist, or not be shared with the user."); });
    const versions = await limit(new Promise((done, fail) => I.DocumentVersionResource.query({ documentId: id, offset: 0 }).subscribe({ next: done, error: () => fail(new Stop("BRIDGE_ERROR", "The versions of that document could not be read")) })));
    const version = kind === "v" ? versions.find((v) => v.id === at) : versions.at(-1);
    if (!version) stop("NOT_FOUND", kind === "v" ? "That document has no such version" : `"${document.name}" has no version yet, and Onshape can only link to versions. Its owner can create one, or the user can copy the part over.`);
    return { document, version, tab, text: `"${document.name}", version ${version.name}` };
  }
  /// The checked wish for a part, for insert_instance and derive_part alike.
  async function partWish({ part, tab, configuration, document }) {
    if (typeof part !== "string" || !part.trim()) stop("INVALID_PARAMETER", "part must be the name of a part");
    if (tab !== undefined && typeof tab !== "string") stop("INVALID_PARAMETER", "tab must be the name or ID of a tab");
    if (configuration !== undefined && (!configuration || typeof configuration !== "object" || Array.isArray(configuration))) stop("INVALID_PARAMETER", "configuration must be an object of name: value");
    const other = document === undefined ? null : await otherDocument(document), from = tab ?? other?.tab;
    const setup = Object.entries(configuration ?? {}).map(([k, v]) => `${k} ${v}`).join(", ");
    return { part, configuration, other, tab: from, subject: other ? "other_document" : "current_document",
      text: `${part}${tab ? ` from ${(!other && tabName(tab)) || tab}` : ""}${setup ? `, ${setup}` : ""}${other ? ` of ${other.text}` : ""}` };
  }

  /// Finds one part in Onshape's own list of what can be inserted, which exists while `panel` is open. For another
  /// document, the list is first switched to it, with the message its own document picker sends.
  async function choosePart(widget, panel, { part: name, tab, configuration, other }) {
    const all = () => attempt(() => [...widget.insertablesGroupsById[panel()]], []), digest = () => attempt(() => btTs.injector.AngularEventService.ensureDigest());
    if (other) {
      if (!(await until(() => all().length && all().every((g) => g.getIsLoaded()), 15000))) stop("BRIDGE_ERROR", "Onshape's list of parts did not load");
      widget.$rootScope.$broadcast("SELECTOR_DOCUMENT_WORKSPACE_VERSION_FILTER_CHANGED", { widgetId: panel(), document: other.document, workspaceOrVersion: other.version, releasedOnly: false, isUserEdit: false });
      const there = () => { digest(); return all().length && all().every((g) => attempt(() => g.getDocument().id) === other.document.id) && all().every((g) => g.getIsLoaded()); };
      if (!(await until(there, 30000, 150))) stop("BRIDGE_ERROR", `Onshape did not list the parts of ${other.text}`);
    }
    const groups = () => all().filter((g) => g.getIsLoaded());
    const isAssembly = (e) => (other ? /assembly/i.test(attempt(() => e.insertable.element.dataType) ?? "") : isAssemblyTab(e.getElementId()));
    const titleOf = (e) => (other ? null : tabName(e.getElementId())) ?? attempt(() => e.getInsertableName().trim());
    const offered = () => groups().flatMap((g) => g.getElementInsertableViewModels().flatMap((e) => [
      ...(isAssembly(e) ? [{ g, v: e, e }] : []), ...(e.getChildViewModels() ?? []).filter((v) => v.insertable?.deterministicId).map((v) => ({ g, v, e }))]))
      .map((x) => ({ ...x, name: x.v.getInsertableName().trim(), tab: titleOf(x.e), tab_id: x.e.getElementId() }));
    const matches = () => offered().filter((x) => x.name === name.trim() && (tab === undefined || x.tab === tab || x.tab_id === tab));
    let last = -1;
    await until(() => { const n = offered().length, still = n > 0 && n === last; last = n; return still; }, 10000, 300);
    const hit = matches();
    if (hit.length > 1) stop("AMBIGUOUS", `${hit.length} parts are named "${name}". Give the tab too.`, { candidates: hit.map((x) => ({ part: x.name, tab: x.tab, tab_id: x.tab_id })) });
    if (!hit.length) stop("NOT_FOUND", `${other ? other.text : "This document"} offers no part or assembly named "${name}"${tab === undefined ? "" : ` in "${tab}"`}`, { offered: offered().map((x) => ({ part: x.name, tab: x.tab })).slice(0, 50) });
    const { g, e } = hit[0];
    let { v } = hit[0];
    if ([v, e].some((x) => attempt(() => x.getHasConfigurations()))) {
      await configure(e, name, configuration);
      if (v !== e) v = matches().find((x) => x.e === e)?.v ?? stop("NOT_FOUND", `This configuration has no part named "${name}"`, { offered: offered().filter((x) => x.e === e).map((x) => ({ part: x.name, tab: x.tab })) });
    } else if (Object.keys(configuration ?? {}).length) stop("INVALID_PARAMETER", `${name} has no configurations`);
    return { name, chosen: [widget.createInsertableSelection(v.insertable, attempt(() => v.getConfigurationForCurrentInsertables()) ?? [])], kinds: attempt(() => g.getFilterBar().getEligibleFilters()) ?? [0] };
  }
  act.insertInstances = (wish, count) => throughInsertPanel((widget, panel) => choosePart(widget, () => panel()?.dialogId, wish), count);

  /// Onshape's Derived feature: it brings a part into the open Part Studio and keeps it linked. Its list of parts opens
  /// for a moment, and the choice is handed to the feature as data.
  act.derivePart = (wish, preview, report) => {
    const spec = findSpec("importDerived"), had = new Set(model().featureIdToFeature.keys()), widget = attempt(() => btTs.injector.SelectItemWidgetService);
    if (!widget) stop("BRIDGE_ERROR", "Onshape's insert functions were not found");
    const reference = (m) => [...(m.parameters ?? [])].find((p) => ["onSelectedReferencesChanged", "openParameterSubdialog", "getSelectItemWidgetId"].every((k) => typeof p[k] === "function"));
    const setPoints = async (c, id) => {
      const p = reference(c.featureModel), panel = () => p.getSelectItemWidgetId();
      try {
        if (!p.getIsParameterSubdialogOpen()) p.openParameterSubdialog(false);
        if (!(await until(panel, 10000))) stop("BRIDGE_ERROR", "Onshape did not open its list of parts");
        const { chosen, name } = await choosePart(widget, panel, wish);
        p.onSelectedReferencesChanged({ newSelections: chosen, userChangedSelection: true });
        const held = () => featureOf(id)?.parameters.some((x) => x.namespace && x.partQuery?.queries?.length);
        if (!(await until(held, 10000))) stop("REGEN_ERROR", `Onshape did not take ${name} into this Part Studio`);
      } finally { attempt(() => p.closeParameterSubdialog()); }
      await until(() => !p.getIsParameterSubdialogOpen(), 3000);
    };
    return throughEditor(() => command("CREATE_FEATURE", "importDerived", attempt(() => spec.getNamespace()) || ""),
      (m) => m.get("featureType") === "importDerived" && !had.has(m.get("featureId")) && !!reference(m), [], preview, { setPoints, report });
  };

  // ---- standard content. Onshape's own service lists it, solves the options and makes the chosen size ----
  const answerOf = (o) => new Promise((done, fail) => o.subscribe({ next: done, error: (e) => fail(new Stop("BRIDGE_ERROR", `Onshape's standard content did not answer: ${attempt(() => e.error.message) ?? attempt(() => e.message) ?? "no reason given"}`)) }));
  /// Its controller belongs to the Insert panel, so it is looked up in the panel's part of the page.
  const contentController = (widget) => {
    const find = (s) => { for (; s; s = s.$$childHead ? find(s.$$childHead) ?? s.$$nextSibling : s.$$nextSibling) if (Object.hasOwn(s, "ctrl") && s.ctrl?.StandardContentService && s.ctrl.doInsertInternal) return s; return null; };
    return find(widget.$rootScope)?.ctrl ?? null;
  };
  let content = null; // kept after the first look: it stays usable when the panel has closed
  const standardContent = async () => {
    if (!content) await throughInsertPanel(async (widget, panel) => {
      content = await until(() => panel() && contentController(widget), 10000) ?? stop("BRIDGE_ERROR", "Onshape's standard content was not found");
      return {};
    }, 0);
    const c = content, from = c.StandardContentService;
    return {
      list: (standard = null, category = null, types = null, type = null) => answerOf(from.getHierarchy({ standard, category, types, type, disableProduction: false })),
      solve: async (id, parameters) => (await answerOf(from.getContentForId(id, c.minimizeComponentSolveData(parameters, null, null), undefined))).parameters ?? stop("BRIDGE_ERROR", "Onshape gave no options for this part"),
    };
  };
  /// Asked for a reference, Onshape's controller hands over the finished part instead of waiting for a click in the view.
  act.insertStandardPart = (id, setOptions, count) => throughInsertPanel(async (widget, panel) => {
    const c = await until(() => panel() && contentController(widget), 10000) ?? stop("BRIDGE_ERROR", "Onshape's standard content was not found");
    const idle = () => c.componentData?.parameters?.length && !c.isContentLoading && !c.isComponentLoading;
    const loaded = async () => { if (!(await until(() => idle() || c.componentError, 20000)) || c.componentError) stop("BRIDGE_ERROR", `Onshape did not load this part${c.componentError ? `: ${c.componentError}` : ""}`); return c.componentData.parameters; };
    c.initializeContent(location.pathname.split("/e/")[1].split("/")[0], id, null, null);
    await setOptions((parameters) => { if (parameters) c.solveComponent(parameters); return loaded(); });
    let chosen = null;
    const end = c.$rootScope.$on("INSERTABLE_REFERENCES_CHANGED", (_, __, x) => { chosen = x?.newSelections ?? null; });
    c.isInsertingComponentReference = true;
    try { c.doInsertInternal(0); await until(() => chosen?.length, 30000); } finally { end(); c.isInsertingComponentReference = false; }
    if (chosen?.length !== 1) stop("BRIDGE_ERROR", "Onshape did not make this part");
    return { name: chosen[0].standardContentDescription || "the part", chosen, kinds: [0] };
  }, count);

  act.organizeInstances = async (action, list, mates) => {
    selectionList().reset([]);
    if (action === "delete") command(mates ? "DELETE_MATE" : "DELETE_ASSEMBLY_NODES", list);
    else if (action === "fix" || action === "unfix") command("TOGGLE_ASSEMBLY_NODE_FIXED", list, action === "fix");
    else if (action === "suppress" || action === "unsuppress") command(mates ? "TOGGLE_MATE_SUPPRESSED" : "TOGGLE_ASSEMBLY_NODE_SUPPRESSED", list, action === "suppress");
    else command("TOGGLE_ASSEMBLY_NODE_VISIBILITY", list, VISIBILITY[action]);
  };
  act.renameInAssembly = async (n, name) => {
    const id = n.getFeatureId();
    btTs.injector.ElementService.getDocumentController().getActiveMateListController().sendRenameMsg({ featureId: id, nodeId: id, elementId: location.pathname.split("/e/")[1].split("/")[0], newName: name,
      isDefaultFeature: attempt(() => n.isDefaultFeature, false), isAuxiliaryDataFeature: attempt(() => n.isAuxiliaryDataFeature(), false) });
  };
