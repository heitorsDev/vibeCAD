// The tools, as they run inside the Onshape page. Together with adapter.js, this is the only code
// that knows Onshape's internals. Reading uses the page's own data; changes call Onshape's
// own functions. The few that still send input are in page_ui.js, until they are converted.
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

  const CLASS = { ParameterSpecBoolean: "boolean", ParameterSpecQuery: "geometry", ParameterSpecEnum: "choice", ParameterSpecQuantity: "quantity", ParameterSpecNullableQuantity: "quantity", ParameterSpecString: "text", ParameterSpecArray: "list" };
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
    need("Assembly");
    if (a.part || a.feature) stop("INVALID_PARAMETER", "With an instance, part and feature do not apply");
    const n = findInstance(a.instance), id = idOf(n);
    const out = within(n, () => query_geometry(a));
    out.items.forEach((e) => { e.instance = id; e.in_assembly = inAssemblyOf(n, e); delete e.feature; delete e.feature_id; });
    return { ...out, sizes: "mm, in the part's own coordinates. in_assembly is the same place seen from the assembly" };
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
        construction: !!e.isConstruction, ...(solved(n, e) ?? { as_drawn: { ...simple(e.geometry ?? e), ...(e.startParam !== undefined ? { from_mm: mm(e.startParam), to_mm: mm(e.endParam) } : {}) }, position: unknown("Onshape has not solved this item") }) })),
      constraints: f.constraints.map((c) => ({ id: c.entityId, type: CONSTRAINTS[c.constraintType] ?? `code ${c.constraintType}`,
        ...Object.fromEntries((c.parameters ?? []).map((p) => [p.parameterId, value(p, true)])) })),
      ...definedness(n),
    };
  };

  const dialog = () => [...document.querySelectorAll(".feature-dialog-main")].find(visible) ?? null;

  // Measure and Mass properties only show something, so they never make the user busy: an edit closes them first.
  const PANELS = [["isMeasureDialogOpen", "CLOSE_MEASURE_DIALOG"], ["isMassPropertyDialogOpen", "CLOSE_MASS_PROPERTY_DIALOG"]];
  const panels = () => PANELS.filter(([open]) => attempt(() => btTs.injector.ElementService.getDocumentController()[open]()) === true);
  const occupied = () => [".feature-dialog-main", ".ns-dialog-title"].some((c) => [...document.querySelectorAll(c)].filter(visible).length > panels().length);
  async function closePanels() {
    if (!panels().length || occupied()) return; // checkFree reports what else is open
    for (const [, close] of panels()) command(close);
    if (!(await until(() => !panels().length && !occupied(), 3000))) stop("USER_BUSY", "A dialog is open in Onshape and could not be closed. Ask the user to close it.");
  }

  function checkFree() {
    if (occupied()) stop("USER_BUSY", "A dialog is open in Onshape. Ask the user to finish or close it.");
    if ([...document.querySelectorAll("[class*=connection]")].some((e) => visible(e) && /poor connection/i.test(e.innerText))) stop("POOR_CONNECTION", "Onshape reports a poor connection. Try again later.");
    if (!/^\/documents\/[0-9a-f]+\/w\//.test(location.pathname)) stop("UNSUPPORTED", "This is a read-only version of the document");
  }

  /// Waits until the model has been still for a moment.
  async function settled(quiet = 250, limit = 20000) {
    let last = Date.now();
    const sub = attempt(() => model().nodesChangedSubject.subscribe(() => { last = Date.now(); }));
    const end = Date.now() + limit;
    while (Date.now() < end && Date.now() - last < quiet) await wait(40);
    attempt(() => sub.unsubscribe());
  }

  // ---- edits: plans[x] checks and describes a change, edits[x] makes it ----
  // act[x] is the only step that differs by how Onshape is reached: it makes one change and returns when
  // Onshape has answered. Checking, approval, verification and undo are all outside it.
  const edits = {}, plans = {}, act = {};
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
    return bad("cannot be set by vibeCAD yet");
  }
  /// "Top" and other named reference geometry, or a sketch, become the ID Onshape uses for them.
  const planeId = (x) => {
    if (metadata()[x]) return x;
    const n = attempt(() => findFeature(x));
    return (n && attempt(() => n.getSelection(model().viewer).getDeterministicId())) || x;
  };
  const sameValue = (p, a, b) => paramKind(p) === "geometry" ? JSON.stringify([...(a ?? [])].sort()) === JSON.stringify([...(b ?? [])].sort()) : String(a ?? "").replace(/\s+/g, " ") === String(b ?? "").replace(/\s+/g, " ");
  // A sketch chosen as faces is stored as "the regions of that sketch". The IDs in it are the regions'.
  const plain = (p) => (p?.queries ? p.queries.flatMap((q) => q.featureId && q.filterInnerLoops !== undefined ? [q.featureId] : q.deterministicIds?.length ? [...q.deterministicIds] : [q.featureId || null]) : p ? value(p, false) : null);
  // A feature in the list has a feature ID and the ID of its selection. Compare by the first.
  const owner = (id) => metadata()[id] ? id : attempt(() => nodes().find((x) => x.getFeatureId?.() === id || attempt(() => x.getSelection(model().viewer).getDeterministicId()) === id).getFeatureId()) ?? id;
  /// Whether Onshape holds what was asked for.
  function holds(p, now, want) {
    if (paramKind(p) !== "geometry") return sameValue(p, plain(now) ?? (paramKind(p) === "boolean" ? false : null), want);
    const wanted = new Set(want.map(owner)), found = new Set();
    const meant = (q) => {
      const ids = wanted.has(q.featureId) ? [q.featureId] : (q.deterministicIds ?? []).map(owner);
      ids.forEach((i) => found.add(i));
      return ids.length > 0 && ids.every((i) => wanted.has(i));
    };
    return (now?.queries ?? []).every(meant) && found.size === wanted.size;
  }
  const label = (v) => Array.isArray(v) ? (v.length ? v.map((i) => { const e = attempt(() => entity(i)); return e?.kind ? `${e.shape ?? ""} ${e.kind} ${i}`.trim() : planeName(i)?.name ?? featureName(i) ?? i ?? "geometry without a name"; }).join(", ") : "nothing") : v === null || v === undefined ? "default" : String(v);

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
    const rows = checkAll(spec, parameters, values(f)).map((x) => { const now = f.parameters.find((y) => y.parameterId === x.p.parameterId); return { ...x, now, from: plain(now) ?? plain(x.p.defaultValue) }; })
      .filter((x) => !(x.now?.queries ? holds(x.p, x.now, x.v) : sameValue(x.p, x.from, x.v)));
    if (!rows.length) stop("INVALID_PARAMETER", "Every value is already as requested");
    return { ...where(), subjects: rows.map((x) => `${f.featureType}.${x.p.parameterId}`), affects: partNames(),
      changes: rows.map((x) => ({ what: `${nodeName(n)}: ${x.p.parameterName}`, from: label(x.from), to: label(x.v) })), rows, f, n };
  };
  edits.edit_feature = async (a) => {
    const { rows, n } = plans.edit_feature(a), id = n.getFeatureId(), before = partNames().length;
    const { preview } = await act.changeFeature({ id, rows, preview: a.preview });
    if (preview) return { applied: false, preview };
    const now = model().featureIdToFeature.get(id), get = (x) => plain(now.parameters.find((y) => y.parameterId === x.p.parameterId));
    const wrong = rows.filter((x) => !holds(x.p, now.parameters.find((y) => y.parameterId === x.p.parameterId), x.v));
    // Some geometry cannot be named, so it could not be chosen again.
    const lost = rows.some((x) => Array.isArray(x.from) && x.from.includes(null));
    return { applied: true, feature: nodeName(n), after: Object.fromEntries(rows.map((x) => [x.p.parameterId, get(x)])), before: Object.fromEntries(rows.map((x) => [x.p.parameterId, x.from])),
      ...(wrong.length ? { warning: `Onshape stored a different value for ${wrong.map((x) => x.p.parameterId).join(", ")}. Check "after".` } : {}),
      errors: model().regenErrors.errors.length, parts: parts(), part_count_before: before,
      ...(lost ? { undo_note: "vibeCAD cannot name the geometry that was selected before, so it cannot revert this. The user can press Ctrl+Z." } : { undo: { tool: "edit_feature", args: { feature: id, parameters: Object.fromEntries(rows.map((x) => [x.p.parameterId, x.from])), expect: Object.fromEntries(rows.map((x) => [x.p.parameterId, get(x)])) } } }) };
  };

  plans.add_feature = ({ type, parameters = {}, name }) => {
    need("Part Studio"); checkFree();
    const spec = findSpec(type), g = spec.gbtSpec;
    if (yes(spec, "isSketchSpec") || g.featureType === "newSketch") stop("UNSUPPORTED", "Use edit_sketch for sketches");
    const defaults = Object.fromEntries(g.parameters.map((p) => [p.parameterId, p.defaultValue ? value(p.defaultValue, false) : undefined]));
    const rows = checkAll(spec, parameters, defaults);
    if (name !== undefined && (typeof name !== "string" || !name.trim() || name.length > 200)) stop("INVALID_PARAMETER", "name must be a short text");
    const changes = [{ what: `Add ${spec.getDisplayName()}${name ? ` "${name}"` : ""}`, from: "", to: spec.gbtSpec.featureType }, ...rows.map((x) => ({ what: x.p.parameterName, from: "default", to: label(x.v) }))];
    return { ...where(), subjects: [g.featureType], affects: partNames(), changes, rows, spec };
  };
  edits.add_feature = async (a) => {
    const { rows, spec } = plans.add_feature(a), g = spec.gbtSpec;
    const before = new Set(model().featureIdToFeature.keys());
    const { preview } = await act.addFeature({ spec, rows, preview: a.preview });
    if (preview) return { applied: false, preview };
    const added = [...model().featureIdToFeature.keys()].filter((k) => !before.has(k));
    if (added.length !== 1) stop("BRIDGE_ERROR", `Expected one new feature but found ${added.length}. Read the model again.`);
    let unnamed = null;
    if (a.name) try { await act.renameFeature(added[0], a.name); } catch (e) { unnamed = `Added, but not renamed: ${e.message}`; }
    const f = model().featureIdToFeature.get(added[0]), n = findFeature(added[0]);
    const wrong = rows.filter((x) => !holds(x.p, f.parameters.find((y) => y.parameterId === x.p.parameterId), x.v)).map((x) => x.p.parameterId);
    return { applied: true, feature_id: added[0], name: nodeName(n), type: g.featureType, error: problem(n), ...(wrong.length ? { warning: `Stored differently: ${wrong.join(", ")}` } : {}),
      ...(unnamed ? { name_warning: unnamed } : {}), errors: model().regenErrors.errors.length, parts: parts(), undo: { tool: "organize_features", args: { action: "delete", feature: added[0] } } };
  };

  plans.derive_part = async (a) => {
    need("Part Studio"); checkFree(); findSpec("importDerived");
    if (a.name !== undefined && (typeof a.name !== "string" || !a.name.trim() || a.name.length > 200)) stop("INVALID_PARAMETER", "name must be a short text");
    const wish = await partWish(a);
    return { ...where(), subjects: ["importDerived", wish.subject], affects: partNames(), wish, changes: [{ what: wish.other ? "Bring in from another document, linked" : "Bring in from this document, linked", from: "", to: wish.text }] };
  };
  edits.derive_part = async (a) => {
    const { wish } = await plans.derive_part(a), had = new Set(partIds());
    const brought = () => parts().filter((p) => !had.has(p.id));
    const { preview, id } = await act.derivePart(wish, a.preview, () => ({ new_parts: brought() }));
    if (preview) return { applied: false, preview };
    let unnamed = null;
    if (a.name) try { await act.renameFeature(id, a.name); } catch (e) { unnamed = `Added, but not renamed: ${e.message}`; }
    await until(() => brought().length, 5000);
    return { applied: true, feature_id: id, name: nodeName(findFeature(id)), error: problem(findFeature(id)), new_parts: brought(), ...(unnamed ? { name_warning: unnamed } : {}), errors: model().regenErrors.errors.length,
      note: "It sits where it was in its own Part Studio. Move it with a transform feature, by reference to the geometry it belongs to.", undo: { tool: "organize_features", args: { action: "delete", feature: id } } };
  };

  // ---- feature list ----
  const bar = () => attempt(() => model().getRollbackBarNodeIndex(), -1);
  const ORGANIZE = {
    rename: { needs: "name" }, suppress: { test: (n) => n.getIsSuppressed(), undo: "unsuppress" },
    unsuppress: { test: (n) => !n.getIsSuppressed(), undo: "suppress" },
    delete: { always: true }, roll_to_here: {}, roll_to_end: {},
  };
  plans.organize_features = ({ action, feature, name }) => {
    need("Part Studio"); checkFree();
    const o = ORGANIZE[action] ?? stop("INVALID_PARAMETER", `action must be one of ${Object.keys(ORGANIZE).join(", ")}`);
    if (action === "roll_to_end") return bar() >= nodes().length - 1 ? stop("INVALID_PARAMETER", "It is already at the end") : { ...where(), subjects: [action], o, changes: [{ what: "Roll to the end", from: "", to: "" }] };
    const n = findFeature(feature);
    if (!model().featureIdToFeature.has(n.getFeatureId())) stop("UNSUPPORTED", `${nodeName(n)} is a folder or built-in geometry, which vibeCAD cannot organize yet`);
    if (o.needs && (typeof name !== "string" || !name.trim())) stop("INVALID_PARAMETER", "name is needed");
    if (o.test && attempt(() => o.test(n))) stop("INVALID_PARAMETER", `${nodeName(n)} is already so`);
    return { ...where(), subjects: [action], always_ask: !!o.always, affects: partNames(), n, o,
      changes: [{ what: `${action.replace(/_/g, " ")} ${nodeName(n)}`, from: action === "rename" ? nodeName(n) : "", to: name ?? "" }] };
  };
  edits.organize_features = async (a) => {
    const { n, o } = plans.organize_features(a);
    if (a.preview) stop("UNSUPPORTED", "This action has no preview");
    const id = n?.getFeatureId(), old = n && nodeName(n), at = bar(), rolls = a.action.startsWith("roll_");
    const above = attempt(() => nodes()[at - 1].getFeatureId()), rolled = at < nodes().length - 1;
    if (a.action === "rename") await act.renameFeature(id, a.name);
    else await act.organizeFeature(a.action, id);
    if (a.action === "delete" && !(await until(() => !model().featureIdToFeature.has(id), 5000))) stop("BRIDGE_ERROR", "Onshape did not delete it");
    if (o?.test && !(await until(() => o.test(findFeature(id)), 5000))) stop("BRIDGE_ERROR", "Onshape did not apply it");
    if (rolls && !(await until(() => n ? bar() === nodes().indexOf(findFeature(id)) + 1 : bar() >= nodes().length - 1, 8000))) stop("BRIDGE_ERROR", "vibeCAD could not confirm where the rollback bar is now");
    await settled();
    const undo = rolls ? (!rolled ? { action: "roll_to_end" } : above ? { action: "roll_to_here", feature: above } : null) : a.action === "rename" ? { action: "rename", feature: id, name: old } : o?.undo ? { action: o.undo, feature: id } : null;
    return { applied: true, ...read.get_model(), ...(undo ? { undo: { tool: "organize_features", args: undo } } : { undo_note: "vibeCAD cannot revert this. The user can press Ctrl+Z." }) };
  };

  // ---- showing things ----
  read.highlight = async ({ items }) => {
    await closePanels();
    if (dialog()) stop("USER_BUSY", "A dialog is open, so selecting would change it");
    const ids = (items ?? []).map((x) => resolve(typeof x === "string" ? planeId(x) : x, "items"));
    selectionList().reset(ids.map(pickOf));
    return { selected: ids };
  };
  read.measure = async ({ items }) => {
    const { selected } = await read.highlight({ items });
    const area = () => { const e = document.querySelector(".element-measurement-area"); return visible(e) ? e.innerText.replace(/\s*\n\s*/g, " ").trim() : ""; };
    let last = "";
    const text = await until(() => { const now = area(), same = now && now === last; last = now; return same ? now : null; }, 4000, 250);
    return { items: selected, measured: text ?? unknown("Onshape showed no measurement for this selection") };
  };
  const VIEWS = ["front", "back", "left", "right", "top", "bottom", "isometric"];
  read.render_view = async ({ view, fit = true }) => {
    if (dialog() && view) stop("USER_BUSY", "A dialog is open");
    if (view) {
      if (!VIEWS.includes(view)) stop("INVALID_PARAMETER", `view must be one of ${VIEWS.join(", ")}`);
      await act.turnView(view, fit);
    }
    const b = [...document.querySelectorAll("canvas")].filter(visible).map((c) => c.getBoundingClientRect()).sort((x, y) => y.width * y.height - x.width * x.height)[0];
    if (!b) stop("UNSUPPORTED", "There is no 3D view in this tab");
    return { clip: { x: b.x, y: b.y, width: b.width, height: b.height, scale: Math.min(1, 1000 / b.width) } };
  };

  // __OSB_MORE__

  // ---- entry points used by vibeCAD ----
  let touched = false;
  const answer = async (f) => ({ ...(await f()), page_report: attempt(() => window.__osbReport()) });
  /// For a change that failed: false only if it is certain that nothing in the document changed.
  const touch = () => { touched = true; };
  for (const [k, f] of Object.entries(act)) act[k] = (...a) => { touch(); return f(...a); };
  const change = async (f) => {
    touched = false;
    const out = await outcome(async () => { await closePanels(); return f(); });
    if (!out.ok) out.error.applied = !touched || out.error.applied === false ? false : "unknown: read the model again before doing anything else";
    return out;
  };
  const outcome = async (f) => {
    try { return { ok: true, ...(await f()) }; } catch (e) {
      if (e instanceof Stop) return { ok: false, error: { code: e.code, message: e.message, ...(e.data ?? {}) } };
      return { ok: false, error: { code: "BRIDGE_ERROR", message: `${e.name}: ${e.message}. Onshape may have changed.` } };
    }
  };
  window.__osb = {
    run: (name, args) => answer(() => outcome(() => (read[name] ?? stop("UNSUPPORTED", `${name} is not available`))(args ?? {}))),
    plan: (name, args) => answer(() => outcome(async () => {
      const { place, document, subjects, always_ask, affects, changes } = await (plans[name] ?? stop("UNSUPPORTED", `${name} is not available`))(args ?? {});
      return { place, document, subjects, always_ask, affects, changes };
    })),
    ...uiEntry, fileInput,
    apply: (name, args) => answer(() => change(() => (edits[name] ?? stop("UNSUPPORTED", `${name} is not available`))(args ?? {}))),
  };
})();
