// The tools, as they run inside the Onshape page. Together with adapter.js, this is the only code
// that knows Onshape's internals. Reading uses the page's own data; changes go through Onshape's
// dialogs with real input, so Onshape validates them.
(() => {
  if (window !== window.top) return;
  const allowed = __OSB_HOSTS__;
  const host = location.hostname;
  if (!allowed.some((h) => host === h || host.endsWith("." + h))) return;

  // ---- basics ----
  class Stop extends Error {
    constructor(code, message, data) { super(message); this.code = code; this.data = data; }
  }
  const stop = (code, message, data) => { throw new Stop(code, message, data); };
  const attempt = (f, fallback = null) => { try { return f() ?? fallback; } catch { return fallback; } };
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  const until = async (f, limit = 5000, step = 40) => {
    const end = Date.now() + limit;
    for (;;) {
      const v = attempt(f);
      if (v) return v;
      if (Date.now() > end) return null;
      await wait(step);
    }
  };
  const unknown = (reason) => ({ unknown: true, reason });
  const visible = (e) => !!e && e.getClientRects().length > 0;
  const mm = (metres) => +(metres * 1000).toFixed(4);
  const mm3 = (v) => [...v].slice(0, 3).map(mm);
  const unit3 = (v) => [...v].slice(0, 3).map((x) => +(+x).toFixed(5) + 0);
  const short = (name) => String(name ?? "").replace(/^bsedit\.GBT/, "");

  // Real keyboard and mouse input, performed by the bridge. It only answers while a tool runs.
  const pending = new Map();
  let inputs = 0;
  const input = (...steps) => new Promise((yes, no) => {
    const id = ++inputs;
    pending.set(id, { yes, no });
    window.__osbInput(JSON.stringify({ id, steps }));
    setTimeout(() => { if (pending.delete(id)) no(new Stop("BRIDGE_ERROR", "The bridge did not perform the input")); }, 8000);
  });

  // ---- where things live in the page ----
  const mgr = () => window.btTs?.selectionMgr ?? stop("UNAVAILABLE", "Onshape is still loading");
  const model = () => attempt(() => mgr().getElementModelForUsage(0)) ?? stop("UNSUPPORTED", "This tab has no model to read");
  const kindOfTab = () => {
    const m = attempt(() => mgr().getElementModelForUsage(0));
    if (visible(document.querySelector(".ace_editor"))) return "Feature Studio";
    if (attempt(() => m.isAssembly())) return "Assembly";
    if (attempt(() => m.isPartStudio())) return "Part Studio";
    if (attempt(() => m.isVariableStudio())) return "Variable Studio";
    return null;
  };
  const need = (kind) => { if (kindOfTab() !== kind) stop("UNSUPPORTED", `This needs a ${kind} tab. The open tab is: ${kindOfTab() ?? "another type"}`); };
  const selectionList = () => mgr().getAllSelectionLists().find((l) => l._listName === "selectionList");
  // Onshape keeps several view managers; a preview lives in another one than the finished model.
  let scope = null; // one instance of an assembly, while its geometry is being read
  const studio = () => {
    if (scope) return scope.studio;
    const all = Object.values(model().viewer.getModelViewManagers().modelViewManagers).map((m) => m?.displayedPartStudio).filter(Boolean);
    const bodies = (s) => Object.keys(s.bodyComponent.idToMetaData).length;
    return all.sort((a, b) => bodies(b) - bodies(a))[0] ?? stop("UNAVAILABLE", "The 3D model has not loaded yet");
  };
  const metadata = () => studio().bodyComponent.idToMetaData;
  const selectionOf = (id) => btTs.selection.createSelectionFromDeterministicId(id, scope?.occurrence);
  const place = () => {
    const cut = document.title.lastIndexOf(" | ");
    return { document: document.title.slice(0, cut), tab: document.title.slice(cut + 3) };
  };

  // ---- geometry ----
  const yes = (s, method) => attempt(() => s[method]()) === true;
  const SURFACES = [["isPlanarFace", "plane"], ["isCylinder", "cylinder"], ["isCone", "cone"], ["isSphere", "sphere"], ["isTorus", "torus"], ["isRevolved", "revolved"], ["isExtruded", "extruded"]];

  function circle(p) {
    // Circle through three spread-out points of the displayed edge.
    const n = p.length / 3, at = (i) => [p[3 * i], p[3 * i + 1], p[3 * i + 2]];
    const sub = (a, b) => a.map((x, i) => x - b[i]), dot = (a, b) => a.reduce((s, x, i) => s + x * b[i], 0);
    const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
    const a = at(0);
    let b = a, c = a, best = 0;
    for (let i = 0; i < n; i++) { const d = sub(at(i), a), v = dot(d, d); if (v > best) { best = v; b = at(i); } }
    best = 0;
    for (let i = 0; i < n; i++) { const v = cross(sub(b, a), sub(at(i), a)), s = dot(v, v); if (s > best) { best = s; c = at(i); } }
    const ab = sub(b, a), ac = sub(c, a), normal = cross(ab, ac), nn = dot(normal, normal);
    if (!nn) return null;
    const t1 = cross(normal, ab).map((x) => x * dot(ac, ac)), t2 = cross(ac, normal).map((x) => x * dot(ab, ab));
    const toCentre = t1.map((x, i) => (x + t2[i]) / (2 * nn));
    const centre = a.map((x, i) => x + toCentre[i]), length = Math.sqrt(nn);
    return { centre, radius: Math.sqrt(dot(toCentre, toCentre)), axis: normal.map((x) => x / length) };
  }

  /// One face, edge, vertex or part, described so it can be recognised again. Sizes are in mm.
  function entity(id) {
    const m = metadata()[id];
    if (!m) return null;
    const s = selectionOf(id), g = m.geometries?.[0];
    const out = { id, kind: null, shape: null, part: m.bodyMetaData?.name ?? null, part_id: m.bodyId ?? null };
    const f = m.featureIds?.[0];
    out.feature = f ? featureName(f) : null;
    out.feature_id = f ?? null;
    if (yes(s, "isFace")) {
      out.kind = "face";
      out.shape = SURFACES.find(([k]) => yes(s, k))?.[1] ?? "other";
      const p = g?.surfaceParameters;
      if (out.shape === "plane") out.facing = attempt(() => unit3(s.getPlanarNormal().data ?? s.getPlanarNormal()));
      if (out.shape === "cylinder" && p?.length >= 10) {
        out.radius = mm(p[9]);
        out.axis = unit3(p.slice(3, 6));
        out.axis_point = mm3(p);
      }
    } else if (yes(s, "isEdge")) {
      out.kind = "edge";
      out.shape = yes(s, "isLine") ? "line" : yes(s, "isCircle") ? "circle" : yes(s, "isEllipse") ? "ellipse" : yes(s, "isSpline") ? "spline" : "other";
      const pts = m.meshIncrement?.points;
      if (out.shape === "circle") {
        const c = pts?.length >= 9 ? attempt(() => circle(pts)) : null;
        if (c) Object.assign(out, { radius: mm(c.radius), centre: mm3(c.centre), axis: unit3(c.axis), closed: g?.isClosed ?? null });
        else out.radius = unknown("the edge is not loaded in the view");
      }
    } else if (yes(s, "isVertex")) out.kind = "vertex";
    const b = attempt(() => studio().getEntityBounds(id));
    if (b?.min && Number.isFinite(b.min[0])) {
      const lo = mm3(b.min), hi = mm3(b.max);
      out.centre ??= lo.map((x, i) => +((x + hi[i]) / 2).toFixed(4));
      if (out.kind !== "vertex") out.box = { min: lo, max: hi };
      if (out.shape === "line") out.length = +Math.hypot(...lo.map((x, i) => hi[i] - x)).toFixed(4);
    } else out.centre ??= unknown("the position is not loaded in the view");
    return out;
  }

  const partIds = () => attempt(() => [...studio().bodyComponent.getBodyIds()], []);
  function parts() {
    const s = studio();
    return partIds().map((id) => s.retrieveBodyMetaData(id)).filter((b) => b && !yes(b, "getIsFromSketch")).map((b) => ({
      id: b.id, name: b.name, type: yes(b, "isSolidBody") ? "solid" : yes(b, "isSheetBody") ? "surface" : yes(b, "isWireBody") ? "curve" : "other",
      box: attempt(() => ({ min: mm3(b.bounds.min), max: mm3(b.bounds.max) })),
    }));
  }

  const AXES = { "+x": [1, 0, 0], "-x": [-1, 0, 0], "+y": [0, 1, 0], "-y": [0, -1, 0], "+z": [0, 0, 1], "-z": [0, 0, -1] };
  const near = (a, b, tolerance) => typeof a === "number" && Math.abs(a - b) <= tolerance;

  /// Finds what a reference means now: by ID, else by description. Never picks between candidates.
  function resolve(ref, field) {
    if (scope && typeof ref === "string") return metadata()[ref]?.bodyId === scope.part ? ref : stop("NOT_FOUND", `${scope.name} has no geometry with the ID ${ref}. Query it again.`);
    if (typeof ref === "string") {
      const e = entity(ref);
      if (e) return ref;
      const node = attempt(() => findFeature(ref));
      if (node) return ref;
      if (partIds().includes(ref) || planeName(ref)) return ref;
      stop("NOT_FOUND", `Nothing in the model has the ID ${ref}${field ? ` (for ${field})` : ""}. Query again.`);
    }
    if (!ref || typeof ref !== "object") stop("INVALID_PARAMETER", `${field}: give IDs or references from query_geometry`);
    const same = (e) => e && ["kind", "shape", "part", "feature_id"].every((k) => ref[k] === undefined || ref[k] === e[k])
      && ["radius", "length"].every((k) => typeof ref[k] !== "number" || near(e[k], ref[k], 0.01))
      && ["centre", "facing"].every((k) => !Array.isArray(ref[k]) || (Array.isArray(e[k]) && ref[k].every((x, i) => near(e[k][i], x, 0.01))));
    if (ref.id && same(entity(ref.id)) && (!scope || metadata()[ref.id].bodyId === scope.part)) return ref.id;
    if (ref.kind === undefined || (ref.centre === undefined && ref.radius === undefined)) stop("NOT_FOUND", `${field ?? "The reference"} no longer matches the model. Query again.`);
    const found = Object.keys(metadata()).map((i) => entity(i)).filter((e) => same(e) && (!scope || e.part_id === scope.part));
    if (found.length === 1) return found[0].id;
    if (!found.length) stop("NOT_FOUND", `${field ?? "The reference"} no longer matches anything in the model. Query again.`);
    stop("AMBIGUOUS", `${found.length} items match. Choose one, or ask the user to pick.`, { candidates: found.slice(0, 20) });
  }

  // ---- features ----
  // While a document loads, its feature list looks empty. That must never read as "no features".
  const nodes = () => {
    const m = model(), all = m.getNodes?.() ?? m.nodes;
    if (!all?.length || m.featuresInitialized === false) stop("UNAVAILABLE", "The document is still loading. Try again in a few seconds.");
    return all;
  };
  const nodeName = (n) => attempt(() => n.get("name")) ?? n.attributes?.name ?? null;
  const featureName = (id) => attempt(() => nodeName(model().getNodeModelFromFeatureId(id))) ?? attempt(() => model().featureIdToFeature.get(id).name);
  const featureNodes = () => nodes().filter((n) => n.getIsFeature?.() || n.getIsFolder?.());

  function findFeature(ref) {
    const all = featureNodes().filter((n) => n.getFeatureId?.() === ref || nodeName(n) === ref);
    if (!all.length) stop("NOT_FOUND", `There is no feature "${ref}"`, { features: featureNodes().map(nodeName) });
    if (all.length > 1) stop("AMBIGUOUS", `${all.length} features are named "${ref}". Use an ID.`, { candidates: all.map((n) => n.getFeatureId()) });
    return all[0];
  }

  const specSet = () => attempt(() => btTs.elements.featureSpecs.FeatureSpecManager.getSingleton().getFeatureSpecSetForCurrentElement())
    ?? stop("UNAVAILABLE", "Feature definitions have not loaded yet");
  const specKey = (s) => {
    const g = s.gbtSpec;
    const ns = attempt(() => s.getNamespace()) || g.namespace || "";
    return ns && !yes(s, "isFromStandardLibrary") ? `${ns}::${g.featureType}` : g.featureType;
  };
  function findSpec(type) {
    const all = specSet().getSpecs();
    const exact = all.filter((s) => specKey(s) === type);
    const found = exact.length ? exact : all.filter((s) => s.gbtSpec.featureType === type || attempt(() => s.getDisplayName()) === type);
    if (found.length === 1) return found[0];
    if (!found.length) stop("NOT_FOUND", `There is no feature type "${type}" in this tab. Use list_feature_types.`);
    stop("AMBIGUOUS", `${found.length} feature types match "${type}". Use the full type.`, { candidates: found.map((s) => ({ type: specKey(s), name: s.getDisplayName() })) });
  }
  const specFor = (f) => attempt(() => specSet().getFeatureSpec(f)) ?? attempt(() => {
    const all = specSet().getSpecs().filter((s) => s.gbtSpec.featureType === f.featureType);
    return all.length === 1 ? all[0] : all.find((s) => (s.gbtSpec.namespace || "") === (f.namespace || ""));
  });

  const CLASS = { ParameterSpecBoolean: "boolean", ParameterSpecQuery: "geometry", ParameterSpecEnum: "choice", ParameterSpecQuantity: "quantity", ParameterSpecString: "text", ParameterSpecArray: "list" };
  const paramKind = (p) => CLASS[short(p.getMessageName())] ?? null;

  /// Does this field apply, given the other values? null when the rule cannot be read.
  function applies(c, values) {
    if (!c) return true;
    if (c.children) {
      const r = c.children.map((x) => applies(x, values));
      if (c.operation === 0) return r[0] === null ? null : !r[0];
      if (c.operation === 1) return r.includes(false) ? false : r.includes(null) ? null : true;
      if (c.operation === 2) return r.includes(true) ? true : r.includes(null) ? null : false;
      return null;
    }
    if (c.parameterId !== undefined && c.value !== undefined && short(attempt(() => c.getMessageName())).includes("Equal")) {
      const v = values[c.parameterId];
      return v === undefined ? null : String(v) === String(c.value);
    }
    if (short(attempt(() => c.getMessageName())) === "ParameterVisibilityCondition") return true; // the empty rule
    return /AlwaysHidden/i.test(attempt(() => c.getMessageName(), "")) ? false : null;
  }
  function rule(c) {
    if (!c || short(attempt(() => c.getMessageName())) === "ParameterVisibilityCondition") return null;
    if (c.children) {
      const r = c.children.map(rule);
      return c.operation === 0 ? `not ${r[0]}` : `(${r.join(c.operation === 1 ? " and " : " or ")})`;
    }
    return c.parameterId !== undefined && c.value !== undefined ? `${c.parameterId} = ${c.value}` : `[${short(attempt(() => c.getMessageName(), "unknown rule"))}]`;
  }

  function value(p, full) {
    const kind = short(attempt(() => p.getMessageName()));
    if (p.queries) return full ? p.queries.map(query) : { selected: p.queries.length };
    if (p.items) return p.items.map((i) => Object.fromEntries((i.parameters ?? []).map((x) => [x.parameterId, value(x, full)])));
    if (p.expression !== undefined) return p.expression || (p.value !== undefined ? `${p.value} ${p.units ?? ""}`.trim() : null);
    if (p.value !== undefined) return p.value;
    return kind.includes("Boolean") ? false : unknown(`values of type ${kind || "unknown"} cannot be read yet`);
  }
  function query(q) {
    const ids = q.deterministicIds?.length ? [...q.deterministicIds] : null;
    const out = {};
    if (ids) out.ids = ids;
    if (q.featureId) { out.feature = featureName(q.featureId); out.feature_id = q.featureId; }
    if (ids) out.now = ids.map((i) => attempt(() => entity(i))).map((e, i) => e ? { id: e.id, kind: e.kind, shape: e.shape, part: e.part } : planeName(ids[i]) ?? { id: ids[i], gone_or_consumed: true });
    if (!ids && !q.featureId) return unknown(`a ${short(attempt(() => q.getMessageName()))} reference`);
    return out;
  }
  // Planes, sketches and other features are selected through their row in the list.
  const pickOf = (id) => metadata()[id] ? selectionOf(id)
    : attempt(() => nodes().find((x) => attempt(() => x.getSelection(model().viewer).getDeterministicId()) === id || x.getFeatureId?.() === id).getSelection(model().viewer)) ?? selectionOf(id);
  const planeName = (id) => {
    const n = nodes().find((x) => attempt(() => x.getSelection(model().viewer).getDeterministicId()) === id);
    return n ? { id, kind: "feature", name: nodeName(n) } : null;
  };
  const values = (f) => Object.fromEntries((f.parameters ?? []).map((p) => [p.parameterId, value(p, false)]));

  const LIMITS = (p) => (p.ranges ?? []).map((r) => ({ unit: r.units || null, min: r.minValue, max: r.maxValue, default: r.defaultValue }));
  function describeParam(p) {
    const kind = paramKind(p);
    const out = { id: p.parameterId, label: p.parameterName, kind: kind ?? unknown(`${short(p.getMessageName())} fields cannot be set yet`) };
    if (kind === "choice") out.options = Object.fromEntries(p.options.map((o, i) => [o, p.optionNames?.[i] ?? null]));
    if (kind === "quantity") {
      out.limits = LIMITS(p).filter((r) => [null, "millimeter", "inch", "degree"].includes(r.unit));
      if (!out.limits.length) out.limits = LIMITS(p).slice(0, 2);
    }
    if (kind === "geometry") {
      out.accepts = filter(p.filter);
      if (p.maxNumberOfPicks > 0) out.max_picks = p.maxNumberOfPicks;
    }
    if (kind === "list") out.item_fields = (p.parameters ?? []).map((x) => ({ id: x.parameterId, label: x.parameterName, kind: paramKind(x) }));
    if (p.defaultValue && kind !== "geometry") out.default = value(p.defaultValue, false);
    const r = rule(p.visibilityCondition);
    if (r) out.only_when = r;
    return out;
  }
  const ENTITY = { 0: "vertex", 1: "edge", 2: "face", 3: "part" };
  function filter(f) {
    if (!f) return null;
    const name = short(attempt(() => f.getMessageName())).replace(/Filter/g, "");
    if (/^(And|Or)/.test(name)) return `(${filter(f.operand1)} ${name.startsWith("And") ? "and" : "or"} ${filter(f.operand2)})`;
    if (/^Not/.test(name)) return `not ${filter(f.operand ?? f.operand1)}`;
    if (f.entityType !== undefined) return ENTITY[f.entityType] ?? `entity code ${f.entityType}`;
    const extra = Object.entries(f).filter(([k, v]) => !/^_|nodeId/.test(k) && typeof v !== "object").map(([k, v]) => `${k}=${v}`);
    return name + (extra.length ? `[${extra.join(",")}]` : "");
  }

  function errorsByFeature() {
    const out = new Map(), e = attempt(() => model().regenErrors);
    if (!e) return null;
    for (const x of e.errors ?? []) out.set(x.featureId ?? x.nodeId ?? out.size, x.message ?? x.errorMessage ?? attempt(() => x.getMessage()) ?? "failed");
    return out;
  }
  const problem = (n) => {
    const t = attempt(() => n.getRegenErrorMsg()) ?? attempt(() => n.get("regenError"));
    return typeof t === "string" ? t || null : t ? attempt(() => t.message ?? t.getMessage?.()) ?? "failed" : null;
  };
  const featureRow = (n, i) => ({
    index: i, id: n.getFeatureId?.() ?? null, name: nodeName(n), type: n.getIsFolder?.() ? "folder" : attempt(() => n.getFeatureType()),
    suppressed: attempt(() => n.getIsSuppressed(), false), hidden: attempt(() => n.isHidden(), false),
    ...(problem(n) ? { error: problem(n) } : {}),
  });

  // ---- read tools ----
  const read = {};

  read.get_model = () => {
    need("Part Studio");
    const m = model(), all = nodes(), bar = attempt(() => m.getRollbackBarNodeIndex(), -1);
    const list = all.map((n, i) => [n, i]).filter(([n]) => n.getIsFeature?.() || n.getIsFolder?.());
    const variables = [...m.featureIdToFeature.values()].filter((f) => f.featureType === "assignVariable")
      .map((f) => { const v = values(f); return { name: v.name, value: v.value ?? v.lengthValue ?? v.angleValue ?? v.numberValue ?? v.anyValue ?? null, feature_id: f.featureId }; });
    return {
      place: place(), sizes: "mm", features: list.map(([n, i]) => ({ ...featureRow(n, i), ...(bar >= 0 && i > bar ? { rolled_back: true } : {}) })),
      rolled_back_to_end: bar < 0 ? null : bar >= Math.max(...list.map(([, i]) => i)), parts: parts(), variables,
      errors: attempt(() => m.regenErrors.errors.length),
    };
  };

  read.get_feature = ({ feature }) => {
    const n = findFeature(feature), id = n.getFeatureId();
    const f = model().featureIdToFeature.get(id);
    if (!f) return { ...featureRow(n), parameters: unknown("built-in reference geometry has no parameters") };
    const spec = specFor(f), now = values(f);
    const rows = f.parameters.map((p) => {
      const d = spec?.gbtSpec.parameters.find((x) => x.parameterId === p.parameterId);
      return { id: p.parameterId, label: d?.parameterName ?? null, value: value(p, true), active: d ? applies(d.visibilityCondition, now) : null };
    });
    return {
      ...featureRow(n), definition: spec ? specKey(spec) : unknown("its definition is not loaded in this tab"),
      parameters: rows.filter((r) => r.active !== false), inactive: rows.filter((r) => r.active === false).map((r) => r.id),
      created: Object.keys(metadata()).filter((k) => metadata()[k].featureIds?.includes(id)).length + " faces, edges and points exist now",
    };
  };

  read.list_feature_types = ({ search }) => {
    const words = (search ?? "").toLowerCase();
    const all = specSet().getSpecs().map((s) => ({ type: specKey(s), name: attempt(() => s.getDisplayName()), custom: !yes(s, "isFromStandardLibrary") }))
      .filter((s) => !words || `${s.type} ${s.name}`.toLowerCase().includes(words));
    return { count: all.length, types: all };
  };

  read.describe_feature_type = ({ type }) => {
    const s = findSpec(type), g = s.gbtSpec;
    const list = g.parameters.map(describeParam);
    return { type: specKey(s), name: s.getDisplayName(), custom: !yes(s, "isFromStandardLibrary"), description: g.featureTypeDescription || null,
      parameters: list, cannot_set: list.filter((p) => typeof p.kind === "object").map((p) => p.id) };
  };

  read.query_geometry = (a) => {
    if (a.instance === undefined) { need("Part Studio"); return query_geometry(a); }
    if (!__OSB_PENDING__) stop("UNSUPPORTED", "Reading the geometry of an instance has not been checked in real Onshape yet");
    need("Assembly");
    if (a.part || a.feature) stop("INVALID_PARAMETER", "With an instance, part and feature do not apply");
    const n = findInstance(a.instance), id = idOf(n);
    const out = within(n, () => query_geometry(a));
    out.items.forEach((e) => { e.instance = id; delete e.feature; delete e.feature_id; });
    return { ...out, sizes: "mm, in the part's own coordinates. get_assembly has the instance's position" };
  };
  const query_geometry = (a) => {
    const dir = a.facing ? AXES[String(a.facing).toLowerCase()] ?? stop("INVALID_PARAMETER", "facing must be one of +X -X +Y -Y +Z -Z") : null;
    const far = a.furthest ? AXES[String(a.furthest).toLowerCase()] ?? stop("INVALID_PARAMETER", "furthest must be one of +X -X +Y -Y +Z -Z") : null;
    const feature = a.feature ? findFeature(a.feature).getFeatureId() : null;
    if (a.part && !parts().some((p) => p.id === a.part || p.name === a.part)) stop("NOT_FOUND", `There is no part "${a.part}"`, { parts: parts().map((p) => p.name) });
    const all = (a.ids ?? Object.keys(metadata())).map((i) => entity(i)).filter((e) => e && (!scope || e.part_id === scope.part));
    if (scope && all.length && !all.some((e) => e.kind)) stop("UNAVAILABLE", "The geometry of this instance could not be read");
    let found = all.filter((e) =>
      (!a.kind || e.kind === a.kind) && (!a.shape || e.shape === a.shape) && (!a.part || e.part === a.part || e.part_id === a.part)
      && (!feature || metadata()[e.id].featureIds?.includes(feature))
      && (a.radius_mm === undefined || near(e.radius, a.radius_mm, 0.01))
      && (!dir || (e.facing && dir.reduce((s, x, i) => s + x * e.facing[i], 0) > 0.9999)));
    let blind = 0;
    if (far && found.length) {
      const at = (e) => (Array.isArray(e.centre) ? far.reduce((s, x, i) => s + x * e.centre[i], 0) : null);
      blind = found.filter((e) => at(e) === null).length;
      const best = Math.max(...found.map(at).filter((x) => x !== null));
      found = found.filter((e) => near(at(e), best, 0.001));
    }
    const limit = Math.min(a.limit ?? 30, 200);
    return { sizes: "mm", total: found.length, items: found.slice(0, limit), ...(found.length > limit ? { truncated: true } : {}),
      ...(blind ? { warning: `${blind} items have no known position and were left out of the comparison` } : {}) };
  };

  // Names checked against real sketches; other codes are reported as codes.
  const CONSTRAINTS = ["none", "coincident", "parallel", "vertical", "horizontal", "perpendicular", "concentric", "mirror", "midpoint", "tangent", "equal",
    "length", "distance", "angle", "radius", "normal", "fix", "projected", "offset", "circular pattern", "pierce", "linear pattern", "major diameter", "minor diameter", "quadrant", "diameter"];
  read.get_sketch = ({ sketch }) => {
    need("Part Studio");
    const n = findFeature(sketch), f = model().featureIdToFeature.get(n.getFeatureId());
    if (!f?.entities) stop("UNSUPPORTED", `"${sketch}" is not a sketch`);
    const simple = (o) => Object.fromEntries(Object.entries(o ?? {}).filter(([k, v]) => !/^_|nodeId/.test(k) && typeof v !== "object")
      .map(([k, v]) => [k, typeof v === "number" ? (/^(pnt|center|x$|y$|radius)|Center|Radius/.test(k) ? mm(v) : +v.toFixed(6)) : v]));
    return {
      ...featureRow(n), sizes: "mm, in the sketch plane", plane: value(f.parameters.find((p) => p.parameterId === "sketchPlane") ?? {}, true),
      entities: f.entities.map((e) => ({ id: e.entityId, type: short(e.geometry ? e.geometry.getMessageName() : e.getMessageName()).replace(/^(Curve|)Geometry/, "").toLowerCase(),
        construction: !!e.isConstruction, ...simple(e.geometry ?? e), ...(e.startParam !== undefined ? { from_mm: mm(e.startParam), to_mm: mm(e.endParam) } : {}) })),
      constraints: f.constraints.map((c) => ({ id: c.entityId, type: CONSTRAINTS[c.constraintType] ?? `code ${c.constraintType}`,
        ...Object.fromEntries((c.parameters ?? []).map((p) => [p.parameterId, value(p, true)])) })),
      fully_defined: unknown("Onshape shows this only while the sketch is open: black lines are defined, blue are not"),
    };
  };

  // ---- driving Onshape's own dialogs ----
  const dialog = () => [...document.querySelectorAll(".feature-dialog-main")].find(visible) ?? null;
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

  function checkFree() {
    if (dialog() || visible(document.querySelector(".ns-dialog-title"))) stop("USER_BUSY", "A dialog is open in Onshape. Ask the user to finish or close it.");
    if ([...document.querySelectorAll("[class*=connection]")].some((e) => visible(e) && /poor connection/i.test(e.innerText))) stop("POOR_CONNECTION", "Onshape reports a poor connection. Try again later.");
    if (!/^\/documents\/[0-9a-f]+\/w\//.test(location.pathname)) stop("UNSUPPORTED", "This is a read-only version of the document");
  }

  const cancel = async () => {
    for (let i = 0; i < 3 && dialog(); i++) {
      const b = dialog().querySelector("[data-automation=cancel-button]");
      await attempt(() => click(b, { what: "Cancel" }), Promise.resolve())?.catch?.(() => {});
      await until(() => !dialog(), 1500);
    }
    return !dialog();
  };

  /// Waits until the model has been still for a moment.
  async function settled(quiet = 250, limit = 20000) {
    let last = Date.now();
    const sub = attempt(() => model().nodesChangedSubject.subscribe(() => { last = Date.now(); }));
    const end = Date.now() + limit;
    while (Date.now() < end && Date.now() - last < quiet) await wait(40);
    attempt(() => sub.unsubscribe());
  }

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

  // ---- edits: plans[x] checks and describes a change, edits[x] makes it ----
  const edits = {}, plans = {};
  const HAS_UNIT = /(\d|\s|\))\s*(mm|cm|m|in|ft|yd|"|'|deg|rad|millimeter|centimeter|meter|inch|foot|feet|yard|degree|radian)s?\b|["']\s*$/i;
  const METRES = { mm: 0.001, millimeter: 0.001, cm: 0.01, centimeter: 0.01, m: 1, meter: 1, in: 0.0254, inch: 0.0254, '"': 0.0254, ft: 0.3048, foot: 0.3048 };

  /// Checks one value against its live definition and returns it in the form the dialog needs.
  function check(p, want) {
    const id = p.parameterId, kind = paramKind(p), bad = (why) => stop("INVALID_PARAMETER", `${id}: ${why}`, { definition: describeParam(p) });
    if (kind === "choice") {
      if (!p.options.includes(want)) bad(`"${want}" is not one of its options`);
      return want;
    }
    if (kind === "boolean") return typeof want === "boolean" ? want : bad("must be true or false");
    if (kind === "text") return typeof want === "string" ? want : bad("must be text");
    if (kind === "quantity") {
      const text = String(want).trim(), limits = LIMITS(p), unitless = !limits.length || limits.some((l) => !l.unit);
      if (!text) bad("is empty");
      if (!unitless && !text.includes("#") && !HAS_UNIT.test(text)) bad(`"${text}" has no unit. Write for example "10 mm" or "0.5 in"`);
      const m = text.match(/^(-?[\d.]+)\s*(mm|cm|m|in|ft|"|millimeter|centimeter|meter|inch|foot)?$/), metre = limits.find((l) => l.unit === "meter");
      const n = m && (m[2] ? (metre ? m[1] * METRES[m[2]] : null) : unitless ? +m[1] : null), l = m?.[2] ? metre : limits.find((x) => !x.unit);
      if (n !== null && l && Number.isFinite(n) && (n < l.min - 1e-12 || n > l.max + 1e-12)) bad(`${text} is outside its limits`);
      return text;
    }
    if (kind === "geometry") {
      if (!Array.isArray(want)) bad("must be a list of IDs or references from query_geometry");
      const ids = want.map((x) => resolve(typeof x === "string" ? planeId(x) : x, id));
      if (new Set(ids).size !== ids.length) bad("contains the same item twice");
      if (p.maxNumberOfPicks > 0 && ids.length > p.maxNumberOfPicks) bad(`accepts at most ${p.maxNumberOfPicks} items`);
      for (const i of ids) if (attempt(() => selectionOf(i).matchesSelectionFilter(p.filter)) === false && metadata()[i]) bad(`${i} is not a kind of geometry it accepts`);
      return ids;
    }
    return bad("cannot be set by the bridge yet");
  }
  /// "Top" and other named reference geometry, or a sketch, become the ID Onshape uses for them.
  const planeId = (x) => {
    if (metadata()[x]) return x;
    const n = attempt(() => findFeature(x));
    return (n && attempt(() => n.getSelection(model().viewer).getDeterministicId())) || x;
  };
  const sameValue = (p, a, b) => paramKind(p) === "geometry" ? JSON.stringify([...(a ?? [])].sort()) === JSON.stringify([...(b ?? [])].sort()) : String(a ?? "").replace(/\s+/g, " ") === String(b ?? "").replace(/\s+/g, " ");
  const plain = (p) => (p?.queries ? p.queries.flatMap((q) => [...(q.deterministicIds ?? [])]) : p ? value(p, false) : null);
  const label = (v) => Array.isArray(v) ? (v.length ? v.map((i) => { const e = attempt(() => entity(i)); return e?.kind ? `${e.shape ?? ""} ${e.kind} ${i}`.trim() : planeName(i)?.name ?? i; }).join(", ") : "nothing") : v === null || v === undefined ? "default" : String(v);

  function checkAll(spec, wanted, base) {
    const g = spec.gbtSpec, rows = [], now = { ...base };
    if (!wanted || typeof wanted !== "object" || Array.isArray(wanted)) stop("INVALID_PARAMETER", "parameters must be an object of id: value");
    for (const id of Object.keys(wanted)) if (!g.parameters.some((p) => p.parameterId === id)) stop("INVALID_PARAMETER", `${spec.getDisplayName()} has no parameter "${id}"`, { parameters: g.parameters.map((p) => p.parameterId) });
    for (const p of g.parameters) if (p.parameterId in wanted) {
      const v = check(p, wanted[p.parameterId]);
      rows.push({ p, v });
      now[p.parameterId] = Array.isArray(v) ? { selected: v.length } : v;
    }
    for (const { p } of rows) if (applies(p.visibilityCondition, now) === false) stop("INVALID_PARAMETER", `${p.parameterId} does not apply with these values`, { only_when: rule(p.visibilityCondition) });
    return rows;
  }
  const where = () => ({ place: `${place().document} / ${place().tab}`, document: place().document });
  const partNames = () => attempt(() => parts().map((p) => p.name), []);
  const recalculated = () => { let n = 0; const s = attempt(() => model().computedDataProcessedSubject.subscribe(() => { n++; })); return { count: () => n, end: () => attempt(() => s.unsubscribe()) }; };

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

  plans.edit_feature = ({ feature, parameters, expect }) => {
    need("Part Studio"); checkFree();
    const n = findFeature(feature), f = model().featureIdToFeature.get(n.getFeatureId());
    const spec = f && specFor(f);
    if (!spec) stop("UNSUPPORTED", `${feature} has no editable parameters here`);
    if (f.entities) stop("UNSUPPORTED", "Use edit_sketch for sketches");
    if (expect) for (const [k, v] of Object.entries(expect)) {
      const p = spec.gbtSpec.parameters.find((x) => x.parameterId === k);
      if (!sameValue(p, plain(f.parameters.find((x) => x.parameterId === k)), v)) stop("STALE_STATE", `${k} was changed since, so it was not reverted`);
    }
    const rows = checkAll(spec, parameters, values(f)).map((x) => ({ ...x, from: plain(f.parameters.find((y) => y.parameterId === x.p.parameterId)) ?? plain(x.p.defaultValue) }))
      .filter((x) => !sameValue(x.p, x.from, x.v));
    if (!rows.length) stop("INVALID_PARAMETER", "Every value is already as requested");
    return { ...where(), subjects: rows.map((x) => `${f.featureType}.${x.p.parameterId}`), affects: partNames(),
      changes: rows.map((x) => ({ what: `${nodeName(n)}: ${x.p.parameterName}`, from: label(x.from), to: label(x.v) })), rows, f, n };
  };
  edits.edit_feature = async (a) => {
    const { rows, f, n } = plans.edit_feature(a), id = n.getFeatureId(), base = values(f), before = partNames().length;
    await openFeature(id);
    const seen = await fill(rows, base, a.preview);
    if (seen) return { applied: false, preview: seen };
    const now = model().featureIdToFeature.get(id), get = (x) => plain(now.parameters.find((y) => y.parameterId === x.p.parameterId));
    const wrong = rows.filter((x) => !sameValue(x.p, get(x), x.v));
    return { applied: true, feature: nodeName(n), after: Object.fromEntries(rows.map((x) => [x.p.parameterId, get(x)])), before: Object.fromEntries(rows.map((x) => [x.p.parameterId, x.from])),
      ...(wrong.length ? { warning: `Onshape stored a different value for ${wrong.map((x) => x.p.parameterId).join(", ")}. Check "after".` } : {}),
      errors: model().regenErrors.errors.length, parts: parts(), part_count_before: before,
      undo: { tool: "edit_feature", args: { feature: id, parameters: Object.fromEntries(rows.map((x) => [x.p.parameterId, x.from])), expect: Object.fromEntries(rows.map((x) => [x.p.parameterId, get(x)])) } } };
  };

  plans.add_feature = ({ type, parameters = {}, name }) => {
    need("Part Studio"); checkFree();
    const spec = findSpec(type), g = spec.gbtSpec;
    if (yes(spec, "isSketchSpec") || g.featureType === "newSketch") stop("UNSUPPORTED", "Use edit_sketch for sketches");
    const defaults = Object.fromEntries(g.parameters.map((p) => [p.parameterId, p.defaultValue ? value(p.defaultValue, false) : undefined]));
    const rows = checkAll(spec, parameters, defaults);
    if (name !== undefined && (typeof name !== "string" || !name.trim() || name.length > 200)) stop("INVALID_PARAMETER", "name must be a short text");
    const changes = [{ what: `Add ${spec.getDisplayName()}${name ? ` "${name}"` : ""}`, from: "", to: spec.gbtSpec.featureType }, ...rows.map((x) => ({ what: x.p.parameterName, from: "default", to: label(x.v) }))];
    return { ...where(), subjects: [g.featureType], affects: partNames(), changes, rows, spec, defaults };
  };
  edits.add_feature = async (a) => {
    const { rows, spec, defaults } = plans.add_feature(a), g = spec.gbtSpec;
    const before = new Set(model().featureIdToFeature.keys());
    await startTool(spec);
    const seen = await fill(rows, defaults, a.preview);
    if (seen) return { applied: false, preview: seen };
    const added = [...model().featureIdToFeature.keys()].filter((k) => !before.has(k));
    if (added.length !== 1) stop("BRIDGE_ERROR", `Expected one new feature but found ${added.length}. Read the model again.`);
    let unnamed = null;
    if (a.name) try { await rename(added[0], a.name); } catch (e) { unnamed = `Added, but not renamed: ${e.message}`; }
    const f = model().featureIdToFeature.get(added[0]), n = findFeature(added[0]);
    const wrong = rows.filter((x) => !sameValue(x.p, plain(f.parameters.find((y) => y.parameterId === x.p.parameterId)), x.v)).map((x) => x.p.parameterId);
    return { applied: true, feature_id: added[0], name: nodeName(n), type: g.featureType, error: problem(n), ...(wrong.length ? { warning: `Stored differently: ${wrong.join(", ")}` } : {}),
      ...(unnamed ? { name_warning: unnamed } : {}), errors: model().regenErrors.errors.length, parts: parts(), undo: { tool: "organize_features", args: { action: "delete", feature: added[0] } } };
  };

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

  // ---- feature list ----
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

  const ORGANIZE = {
    rename: { needs: "name" }, suppress: { menu: "Suppress", test: (n) => n.getIsSuppressed(), undo: "unsuppress" },
    unsuppress: { menu: "Unsuppress", test: (n) => !n.getIsSuppressed(), undo: "suppress" },
    delete: { menu: "Delete", always: true }, roll_to_here: { menu: "Roll to here" }, roll_to_end: {},
  };
  plans.organize_features = ({ action, feature, name }) => {
    need("Part Studio"); checkFree();
    const o = ORGANIZE[action] ?? stop("INVALID_PARAMETER", `action must be one of ${Object.keys(ORGANIZE).join(", ")}`);
    if (action === "roll_to_end") return { ...where(), subjects: [action], changes: [{ what: "Roll to the end", from: "", to: "" }] };
    const n = findFeature(feature);
    if (o.needs && (typeof name !== "string" || !name.trim())) stop("INVALID_PARAMETER", "name is needed");
    if (o.test && attempt(() => o.test(n))) stop("INVALID_PARAMETER", `${nodeName(n)} is already so`);
    return { ...where(), subjects: [action], always_ask: !!o.always, affects: partNames(), n, o,
      changes: [{ what: `${action.replace(/_/g, " ")} ${nodeName(n)}`, from: action === "rename" ? nodeName(n) : "", to: name ?? "" }] };
  };
  edits.organize_features = async (a) => {
    const { n, o } = plans.organize_features(a);
    if (a.preview) stop("UNSUPPORTED", "This action has no preview");
    const id = n?.getFeatureId(), old = n && nodeName(n);
    if (a.action === "roll_to_end") { const last = featureNodes().at(-1).getFeatureId(); await menu(last, "Roll to end"); }
    else if (a.action === "rename") await rename(id, a.name);
    else await menu(id, o.menu);
    if (a.action === "delete" && !(await until(() => !model().featureIdToFeature.has(id), 5000))) stop("BRIDGE_ERROR", "Onshape did not delete it. Is a confirmation open?");
    if (o?.test && !(await until(() => o.test(findFeature(id)), 5000))) stop("BRIDGE_ERROR", "Onshape did not apply it");
    await settled();
    const undo = a.action === "rename" ? { action: "rename", feature: id, name: old } : o?.undo ? { action: o.undo, feature: id } : a.action === "roll_to_here" ? { action: "roll_to_end" } : null;
    return { applied: true, ...read.get_model(), ...(undo ? { undo: { tool: "organize_features", args: undo } } : { undo_note: "The bridge cannot revert this. The user can press Ctrl+Z." }) };
  };

  // ---- showing things ----
  read.highlight = ({ items }) => {
    if (dialog()) stop("USER_BUSY", "A dialog is open, so selecting would change it");
    const ids = (items ?? []).map((x) => resolve(typeof x === "string" ? planeId(x) : x, "items"));
    selectionList().reset(ids.map(pickOf));
    return { selected: ids };
  };
  read.measure = async ({ items }) => {
    const { selected } = read.highlight({ items });
    const area = () => { const e = document.querySelector(".element-measurement-area"); return visible(e) ? e.innerText.replace(/\s*\n\s*/g, " ").trim() : ""; };
    let last = "";
    const text = await until(() => { const now = area(), same = now && now === last; last = now; return same ? now : null; }, 4000, 250);
    return { items: selected, measured: text ?? unknown("Onshape showed no measurement for this selection") };
  };
  const VIEWS = { front: "1", back: "2", left: "3", right: "4", top: "5", bottom: "6", isometric: "7" };
  read.render_view = async ({ view, fit = true }) => {
    if (dialog() && view) stop("USER_BUSY", "A dialog is open");
    if (view) {
      const e = document.querySelector("canvas");
      if (!VIEWS[view]) stop("INVALID_PARAMETER", `view must be one of ${Object.keys(VIEWS).join(", ")}`);
      attempt(() => document.activeElement.blur());
      e?.focus?.();
      await press(VIEWS[view], 8);
      await wait(700);
      if (fit) { await press("f"); await wait(600); }
    }
    const b = [...document.querySelectorAll("canvas")].filter(visible).map((c) => c.getBoundingClientRect()).sort((x, y) => y.width * y.height - x.width * x.height)[0];
    if (!b) stop("UNSUPPORTED", "There is no 3D view in this tab");
    return { clip: { x: b.x, y: b.y, width: b.width, height: b.height, scale: Math.min(1, 1000 / b.width) } };
  };

  // __OSB_MORE__

  // ---- entry points used by the bridge ----
  const answer = async (f) => {
    try { return { ok: true, ...(await f()) }; } catch (e) {
      if (e instanceof Stop) return { ok: false, error: { code: e.code, message: e.message, ...(e.data ?? {}) } };
      return { ok: false, error: { code: "BRIDGE_ERROR", message: `${e.name}: ${e.message}. Onshape may have changed.` } };
    }
  };
  window.__osb = {
    run: (name, args) => answer(() => (read[name] ?? stop("UNSUPPORTED", `${name} is not available`))(args ?? {})),
    plan: (name, args) => answer(async () => {
      const { place, document, subjects, always_ask, affects, changes } = await (plans[name] ?? stop("UNSUPPORTED", `${name} is not available`))(args ?? {});
      return { place, document, subjects, always_ask, affects, changes };
    }),
    inputDone: (id, error) => { const p = pending.get(id); pending.delete(id); if (p) error ? p.no(new Stop("BRIDGE_ERROR", error)) : p.yes(); },
    input,
    apply: (name, args) => answer(() => (edits[name] ?? stop("UNSUPPORTED", `${name} is not available`))(args ?? {})),
  };
})();
