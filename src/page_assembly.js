  // ---- assemblies (part of page.js, which shares its helpers) ----
  // Internals used here were read and exercised by hand in Onshape 1.225. Anything not seen there
  // is reported as unknown instead of assumed.
  const viewer = () => attempt(() => btTs.injector.ElementService.getCurrentElementCollection().map((e) => e.viewer).find(Boolean))
    ?? stop("UNAVAILABLE", "The 3D view has not loaded yet");
  const views = () => viewer().getModelViewManagers().getManager();
  const own = (n, k) => n.attributes?.[k] ?? attempt(() => n.get(k)) ?? n[k];
  const instanceIds = () => {
    const root = attempt(() => model().definition.assembly.nodeId) ?? stop("UNAVAILABLE", "The assembly is still loading");
    const all = attempt(() => model().collectInstanceNodes()) ?? stop("UNAVAILABLE", "The instances have not loaded yet");
    return all.map(idOf).filter((id) => id && id !== root && own(node(id), "isAssemblyRoot") !== true);
  };
  /// Two copies of one subassembly share the IDs of the parts inside. So such a part's ID is its whole path.
  const INSIDE = "."; // as Onshape writes it itself
  const pathOf = (n) => attempt(() => [...n.getOccurrencePath()], []);
  const idOf = (n) => { const id = own(n, "nodeId") ?? own(n, "id") ?? n.id, p = pathOf(n); return p.length > 1 && p.at(-1) === id ? p.join(INSIDE) : id; };
  const partsInside = (n) => attempt(() => [...n.children], []).filter((k) => ["isPart", "isAssembly"].some((x) => attempt(() => flag(k, x)) === true)).flatMap((k) => [idOf(k), ...partsInside(k)]);
  const allIds = () => instanceIds().flatMap((id) => [id, ...partsInside(node(id))]);
  /// Mates, groups, relations and connectors of this assembly itself, not of its subassemblies.
  const mateIds = () => {
    const all = attempt(() => model().getAllFeaturesOfTypes(specSet().getSpecs().map((s) => s.gbtSpec.featureType))) ?? stop("UNAVAILABLE", "The mates have not loaded yet");
    return all.filter((f) => !f.occurrence?.path?.length).map((f) => f.featureId);
  };
  const mateState = (id) => { const f = attempt(() => model().getAssemblyFeature(id)), t = f?.treeNode; return [id, instanceName(f ?? {}), t?.mateType, [...(t?.mateConnectors ?? [])], attempt(() => f.getIsSuppressed())]; };
  const flag = (n, k) => (typeof n[k] === "function" ? n[k]() : n[k]); // a method on some of Onshape's classes, a value on others
  /// Which instances there are and where. Part of what must be unchanged after a cancel.
  const assemblyState = () => instanceIds().map((id) => [id, matrix(node(id))?.map((x) => Math.round(x * 1e6) + 0) ?? null]);
  const node = (id) => attempt(() => String(id).includes(INSIDE) ? model().getNodeModelFromPath(id.split(INSIDE)) : model().getNodeModelFromNodeId(id)) ?? stop("NOT_FOUND", `There is no instance ${id}`);
  const instanceName = (n) => own(n, "name_") ?? own(n, "displayName_");
  const tabName = (id) => attempt(() => btTs.injector.ElementService.getCurrentElementCollection().map((e) => e.attributes).find((a) => a.elementId === id).name);

  const isAssemblyTab = (id) => id !== own(model(), "elementId") && attempt(() => btTs.injector.ElementService.getCurrentElementCollection().find((e) => e.attributes.elementId === id).isAssembly()) === true;

  /// The instance's place in the assembly: 16 numbers, column by column, in metres.
  function matrix(n) {
    // Without display data Onshape answers "at the origin", which would be a wrong position.
    if (!attempt(() => views().getOccurrenceDisplayData(n.getOccurrence()))) return null;
    const t = attempt(() => views().getOccurrenceTransform(n.getOccurrence()));
    const m = t && attempt(() => [...(t.data ?? t)]);
    return m?.length === 16 && m.every(Number.isFinite) ? m : null;
  }
  function position(n) {
    const t = matrix(n);
    if (!t) return unknown("its position is not loaded in the view");
    return { origin: mm3(t.slice(12, 15)), x_axis: unit3(t.slice(0, 3)), y_axis: unit3(t.slice(4, 7)), z_axis: unit3(t.slice(8, 11)) };
  }
  /// The space an instance takes up in the assembly, so that parts inside one another can be noticed.
  const boxOf = (n) => {
    const b = matrix(n) && attempt(() => views().getOccurrenceBounds(n.getOccurrence())), box = b?.min && b.max && { min: mm3(b.min), max: mm3(b.max) };
    return box && [...box.min, ...box.max].every(Number.isFinite) ? box : unknown("its geometry is not loaded in the view");
  };
  /// The same place or direction, seen from the assembly.
  function inAssemblyOf(n, e) {
    const t = matrix(n);
    if (!t) return unknown("the position of the instance is not loaded in the view");
    const turn = (v) => [0, 1, 2].map((i) => t[i] * v[0] + t[4 + i] * v[1] + t[8 + i] * v[2]), out = {};
    if (Array.isArray(e.centre)) out.centre = turn(e.centre).map((x, i) => +(x + t[12 + i] * 1000).toFixed(4) + 0);
    for (const k of ["facing", "axis"]) if (Array.isArray(e[k])) out[k] = unit3(turn(e[k]));
    return out;
  }
  /// The configuration an instance really has, by parameter ID. Standard content shows its size in its name instead.
  const configurationOf = (n) => {
    const v = attempt(() => flag(n, "isStandardContent")) === true ? null : attempt(() => views().getOccurrenceDisplayData(n.getOccurrence()).fullElementId.microversionIdAndConfiguration.configurationParameterIdToValue);
    const rows = Object.entries(v ?? {}).map(([k, x]) => [k, x?.value ?? null]);
    return rows.length ? Object.fromEntries(rows) : null;
  };
  const failure = (n) => (own(n, "hasRegenError") ? own(n, "regenErrorMsg") || "failed" : null);
  const state = (f, why) => { const v = attempt(f); return typeof v === "boolean" ? v : unknown(why); };
  function instance(id) {
    const n = node(id), path = pathOf(n), doc = own(n, "documentId");
    return {
      id, name: instanceName(n), kind: attempt(() => flag(n, "isAssembly")) === true ? "assembly" : attempt(() => flag(n, "isPart")) === true ? "part" : "other",
      ...(attempt(() => flag(n, "isStandardContent")) === true ? { standard_content: true } : {}),
      part_id: attempt(() => n.getPartId()), from: doc ? { document_id: doc } : { tab: tabName(own(n, "elementId")), tab_id: own(n, "elementId") },
      ...(path.length > 1 ? { inside: path.slice(0, -1).join(INSIDE) } : {}),
      fixed: state(() => n.getFixed(), "Onshape did not say"), suppressed: state(() => n.getIsSuppressed(), "Onshape did not say"),
      hidden: state(() => flag(n, "isHidden"), "Onshape did not say"), position: position(n), box: boxOf(n), ...(configurationOf(n) ? { configuration: configurationOf(n) } : {}), ...(failure(n) ? { error: failure(n) } : {}),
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
  const MOST = 200;
  read.get_assembly = () => {
    need("Assembly");
    const all = allIds();
    return { place: place(), sizes: "mm", instances: all.slice(0, MOST).map(instance), mates: mates(),
      ...(all.length > MOST ? { note: `Only the first ${MOST} of ${all.length} instances are listed.` } : {}) };
  };

  function findInstance(ref) {
    const all = allIds(), named = all.includes(ref) ? [ref] : all.filter((id) => instanceName(node(id)) === ref);
    const top = named.filter((id) => !id.includes(INSIDE)), found = top.length ? top : named;
    if (!found.length) stop("NOT_FOUND", `There is no instance "${ref}"`, { instances: all.map((id) => ({ id, name: instanceName(node(id)) })) });
    if (found.length > 1) stop("AMBIGUOUS", `${found.length} instances are named "${ref}". Use an ID.`, { candidates: found });
    return node(found[0]);
  }

  /// Runs f with the geometry of one instance in place of the open Part Studio's. f must not wait.
  function within(n, f) {
    // Onshape finds the geometry by occurrence: two sizes of one screw share a tab, but not their geometry.
    const name = instanceName(n), found = attempt(() => views().getPartStudioDataFromOccurrence(n.getOccurrence())), part = attempt(() => n.getPartId());
    if (attempt(() => flag(n, "isAssembly")) === true) stop("INVALID_PARAMETER", `${name} is a subassembly. Name one of the parts inside it.`, { parts: partsInside(n).map((id) => ({ id, name: instanceName(node(id)) })) });
    if (!found?.bodyComponent || !part) stop("UNAVAILABLE", `The geometry of ${name} is not loaded yet, or it is suppressed. Try again in a few seconds.`);
    scope = { studio: found, occurrence: n.getOccurrence(), part, name };
    try { return f(); } finally { scope = null; }
  }

  // ---- insert ----
  plans.insert_instance = ({ part, count = 1, tab, configuration }) => {
    need("Assembly"); checkFree();
    if (typeof part !== "string" || !part.trim()) stop("INVALID_PARAMETER", "part must be the name of a part or assembly in this document");
    if (tab !== undefined && typeof tab !== "string") stop("INVALID_PARAMETER", "tab must be the name or ID of a tab");
    if (!Number.isInteger(count) || count < 1 || count > 50) stop("INVALID_PARAMETER", "count must be a whole number from 1 to 50");
    if (configuration !== undefined && (!configuration || typeof configuration !== "object" || Array.isArray(configuration))) stop("INVALID_PARAMETER", "configuration must be an object of name: value");
    const setup = Object.entries(configuration ?? {}).map(([k, v]) => `${k} ${v}`).join(", ");
    return { ...where(), subjects: ["current_document"], count, changes: [{ what: "Insert from this document", from: "", to: `${count > 1 ? `${count} × ` : ""}${part}${tab ? ` from ${tabName(tab) ?? tab}` : ""}${setup ? `, ${setup}` : ""}` }] };
  };
  edits.insert_instance = async (a) => {
    const { count } = plans.insert_instance(a);
    if (a.preview) stop("UNSUPPORTED", "Inserting has no preview");
    const now = await act.insertInstances(a.part, count, a.tab, a.configuration);
    if (now.length !== count) stop("BRIDGE_ERROR", `Expected ${count} new instances but found ${now.length}. Read the assembly again.`);
    return { applied: true, instances: now.map(instance), note: "They are free to move until they are fixed or mated.",
      undo: { tool: "organize_instances", args: { action: "delete", items: now } } };
  };

  // ---- Onshape's standard content: screws, nuts, washers and the like ----
  const shelfNames = (list) => [...(list ?? [])];
  const pick = (given, list, what) => {
    const same = list.filter((x) => x === given), found = same.length ? same : list.filter((x) => x.toLowerCase() === String(given).trim().toLowerCase());
    return found.length === 1 ? found[0] : stop("NOT_FOUND", `Standard content has no ${what} "${given}"`, { choices: list });
  };
  const titled = (p) => { if (p.valueFieldType !== 4) return p.defaultValue; return attempt(() => JSON.parse(p.defaultValue).displayName); };
  const choicesOf = (p) => p.valueFieldType === 4 ? shelfNames(p.parameterValues).map((x) => attempt(() => JSON.parse(x).displayName)).filter(Boolean) : shelfNames(p.parameterValues);
  const optionRow = (p) => ({ name: p.displayName, value: titled(p) ?? null, ...(choicesOf(p).length > 1 ? { choices: choicesOf(p) } : {}) });
  const settable = (all) => all.filter((p) => p.visible && (p.isDrivingConfiguration || !p.isCustomParameter));

  /// Finds the part and sets its options one after another: which lengths exist depends on the size chosen before.
  /// `solve` asks Onshape for the options that remain with the given values.
  async function standardPart({ standard, category, group, part, options = {} }) {
    for (const [k, v] of Object.entries({ standard, category, group, part })) if (typeof v !== "string" || !v.trim()) stop("INVALID_PARAMETER", `${k} must be a name from find_standard_part`);
    if (!options || typeof options !== "object" || Array.isArray(options)) stop("INVALID_PARAMETER", "options must be an object of name: value");
    const ask = await standardContent();
    const s = pick(standard, shelfNames((await ask.list()).standard), "standard"), c = pick(category, shelfNames((await ask.list(s)).category), "category");
    const g = pick(group, shelfNames((await ask.list(s, c)).types), "group"), name = pick(part, shelfNames((await ask.list(s, c, g)).type), "part");
    const id = (await ask.list(s, c, g, name)).componentDocumentId ?? stop("BRIDGE_ERROR", `Onshape did not say where ${name} is`);
    const { all, given } = await withOptions((p) => ask.solve(id, p), options);
    return { id, name, standard: s, given, rows: settable(all) };
  }
  async function withOptions(solve, options) {
    let all = await solve(null);
    const find = (key) => settable(all).find((p) => p.displayName.toLowerCase() === key.toLowerCase() || p.parameterId === key) ?? stop("NOT_FOUND", `There is no option "${key}"`, { options: settable(all).map(optionRow) });
    // In Onshape's order, so that a size comes before the lengths it allows.
    const wanted = Object.entries(options).map(([k, v]) => [find(k).parameterId, String(v)]).sort((a, b) => all.findIndex((p) => p.parameterId === a[0]) - all.findIndex((p) => p.parameterId === b[0]));
    for (const [id, v] of wanted) {
      const p = find(id), i = choicesOf(p).findIndex((x) => String(x).toLowerCase() === v.trim().toLowerCase());
      if (i < 0) stop("INVALID_PARAMETER", `${p.displayName} cannot be "${v}" here`, { choices: choicesOf(p) });
      if (p.defaultValue === p.parameterValues[i]) continue;
      p.defaultValue = p.parameterValues[i];
      all = await solve(all);
    }
    for (const [id, v] of wanted) if (String(titled(find(id))).toLowerCase() !== v.trim().toLowerCase()) stop("INVALID_PARAMETER", `Onshape does not offer this combination: ${find(id).displayName} became ${titled(find(id))}`, { options: settable(all).map(optionRow) });
    return { all, given: wanted.map(([id]) => ({ name: find(id).displayName, value: titled(find(id)) })) };
  }
  read.find_standard_part = async (a) => {
    need("Assembly"); checkFree();
    const { standard, category, group, part } = a;
    if (part !== undefined) {
      const found = await standardPart(a);
      return { standard: found.standard, part: found.name, options: found.rows.map(optionRow), note: "Choices depend on the options before them. Give the ones you know in options to see what remains." };
    }
    const ask = await standardContent(), standards = shelfNames((await ask.list()).standard);
    if (standard === undefined) return { standards };
    const s = pick(standard, standards, "standard"), categories = shelfNames((await ask.list(s)).category);
    if (category === undefined) return { standard: s, categories };
    const c = pick(category, categories, "category"), all = shelfNames((await ask.list(s, c)).types), groups = group === undefined ? all : [pick(group, all, "group")];
    return { standard: s, category: c, groups: await Promise.all(groups.map(async (g) => ({ group: g, parts: shelfNames((await ask.list(s, c, g)).type) }))) };
  };
  plans.insert_standard_part = async (a) => {
    need("Assembly"); checkFree();
    const { count = 1 } = a;
    if (!Number.isInteger(count) || count < 1 || count > 50) stop("INVALID_PARAMETER", "count must be a whole number from 1 to 50");
    const found = await standardPart(a), open = found.rows.filter((p) => p.isDrivingConfiguration && !p.isCustomParameter && choicesOf(p).length > 1 && !found.given.some((x) => x.name === p.displayName));
    // Onshape starts with what was used last, which is not a choice anybody made now.
    if (open.length) stop("INVALID_PARAMETER", `Choose ${open.map((p) => p.displayName).join(" and ")} too`, { options: open.map(optionRow) });
    return { ...where(), subjects: ["standard_content"], count, found,
      changes: [{ what: "Insert from Onshape's standard content", from: "", to: `${count > 1 ? `${count} × ` : ""}${found.name}, ${found.given.map((x) => `${x.name} ${x.value}`).join(", ")}` }] };
  };
  edits.insert_standard_part = async (a) => {
    if (a.preview) stop("UNSUPPORTED", "Inserting has no preview");
    const { count, found } = await plans.insert_standard_part(a);
    const now = await act.insertStandardPart(found.id, (solve) => withOptions(solve, a.options), count);
    if (now.length !== count) stop("BRIDGE_ERROR", `Expected ${count} new instances but found ${now.length}. Read the assembly again.`);
    return { applied: true, instances: now.map(instance), note: "They are free to move until they are fixed or mated.",
      undo: { tool: "organize_instances", args: { action: "delete", items: now } } };
  };

  // ---- mates ----
  // Onshape's inference codes. All of them have been used in a real mate.
  const POINTS = {
    face_centre: { code: 2, on: ["face"] }, circle_centre: { code: 3, on: ["edge"] }, edge_midpoint: { code: 4, on: ["edge"] },
    axis_top: { code: 5, on: ["face"] }, axis_middle: { code: 6, on: ["face"] }, axis_bottom: { code: 7, on: ["face"] }, vertex: { code: 1, on: ["vertex"] },
  };
  function side(x, label) {
    if (!x || typeof x !== "object") stop("INVALID_PARAMETER", `${label} needs an instance and an item`);
    const n = findInstance(x.instance);
    if (attempt(() => n.getIsSuppressed()) === true) stop("INVALID_PARAMETER", `${instanceName(n)} is suppressed`);
    const { id, e } = within(n, () => { const id = resolve(x.item, label); return { id, e: entity(id) }; });
    const at = x.at ?? "face_centre", p = POINTS[at] ?? stop("INVALID_PARAMETER", `${label}.at must be one of ${Object.keys(POINTS).join(", ")}`);
    if (!p.on.includes(e.kind)) stop("INVALID_PARAMETER", `${label}: ${at} needs a ${p.on.join(" or ")}, but ${id} is a ${e.kind ?? "thing of unknown kind"}`);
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
    return { ...where(), subjects: [String(type).toLowerCase()], affects: sides.map((s) => instanceName(s.n)), sides, rows,
      changes: [{ what: `Add ${String(type).toLowerCase()} mate`, from: sides[0].text, to: sides[1].text }, ...rows.filter((r) => r.p.parameterId !== "mateType").map((r) => ({ what: r.p.parameterName, from: "default", to: label(r.v) }))] };
  };
  edits.add_mate = async (a) => {
    const { sides, rows } = plans.add_mate(a), before = new Set(mates().map((m) => m.id));
    const where0 = sides.map((s) => position(s.n));
    const { preview } = await act.addMate({ type: rows.find((r) => r.p.parameterId === "mateType").v, sides, rows, preview: a.preview,
      report: () => ({ positions: sides.map((s) => ({ name: instanceName(s.n), position: position(s.n), box: boxOf(s.n) })) }) });
    if (preview) return { applied: false, preview };
    const added = await until(() => { const now = mates().filter((m) => !before.has(m.id)); return now.length ? now : null; }, 5000);
    if (added?.length !== 1) stop("BRIDGE_ERROR", `Expected one new mate but found ${added?.length ?? 0}. Read the assembly again.`);
    // The type can be read from the list. Other values need the mate to be opened once more.
    const more = rows.filter((r) => r.p.parameterId !== "mateType"), kept = more.length ? await act.readMate(added[0].id) : {};
    const wrong = rows.filter((r) => (r.p.parameterId === "mateType" ? added[0].mate_type !== r.v : kept && !holds(r.p, kept[r.p.parameterId], r.v))).map((r) => r.p.parameterId);
    return { applied: true, mate: added[0], ...(!kept ? { warning: "The mate was added, but its values could not be read back." } : wrong.length ? { warning: `Stored differently: ${wrong.join(", ")}` } : {}), instances: sides.map((s, i) => ({ name: instanceName(s.n), before: where0[i], after: position(s.n), box: boxOf(s.n) })),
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
