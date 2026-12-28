  // ---- assemblies (part of page.js, which shares its helpers) ----
  // Internals used here were read and exercised by hand in Onshape 1.225. Anything not seen there
  // is reported as unknown instead of assumed.
  const viewer = () => attempt(() => btTs.injector.ElementService.getCurrentElementCollection().map((e) => e.viewer).find(Boolean))
    ?? stop("UNAVAILABLE", "The 3D view has not loaded yet");
  const own = (n, k) => n.attributes?.[k] ?? attempt(() => n.get(k));
  const rowOf = (id) => document.querySelector(`.os-list-item[data-id="${CSS.escape(id)}"]`);
  const instanceIds = () => {
    const root = attempt(() => model().definition.assembly.nodeId);
    const ids = [...document.querySelectorAll(".os-list-item.is-instance[data-id]")].map((e) => e.dataset.id);
    if (!ids.length) stop("UNAVAILABLE", "The instance list is not on screen, or the assembly is still loading");
    return ids.filter((id) => id !== root && own(node(id), "isAssemblyRoot") !== true);
  };
  const node = (id) => attempt(() => model().getNodeModelFromNodeId(id)) ?? stop("NOT_FOUND", `There is no instance ${id}`);
  const instanceName = (n) => own(n, "name_") ?? own(n, "displayName_");
  const tabName = (id) => attempt(() => btTs.injector.ElementService.getCurrentElementCollection().map((e) => e.attributes).find((a) => a.elementId === id).name);

  /// Where the part's own origin is. The view lists parts by part ID only, so with several copies
  /// of one part it is not known which is which.
  function position(n) {
    const part = attempt(() => n.getPartId());
    const at = attempt(() => [...viewer().getBodyManager().occurrences].filter(([k]) => String(k).split(".").slice(1).join(".") === part), []);
    const copies = instanceIds().filter((id) => attempt(() => node(id).getPartId()) === part).length;
    if (!part || at.length !== 1 || copies !== 1) return unknown(copies > 1 ? "several instances share this part ID, so their positions cannot be told apart" : "its position is not loaded in the view");
    const t = attempt(() => [...at[0][1].getOccurrenceData().transform]);
    if (t?.length !== 16) return unknown("its position is not loaded in the view");
    return { origin: mm3(t.slice(12, 15)), x_axis: unit3(t.slice(0, 3)), y_axis: unit3(t.slice(4, 7)), z_axis: unit3(t.slice(8, 11)) };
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
      hidden: state(() => n.isHidden(), "Onshape did not say"), position: position(n), ...(failure(n) ? { error: failure(n) } : {}),
    };
  }
  function mates() {
    const ids = [...document.querySelectorAll(".os-list-item.is-mate-item[data-id]")].map((e) => [e.dataset.id, e.getAttribute("feature-type")]);
    const all = ids.map(([id, type]) => ({ id, type, f: attempt(() => model().getAssemblyFeature(id)) }));
    const parts = new Set(all.flatMap(({ f }) => attempt(() => [...f.treeNode.mateConnectors], [])));
    return all.filter(({ id }) => !parts.has(id)).map(({ id, type, f }) => {
      const joined = attempt(() => f.children.flatMap((c) => [...c.treeNode.occurrences]));
      return {
        id, name: f?.name_ ?? null, type, ...(type === "mate" ? { mate_type: f?.treeNode?.mateType ?? unknown("not loaded") } : {}),
        connects: joined?.length ? joined.map((i) => ({ id: i, name: attempt(() => instanceName(model().getNodeModelFromNodeId(i))) })) : unknown("its connectors could not be read"),
        ...(f?.hasRegenError ? { error: f.regenErrorMsg || "failed" } : {}),
      };
    });
  }
  read.get_assembly = () => {
    need("Assembly");
    return { place: place(), sizes: "mm", instances: instanceIds().map(instance), mates: mates(),
      note: "Lists what Onshape's instance list has loaded. Parts inside a closed subassembly may be missing." };
  };

  function findInstance(ref) {
    const all = instanceIds(), found = all.includes(ref) ? [ref] : all.filter((id) => instanceName(node(id)) === ref);
    if (!found.length) stop("NOT_FOUND", `There is no instance "${ref}"`, { instances: all.map((id) => ({ id, name: instanceName(node(id)) })) });
    if (found.length > 1) stop("AMBIGUOUS", `${found.length} instances are named "${ref}". Use an ID.`, { candidates: found });
    return node(found[0]);
  }
  const idOf = (n) => own(n, "nodeId") ?? own(n, "id") ?? n.id;

  /// Runs f with the geometry of one instance in place of the open Part Studio's. f must not wait.
  function within(n, f) {
    const name = instanceName(n), key = `${own(n, "elementId")}-${own(n, "microversionId")}`;
    const found = Object.values(viewer().getModelViewManagers().modelViewManagers).filter(Boolean).map((m) => m.partStudios?.[key]).find((s) => s?.bodyComponent);
    const part = attempt(() => n.getPartId());
    if (!found || !part) stop("UNAVAILABLE", `The geometry of ${name} is not loaded, or it is a subassembly or a configured part the bridge cannot read yet`);
    scope = { studio: found, occurrence: n.getOccurrence(), part, name };
    try { return f(); } finally { scope = null; }
  }

  // ---- insert ----
  plans.insert_instance = ({ part }) => {
    need("Assembly"); checkFree();
    if (typeof part !== "string" || !part.trim()) stop("INVALID_PARAMETER", "part must be the name of a part in this document");
    return { ...where(), subjects: ["current_document"], changes: [{ what: "Insert from this document", from: "", to: part }] };
  };
  edits.insert_instance = async (a) => {
    plans.insert_instance(a);
    if (a.preview) stop("UNSUPPORTED", "Inserting has no preview");
    const before = new Set(instanceIds());
    const added = () => { const now = instanceIds().filter((id) => !before.has(id)); return now.length ? now : null; };
    await act.insertPart(a.part, added);
    await settled();
    const now = added() ?? [];
    if (now.length !== 1) stop("BRIDGE_ERROR", `Expected one new instance but found ${now.length}. Read the assembly again.`);
    return { applied: true, instance: instance(now[0]), note: "It is at the origin and free to move until it is fixed or mated.",
      undo: { tool: "organize_instances", args: { action: "delete", item: now[0] } } };
  };

  // ---- mates ----
  // Onshape's inference codes. Only "tried" ones have been used in a real mate.
  const POINTS = {
    face_centre: { code: 2, on: ["face"], tried: true }, circle_centre: { code: 3, on: ["edge"] }, edge_midpoint: { code: 4, on: ["edge"] },
    axis_top: { code: 5, on: ["face"] }, axis_middle: { code: 6, on: ["face"] }, axis_bottom: { code: 7, on: ["face"] }, vertex: { code: 1, on: ["vertex"] },
  };
  function side(x, label) {
    if (!x || typeof x !== "object") stop("INVALID_PARAMETER", `${label} needs an instance and an item`);
    const n = findInstance(x.instance);
    if (attempt(() => n.getIsSuppressed()) === true) stop("INVALID_PARAMETER", `${instanceName(n)} is suppressed`);
    const { id, e } = within(n, () => { const id = resolve(x.item, label); return { id, e: entity(id) }; });
    const at = x.at ?? "face_centre", p = POINTS[at] ?? stop("INVALID_PARAMETER", `${label}.at must be one of ${Object.keys(POINTS).join(", ")}`);
    if (!p.on.includes(e.kind)) stop("INVALID_PARAMETER", `${label}: ${at} needs a ${p.on.join(" or ")}, but ${id} is a ${e.kind ?? "thing of unknown kind"}`);
    if (!p.tried && !__OSB_PENDING__) stop("UNSUPPORTED", `${at} has not been checked in real Onshape yet. Use a face centre, or ask the user to add the mate.`);
    return { n, id, code: p.code, text: `${at.replace("_", " ")} of ${e.shape ?? ""} ${e.kind} ${id} on ${instanceName(n)}` };
  }
  plans.add_mate = ({ type = "FASTENED", first, second, parameters = {} }) => {
    need("Assembly"); checkFree();
    const spec = findSpec("mate"), g = spec.gbtSpec;
    const sides = [side(first, "first"), side(second, "second")];
    if (idOf(sides[0].n) === idOf(sides[1].n)) stop("INVALID_PARAMETER", "A mate needs two different instances");
    if (!parameters || typeof parameters !== "object" || Array.isArray(parameters)) stop("INVALID_PARAMETER", "parameters must be an object of id: value");
    for (const k of Object.keys(parameters)) {
      const p = g.parameters.find((x) => x.parameterId === k);
      if (k === "mateType" || (p && paramKind(p) === "geometry")) stop("INVALID_PARAMETER", `Set ${k} with type, first and second`);
    }
    const defaults = Object.fromEntries(g.parameters.map((p) => [p.parameterId, p.defaultValue ? value(p.defaultValue, false) : undefined]));
    const rows = checkAll(spec, { mateType: type, ...parameters }, defaults);
    return { ...where(), subjects: [String(type).toLowerCase()], affects: sides.map((s) => instanceName(s.n)), sides, rows, defaults,
      changes: [{ what: `Add ${String(type).toLowerCase()} mate`, from: sides[0].text, to: sides[1].text }, ...rows.filter((r) => r.p.parameterId !== "mateType").map((r) => ({ what: r.p.parameterName, from: "default", to: label(r.v) }))] };
  };
  edits.add_mate = async (a) => {
    const { sides, rows, defaults } = plans.add_mate(a), before = new Set(mates().map((m) => m.id));
    const where0 = sides.map((s) => position(s.n));
    const moved = await act.addMate({ sides, rows, base: defaults, preview: a.preview,
      report: () => ({ positions: sides.map((s) => ({ name: instanceName(s.n), position: position(s.n) })) }) });
    if (a.preview) return { applied: false, preview: moved };
    const added = await until(() => { const now = mates().filter((m) => !before.has(m.id)); return now.length ? now : null; }, 5000);
    if (added?.length !== 1) stop("BRIDGE_ERROR", `Expected one new mate but found ${added?.length ?? 0}. Read the assembly again.`);
    return { applied: true, mate: added[0], instances: sides.map((s, i) => ({ name: instanceName(s.n), before: where0[i], after: position(s.n) })),
      undo: { tool: "organize_instances", args: { action: "delete", item: added[0].id } } };
  };

  // ---- instance list ----
  const INSTANCE = {
    fix: { test: (n) => n.getFixed(), undo: "unfix" }, unfix: { test: (n) => !n.getFixed(), undo: "fix" },
    suppress: { test: (n) => n.getIsSuppressed(), undo: "unsuppress" }, unsuppress: { test: (n) => !n.getIsSuppressed(), undo: "suppress" },
    hide: { test: (n) => n.isHidden(), undo: "show" }, show: { test: (n) => !n.isHidden(), undo: "hide" },
    delete: { always: true },
  };
  plans.organize_instances = ({ action, item }) => {
    need("Assembly"); checkFree();
    const o = INSTANCE[action] ?? stop("INVALID_PARAMETER", `action must be one of ${Object.keys(INSTANCE).join(", ")}`);
    const mate = mates().find((m) => m.id === item || m.name === item);
    if (mate) {
      if (action !== "delete") stop("UNSUPPORTED", "Mates can only be deleted by the bridge for now");
      return { ...where(), subjects: [action], always_ask: true, id: mate.id, name: mate.name, o, changes: [{ what: `delete mate ${mate.name}`, from: "", to: "" }] };
    }
    const n = findInstance(item);
    if (attempt(() => n.getOccurrencePath().length, 1) > 1) stop("UNSUPPORTED", "It is inside a subassembly. Change it in that assembly's own tab.");
    if (o.test && attempt(() => o.test(n)) === true) stop("INVALID_PARAMETER", `${instanceName(n)} is already so`);
    return { ...where(), subjects: [action], always_ask: !!o.always, affects: [instanceName(n)], id: idOf(n), name: instanceName(n), n, o, changes: [{ what: `${action} ${instanceName(n)}`, from: "", to: "" }] };
  };
  edits.organize_instances = async (a) => {
    const { id, name, n, o } = plans.organize_instances(a);
    if (a.preview) stop("UNSUPPORTED", "This action has no preview");
    await act.organizeInstance(a.action, id, name);
    const done = a.action === "delete" ? () => !rowOf(id) : () => o.test(node(id));
    if (!(await until(done, 5000))) stop("BRIDGE_ERROR", "Onshape did not apply it, or the bridge could not confirm it. Read the assembly again.");
    await settled();
    return { applied: true, ...(a.action === "delete" ? { deleted: name } : { instance: instance(id) }),
      ...(n && o.undo ? { undo: { tool: "organize_instances", args: { action: o.undo, item: id } } } : { undo_note: "The bridge cannot revert this. The user can press Ctrl+Z." }) };
  };

