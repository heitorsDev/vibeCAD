  // ---- changing features through Onshape's own functions (part of page.js) ----
  // Nothing here clicks or types. Sketches use the first part too. "Not run live" marks functions that were
  // only read in Onshape's page script (client 1.225).
  const command = (name, ...args) => {
    const id = btTs.commands?.[name] ?? stop("BRIDGE_ERROR", `Onshape no longer has the command ${name}`);
    btTs.getCommandDispatcher().trigger(id, ...args);
  };
  const features = () => attempt(() => btTs.injector.ElementService.getDocumentController().getActiveFeatureListController()) ?? stop("UNAVAILABLE", "The feature list has not loaded yet");
  const openEditor = () => attempt(() => features().getActiveFeatureController());
  const CLOSE = { cancel: 0, accept: 1 }; // Onshape's own codes for how a dialog ends
  async function closeFeature(how) {
    if (!openEditor()) return true;
    features().commitOrCancelAnyPendingEditsAndCloseFeatureDialog(CLOSE[how]);
    const closed = await until(() => !openEditor() && !dialog(), 5000);
    await settled();
    return !!closed;
  }
  const constraintValue = (c) => (c.parameters ?? []).find((p) => p.expression !== undefined && !/^(local|external)/.test(p.parameterId));
  /// Every feature and sketch value. While a feature is open this already shows the draft, and after a cancel
  /// Onshape puts the old values back a moment later. So a cancel is done when this is what it was before.
  const stored = () => JSON.stringify([...model().featureIdToFeature].map(([id, f]) => [id, (f.parameters ?? []).map((p) => [p.parameterId, raw(p)]),
    (f.entities ?? []).map((e) => [e.entityId, e.startParam, e.endParam, e.geometry?.pntX, e.geometry?.pntY, e.geometry?.xCenter, e.geometry?.yCenter, e.geometry?.radius]),
    (f.constraints ?? []).map((k) => [k.entityId, constraintValue(k)?.expression])]));
  const raw = (p) => p.queries ? p.queries.map((q) => [q.featureId ?? null, ...(q.deterministicIds ?? [])]) : p.items ? p.items.map((i) => (i.parameters ?? []).map(raw)) : p.expression ?? p.value ?? null;
  /// Cancels, and says whether everything is confirmed to be as it was.
  const abandon = async (was) => await closeFeature("cancel").catch(() => false) && !!(await until(() => stored() === was, 8000, 100));
  const UNSURE = "vibeCAD could not confirm that everything was put back. Read the model again.";

  // ---- one open feature ----
  const paramOf = (id, param) => attempt(() => model().featureIdToFeature.get(id).parameters.find((p) => p.parameterId === param));

  /// Whether Onshape holds what was asked. A sketch or feature given as geometry is stored as its regions, with
  /// other IDs, so for those only the number and the feature can be compared.
  function holds(p, now, want) {
    if (paramKind(p) !== "geometry") return sameValue(p, plain(now) ?? (paramKind(p) === "boolean" ? false : null), want);
    const queries = now?.queries ?? [];
    if (sameValue(p, plain(now), want)) return true;
    return queries.length === want.length && want.some((id) => !metadata()[id]) && want.filter((id) => metadata()[id]).every((id) => plain(now).includes(id));
  }

  async function setParameter(c, id, { p, v }) {
    const key = p.parameterId, kind = paramKind(p), now = () => paramOf(id, key), done = () => holds(p, now(), v);
    const mine = c.featureModel.getParameter(key) ?? stop("INVALID_PARAMETER", `${key} is not in this feature`);
    if (attempt(() => mine.getIsReadOnly())) stop("INVALID_PARAMETER", `${key} cannot be changed here`);
    if (kind !== "geometry" && done()) return;
    if (kind === "quantity") mine.setQuantityExpression(v);
    else if (kind === "choice") mine.setEnumValue(v); // an unknown option is ignored without an error, hence the check below
    else if (kind === "boolean") { mine.setBooleanValue(v); mine.confirmEditing(); }
    else if (kind === "text") mine.setStringValue(v); // Not run live.
    else if (kind === "geometry") {
      const before = JSON.stringify(raw(now() ?? {}));
      c.setSelectionFocusToParameter(mine);
      selectionList().reset(v.map(pickOf));
      // The number alone proves nothing if as many items were chosen before.
      await until(() => JSON.stringify(raw(now() ?? {})) !== before && done(), 3000);
    } else stop("UNSUPPORTED", `${key} cannot be set by vibeCAD yet`);
    if (!(await until(done, 4000))) stop("INVALID_PARAMETER", `Onshape did not take the value for ${key}`, { stored: label(plain(now())), ...(kind === "geometry" ? { accepts: filter(p.filter) } : {}) });
  }

  /// Opens a feature with `open`, sets its values, waits for the result, then accepts or cancels.
  async function throughEditor(open, ready, rows, preview) {
    const was = stored(), seen = recalculated();
    let id = null;
    try {
      selectionList().reset([]);
      open();
      const c = await until(() => { const x = openEditor(); return x && ready(x.featureModel) ? x : null; }, 10000) ?? stop("BRIDGE_ERROR", "Onshape did not open the feature");
      id = c.featureModel.get("featureId");
      await settled();
      const n = seen.count();
      for (const row of rows) await setParameter(c, id, row);
      if (rows.length) await until(() => seen.count() > n, 2000);
      await settled(300);
      // A new feature starts with an error until its result arrives.
      await until(() => !c.featureModel.getHasRegenError(), 1500);
      if (c.featureModel.getHasRegenError()) stop("REGEN_ERROR", `${attempt(() => c.featureModel.get("regenErrorMsg")) || "Onshape could not build this."} The change was cancelled.`);
      if (preview) {
        const result = { parts: parts().map(({ id, name, box }) => ({ id, name, box })) };
        if (!(await abandon(was))) stop("BRIDGE_ERROR", `The preview was cancelled, but ${UNSURE}`);
        return { preview: result };
      }
      if (!(await closeFeature("accept"))) stop("BRIDGE_ERROR", "Onshape did not accept the feature");
    } catch (e) {
      const clean = (await abandon(was).catch(() => false));
      if (e instanceof Stop && !clean && !e.message.includes(UNSURE)) e.message += ` ${UNSURE}`;
      throw e;
    } finally { seen.end(); }
    // Onshape turns an accept into a cancel when it finds a value invalid, and then takes about half a second to
    // put the old values back. So believe the values only after they have stayed.
    await wait(800);
    await settled();
    const lost = rows.filter((r) => !holds(r.p, paramOf(id, r.p.parameterId), r.v));
    if (!model().featureIdToFeature.has(id) || (rows.length && lost.length === rows.length)) stop("REGEN_ERROR", "Onshape closed the feature without keeping the change. Read the model again.");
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
    else if (action === "suppress" || action === "unsuppress") list.onNodeSuppress([n.getNodeId()], action === "suppress"); // Not run live.
    else list.contextMenuRollbackBarReorder(action === "roll_to_here" ? n : null); // Not run live.
  };

