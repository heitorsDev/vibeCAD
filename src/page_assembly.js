  // ---- assemblies (part of page.js, which shares its helpers) ----
  // Internals used here were read and exercised by hand in Onshape 1.225. Anything not seen there
  // is reported as unknown instead of assumed.
  const viewer = () => attempt(() => btTs.injector.ElementService.getCurrentElementCollection().map((e) => e.viewer).find(Boolean))
    ?? stop("UNAVAILABLE", "The 3D view has not loaded yet");
  const own = (n, k) => n.attributes?.[k] ?? attempt(() => n.get(k)) ?? n[k];
  const instanceIds = () => {
    const root = attempt(() => model().definition.assembly.nodeId) ?? stop("UNAVAILABLE", "The assembly is still loading");
    const all = attempt(() => model().collectInstanceNodes()) ?? stop("UNAVAILABLE", "The instances have not loaded yet");
    return all.map(idOf).filter((id) => id && id !== root && own(node(id), "isAssemblyRoot") !== true);
  };
  const idOf = (n) => own(n, "nodeId") ?? own(n, "id") ?? n.id;
  /// Mates, groups, relations and connectors of this assembly itself, not of its subassemblies.
  const mateIds = () => {
    const all = attempt(() => model().getAllFeaturesOfTypes(specSet().getSpecs().map((s) => s.gbtSpec.featureType))) ?? stop("UNAVAILABLE", "The mates have not loaded yet");
    return all.filter((f) => !f.occurrence?.path?.length).map((f) => f.featureId);
  };
  const mateState = (id) => { const f = attempt(() => model().getAssemblyFeature(id)), t = f?.treeNode; return [id, instanceName(f ?? {}), t?.mateType, [...(t?.mateConnectors ?? [])], attempt(() => f.getIsSuppressed())]; };
  const flag = (n, k) => (typeof n[k] === "function" ? n[k]() : n[k]); // a method on some of Onshape's classes, a value on others
  /// Which instances there are and where. Part of what must be unchanged after a cancel.
  const assemblyState = () => instanceIds().map((id) => [id, matrix(node(id))?.map((x) => Math.round(x * 1e6) + 0) ?? null]);
  const node = (id) => attempt(() => model().getNodeModelFromNodeId(id)) ?? stop("NOT_FOUND", `There is no instance ${id}`);
  const instanceName = (n) => own(n, "name_") ?? own(n, "displayName_");
  const tabName = (id) => attempt(() => btTs.injector.ElementService.getCurrentElementCollection().map((e) => e.attributes).find((a) => a.elementId === id).name);

  const isAssemblyTab = (id) => id !== own(model(), "elementId") && attempt(() => btTs.injector.ElementService.getCurrentElementCollection().find((e) => e.attributes.elementId === id).isAssembly()) === true;

  /// The instance's place in the assembly: 16 numbers, column by column, in metres.
  function matrix(n) {
    const t = attempt(() => viewer().getModelViewManagers().getManager().getOccurrenceTransform(n.getOccurrence()));
    const m = t && attempt(() => [...(t.data ?? t)]);
    return m?.length === 16 && m.every(Number.isFinite) ? m : null;
  }
  function position(n) {
    const t = matrix(n);
    if (!t) return unknown("its position is not loaded in the view");
    return { origin: mm3(t.slice(12, 15)), x_axis: unit3(t.slice(0, 3)), y_axis: unit3(t.slice(4, 7)), z_axis: unit3(t.slice(8, 11)) };
  }
  /// The same place or direction, seen from the assembly.
  function inAssemblyOf(n, e) {
    const t = matrix(n);
    if (!t) return unknown("the position of the instance is not loaded in the view");
    const turn = (v) => [0, 1, 2].map((i) => t[i] * v[0] + t[4 + i] * v[1] + t[8 + i] * v[2]), out = {};
    if (Array.isArray(e.centre)) out.centre = turn(e.centre).map((x, i) => +(x + t[12 + i] * 1000).toFixed(4) + 0);
    for (const k of ["facing", "axis"]) if (Array.isArray(e[k])) out[k] = unit3(turn(e[k]));
    return out;
  }
  const failure = (n) => (own(n, "hasRegenError") ? own(n, "regenErrorMsg") || "failed" : null);
  const state = (f, why) => { const v = attempt(f); return typeof v === "boolean" ? v : unknown(why); };
  function instance(id) {
    const n = node(id), path = attempt(() => [...n.getOccurrencePath()]), doc = own(n, "documentId");
    return {
      id, name: instanceName(n), kind: attempt(() => n.isAssembly()) === true ? "assembly" : attempt(() => n.isPart()) === true ? "part" : "other",
      part_id: attempt(() => n.getPartId()), from: doc ? { document_id: doc } : { tab: tabName(own(n, "elementId")), tab_id: own(n, "elementId") }, path,
      ...(path?.length > 1 ? { inside: attempt(() => instanceName(node(path.at(-2)))) } : {}),
      fixed: state(() => n.getFixed(), "Onshape did not say"), suppressed: state(() => n.getIsSuppressed(), "Onshape did not say"),
      hidden: state(() => flag(n, "isHidden"), "Onshape did not say"), position: position(n), ...(failure(n) ? { error: failure(n) } : {}),
    };
  }
  function mates() {
    const all = mateIds().map((id) => { const f = attempt(() => model().getAssemblyFeature(id)); return { id, f, type: attempt(() => f.getFeatureType()) ?? attempt(() => f.treeNode.getFeatureType()) ?? null }; });
    const parts = new Set(all.flatMap(({ f }) => attempt(() => [...f.treeNode.mateConnectors], [])));
    return all.filter(({ id }) => !parts.has(id)).map(({ id, type, f }) => {
      const joined = attempt(() => f.children.flatMap((c) => [...c.treeNode.occurrences]));
      return {
        id, name: attempt(() => instanceName(f)), type, suppressed: state(() => f.getIsSuppressed(), "Onshape did not say"), ...(type === "mate" ? { mate_type: f?.treeNode?.mateType ?? unknown("not loaded") } : {}),
        connects: joined?.length ? joined.map((i) => ({ id: i, name: attempt(() => instanceName(model().getNodeModelFromNodeId(i))) })) : unknown("its connectors could not be read"),
        ...(f?.hasRegenError ? { error: f.regenErrorMsg || "failed" } : {}),
      };
    });
  }
  read.get_assembly = () => {
    need("Assembly");
    return { place: place(), sizes: "mm", instances: instanceIds().map(instance), mates: mates(),
      note: "Parts inside a subassembly may be missing." };
  };

  function findInstance(ref) {
    const all = instanceIds(), found = all.includes(ref) ? [ref] : all.filter((id) => instanceName(node(id)) === ref);
    if (!found.length) stop("NOT_FOUND", `There is no instance "${ref}"`, { instances: all.map((id) => ({ id, name: instanceName(node(id)) })) });
    if (found.length > 1) stop("AMBIGUOUS", `${found.length} instances are named "${ref}". Use an ID.`, { candidates: found });
    return node(found[0]);
  }

  /// Runs f with the geometry of one instance in place of the open Part Studio's. f must not wait.
  function within(n, f) {
    const name = instanceName(n), key = `${own(n, "elementId")}-${own(n, "microversionId")}`;
    const found = Object.values(viewer().getModelViewManagers().modelViewManagers).filter(Boolean).map((m) => m.partStudios?.[key]).find((s) => s?.bodyComponent);
    const part = attempt(() => n.getPartId());
    if (!found || !part) stop("UNAVAILABLE", `The geometry of ${name} is not loaded, or it is a subassembly or a configured part vibeCAD cannot read yet`);
    scope = { studio: found, occurrence: n.getOccurrence(), part, name };
    try { return f(); } finally { scope = null; }
  }

  // ---- insert ----
  plans.insert_instance = ({ part, count = 1, tab }) => {
    need("Assembly"); checkFree();
    if (typeof part !== "string" || !part.trim()) stop("INVALID_PARAMETER", "part must be the name of a part or assembly in this document");
    if (tab !== undefined && typeof tab !== "string") stop("INVALID_PARAMETER", "tab must be the name or ID of a tab");
    if (!Number.isInteger(count) || count < 1 || count > 50) stop("INVALID_PARAMETER", "count must be a whole number from 1 to 50");
    return { ...where(), subjects: ["current_document"], count, changes: [{ what: "Insert from this document", from: "", to: `${count > 1 ? `${count} × ` : ""}${part}${tab ? ` from ${tabName(tab) ?? tab}` : ""}` }] };
  };
  edits.insert_instance = async (a) => {
    const { count } = plans.insert_instance(a);
    if (a.preview) stop("UNSUPPORTED", "Inserting has no preview");
    const now = await act.insertInstances(a.part, count, a.tab);
    if (now.length !== count) stop("BRIDGE_ERROR", `Expected ${count} new instances but found ${now.length}. Read the assembly again.`);
    return { applied: true, instances: now.map(instance), note: "They are free to move until they are fixed or mated.",
      undo: { tool: "organize_instances", args: { action: "delete", items: now } } };
  };

  // ---- mates ----
  // Onshape's inference codes. Only "tried" ones have been used in a real mate.
  const POINTS = {
    face_centre: { code: 2, on: ["face"], tried: true }, circle_centre: { code: 3, on: ["edge"], tried: true }, edge_midpoint: { code: 4, on: ["edge"] },
    axis_top: { code: 5, on: ["face"], tried: true }, axis_middle: { code: 6, on: ["face"], tried: true }, axis_bottom: { code: 7, on: ["face"] }, vertex: { code: 1, on: ["vertex"] },
  };
  const TRIED_TYPES = ["FASTENED", "SLIDER", "CYLINDRICAL"]; // added and undone in real Onshape
  function side(x, label) {
    if (!x || typeof x !== "object") stop("INVALID_PARAMETER", `${label} needs an instance and an item`);
    const n = findInstance(x.instance);
    if (attempt(() => n.getIsSuppressed()) === true) stop("INVALID_PARAMETER", `${instanceName(n)} is suppressed`);
    const { id, e } = within(n, () => { const id = resolve(x.item, label); return { id, e: entity(id) }; });
    const at = x.at ?? "face_centre", p = POINTS[at] ?? stop("INVALID_PARAMETER", `${label}.at must be one of ${Object.keys(POINTS).join(", ")}`);
    if (!p.on.includes(e.kind)) stop("INVALID_PARAMETER", `${label}: ${at} needs a ${p.on.join(" or ")}, but ${id} is a ${e.kind ?? "thing of unknown kind"}`);
    if (!p.tried && !__OSB_PENDING__) stop("UNSUPPORTED", `${at} has not been checked in real Onshape yet. Use one of ${Object.keys(POINTS).filter((k) => POINTS[k].tried).join(", ")}, or ask the user to add the mate.`);
    return { n, id, code: p.code, text: `${at.replace("_", " ")} of ${e.shape ?? ""} ${e.kind} ${id} on ${instanceName(n)}` };
  }
  plans.add_mate = ({ type = "FASTENED", first, second, parameters = {} }) => {
    need("Assembly"); checkFree();
    const spec = findSpec("mate"), g = spec.gbtSpec;
    const sides = [side(first, "first"), side(second, "second")];
    if (idOf(sides[0].n) === idOf(sides[1].n)) stop("INVALID_PARAMETER", "A mate needs two different instances");
    if (!parameters || typeof parameters !== "object" || Array.isArray(parameters)) stop("INVALID_PARAMETER", "parameters must be an object of id: value");
    if (!__OSB_PENDING__ && g.parameters.find((p) => p.parameterId === "mateType")?.options.includes(type) && !TRIED_TYPES.includes(type)) stop("UNSUPPORTED", `${type} mates have not been checked in real Onshape yet. Use one of ${TRIED_TYPES.join(", ")}, or ask the user to add it.`);
    if (!__OSB_PENDING__ && Object.keys(parameters).length) stop("UNSUPPORTED", "Offsets, limits and other mate parameters have not been checked in real Onshape yet");
    for (const k of Object.keys(parameters)) {
      const p = g.parameters.find((x) => x.parameterId === k);
      if (k === "mateType" || (p && paramKind(p) === "geometry")) stop("INVALID_PARAMETER", `Set ${k} with type, first and second`);
    }
    const defaults = Object.fromEntries(g.parameters.map((p) => [p.parameterId, p.defaultValue ? value(p.defaultValue, false) : undefined]));
    const rows = checkAll(spec, { mateType: type, ...parameters }, defaults);
    return { ...where(), subjects: [String(type).toLowerCase()], affects: sides.map((s) => instanceName(s.n)), sides, rows,
      changes: [{ what: `Add ${String(type).toLowerCase()} mate`, from: sides[0].text, to: sides[1].text }, ...rows.filter((r) => r.p.parameterId !== "mateType").map((r) => ({ what: r.p.parameterName, from: "default", to: label(r.v) }))] };
  };
  edits.add_mate = async (a) => {
    const { sides, rows } = plans.add_mate(a), before = new Set(mates().map((m) => m.id));
    const where0 = sides.map((s) => position(s.n));
    const { preview } = await act.addMate({ type: rows.find((r) => r.p.parameterId === "mateType").v, sides, rows, preview: a.preview,
      report: () => ({ positions: sides.map((s) => ({ name: instanceName(s.n), position: position(s.n) })) }) });
    if (preview) return { applied: false, preview };
    const added = await until(() => { const now = mates().filter((m) => !before.has(m.id)); return now.length ? now : null; }, 5000);
    if (added?.length !== 1) stop("BRIDGE_ERROR", `Expected one new mate but found ${added?.length ?? 0}. Read the assembly again.`);
    // The type can be read from the list. Other values need the mate to be opened once more.
    const more = rows.filter((r) => r.p.parameterId !== "mateType"), kept = more.length ? await act.readMate(added[0].id) : {};
    const wrong = rows.filter((r) => (r.p.parameterId === "mateType" ? added[0].mate_type !== r.v : kept && !holds(r.p, kept[r.p.parameterId], r.v))).map((r) => r.p.parameterId);
    return { applied: true, mate: added[0], ...(!kept ? { warning: "The mate was added, but its values could not be read back." } : wrong.length ? { warning: `Stored differently: ${wrong.join(", ")}` } : {}), instances: sides.map((s, i) => ({ name: instanceName(s.n), before: where0[i], after: position(s.n) })),
      undo_note: "Undo deletes the mate. The parts stay where they are now.", undo: { tool: "organize_instances", args: { action: "delete", items: [added[0].id] } } };
  };

  // ---- instance list ----
  const INSTANCE = {
    fix: { test: (n) => n.getFixed(), undo: "unfix", parts: true }, unfix: { test: (n) => !n.getFixed(), undo: "fix", parts: true },
    suppress: { test: (n) => n.getIsSuppressed(), undo: "unsuppress" }, unsuppress: { test: (n) => !n.getIsSuppressed(), undo: "suppress" },
    hide: { test: (n) => flag(n, "isHidden"), undo: "show", parts: true }, show: { test: (n) => !flag(n, "isHidden"), undo: "hide", parts: true },
    rename: {}, delete: { always: true },
  };
  const VISIBILITY = { hide: 1, show: 2 }; // Onshape's own numbers, read live
  plans.organize_instances = ({ action, items, name }) => {
    need("Assembly"); checkFree();
    const o = Object.hasOwn(INSTANCE, action) ? INSTANCE[action] : stop("INVALID_PARAMETER", `action must be one of ${Object.keys(INSTANCE).join(", ")}`);
    if (!Array.isArray(items) || !items.length || items.some((x) => typeof x !== "string")) stop("INVALID_PARAMETER", "items must be a list of IDs or exact names");
    const all = mates(), found = items.map((x) => {
      const hit = all.filter((m) => m.id === x), named = hit.length ? hit : all.filter((m) => m.name === x);
      if (named.length > 1) stop("AMBIGUOUS", `${named.length} mates are named "${x}". Use an ID.`, { candidates: named.map((m) => m.id) });
      return named.length ? { id: named[0].id, mate: true, n: node(named[0].id), name: named[0].name } : (() => { const n = findInstance(x); return { id: idOf(n), mate: false, n, name: instanceName(n) }; })();
    });
    if (new Set(found.map((f) => f.id)).size !== found.length) stop("INVALID_PARAMETER", "items contains the same thing twice");
    const mate = found[0].mate;
    if (found.some((f) => f.mate !== mate)) stop("INVALID_PARAMETER", "Change instances and mates in separate calls");
    if (!mate && action === "rename") stop("UNSUPPORTED", "An instance is named after its part. Rename the part in its Part Studio.");
    if (mate && o.parts) stop("UNSUPPORTED", `A mate cannot be changed with ${action} here`);
    if (action === "rename" && (found.length !== 1 || typeof name !== "string" || !name.trim() || name.length > 200)) stop("INVALID_PARAMETER", "rename needs one item and a name");
    for (const f of found) {
      if (!mate && attempt(() => f.n.getOccurrencePath().length, 1) > 1) stop("UNSUPPORTED", `${f.name} is inside a subassembly. Change it in that assembly's own tab.`);
      if (o.test && attempt(() => o.test(f.n)) === true) stop("INVALID_PARAMETER", `${f.name} is already so`);
    }
    return { ...where(), subjects: [action], always_ask: !!o.always, affects: found.map((f) => f.name), found, mate, o,
      changes: found.map((f) => ({ what: `${action} ${mate ? "mate " : ""}${f.name}`, from: "", to: action === "rename" ? name : "" })) };
  };
  edits.organize_instances = async (a) => {
    const { found, mate, o } = plans.organize_instances(a), ids = found.map((f) => f.id);
    if (a.preview) stop("UNSUPPORTED", "This action has no preview");
    if (a.action === "rename") await act.renameInAssembly(found[0].n, a.name);
    else await act.organizeInstances(a.action, found.map((f) => f.n), mate);
    const alive = () => new Set(mate ? mateIds() : instanceIds());
    const done = a.action === "delete" ? () => { const now = alive(); return ids.every((id) => !now.has(id)); }
      : a.action === "rename" ? () => instanceName(node(ids[0])) === a.name
      : () => ids.every((id) => o.test(node(id)));
    if (!(await until(done, 5000))) stop("BRIDGE_ERROR", "Onshape did not apply it, or vibeCAD could not confirm it. Read the assembly again.");
    await settled();
    const undo = a.action === "rename" ? { action: "rename", items: ids, name: found[0].name } : o.undo ? { action: o.undo, items: ids } : null;
    return { applied: true, ...(a.action === "delete" ? { deleted: found.map((f) => f.name) } : mate ? { mates: mates().filter((m) => ids.includes(m.id)) } : { instances: ids.map(instance) }),
      ...(undo ? { undo: { tool: "organize_instances", args: undo } } : { undo_note: "vibeCAD cannot revert this. The user can press Ctrl+Z." }) };
  };
