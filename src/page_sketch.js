  // ---- sketches (part of page.js, which shares its helpers) ----
  // Nothing here clicks or types. Shapes, constraints and sizes go to Onshape's own sketch functions as exact
  // coordinates, and Onshape solves the sketch. Those functions were read in its page script (client 1.225).
  const TO_MM = { mm: 1, millimeter: 1, cm: 10, centimeter: 10, m: 1000, meter: 1000, in: 25.4, inch: 25.4, '"': 25.4, ft: 304.8, foot: 304.8 };
  const DEGREES = { deg: 1, degree: 1, "°": 1, rad: 180 / Math.PI, radian: 180 / Math.PI };
  const bad = (what, why) => stop("INVALID_PARAMETER", `${what}: ${why}`);
  /// "10 mm" as { mm: 10 }, "30 deg" as { deg: 30 }, an expression as { expression: true }.
  function size(text, what) {
    const t = String(text ?? "").trim();
    const m = t.match(/^(-?\d*\.?\d+)\s*([a-z"°]+?)s?$/i), unit = m?.[2].toLowerCase();
    if (m && TO_MM[unit]) return { mm: m[1] * TO_MM[unit], text: t };
    if (m && DEGREES[unit]) return { deg: m[1] * DEGREES[unit], text: t };
    if (/#\w/.test(t) || (/[-+*/(]/.test(t) && HAS_UNIT.test(t))) return { expression: true, text: t };
    return bad(what, `"${t}" needs a unit. Write for example "10 mm"`);
  }
  const positive = (text, what) => {
    const s = size(text, what);
    if (s.deg !== undefined) bad(what, "must be a length");
    return s.mm <= 0 ? bad(what, "must be more than zero") : s;
  };
  /// A size that becomes a dimension, or a rough one in mm that only says how big to draw it.
  const extent = (d, name, w) => {
    const rough = d[`rough_${name}`];
    if (rough === undefined) return d[name] === undefined ? bad(`${w}.${name}`, `give ${name}, such as "10 mm", or rough_${name} in mm when constraints decide the size`) : positive(d[name], `${w}.${name}`);
    if (d[name] !== undefined) bad(w, `give ${name} or rough_${name}, not both`);
    return Number.isFinite(rough) && rough > 0 ? { mm: rough, rough: true } : bad(`${w}.rough_${name}`, "must be a number of mm above zero");
  };
  const spot = (p, what) => Array.isArray(p) && p.length === 2 && p.every(Number.isFinite) ? p : bad(what, "must be [x, y] in mm, in the sketch plane");

  // What each shape needs, the parts of it that can be named later, and its points in mm.
  const SHAPES = {
    line: { parts: ["start", "end"], make: (d, w) => ({ points: [spot(d.from, `${w}.from`), spot(d.to, `${w}.to`)], sizes: d.length ? [[[""], positive(d.length, `${w}.length`)]] : [] }) },
    rectangle: { parts: ["bottom", "top", "left", "right", "bottom_left", "bottom_right", "top_left", "top_right"], make: (d, w) => {
      const a = spot(d.corner, `${w}.corner`), wide = extent(d, "width", w), high = extent(d, "height", w);
      return { points: [a, [a[0] + (wide.mm ?? 40), a[1] + (high.mm ?? 30)]], sizes: [[["bottom"], wide], [["left"], high]].filter(([, v]) => !v.rough) };
    } },
    circle: { parts: ["center"], make: (d, w) => {
      const c = spot(d.center, `${w}.center`), across = extent(d, "diameter", w);
      return { points: [c, [c[0] + (across.mm ?? 20) / 2, c[1]]], sizes: across.rough ? [] : [[[""], across]] };
    } },
    arc: { parts: ["start", "end", "center"], make: (d, w) => {
      const [a, b, c] = [spot(d.from, `${w}.from`), spot(d.to, `${w}.to`), spot(d.through, `${w}.through`)];
      if (Math.abs((b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0])) < 1e-6) bad(w, "the three points of an arc cannot lie on one line");
      return { points: [a, b, c], sizes: d.radius ? [[[""], positive(d.radius, `${w}.radius`)]] : [] };
    } },
    // An edge, vertex or sketch curve from elsewhere, copied into this sketch and linked to where it came from.
    use: { parts: ["start", "end", "center"], make: () => ({ points: [], sizes: [] }) },
    point: { parts: [], make: (d, w) => ({ points: [spot(d.at, `${w}.at`)], sizes: [] }) },
  };
  // How many items each constraint takes.
  const RULES = { coincident: [2, 2], concentric: [2, 2], horizontal: [1, 2], vertical: [1, 2], parallel: [2, 2], perpendicular: [2, 2], tangent: [2, 2], equal: [2, 2], midpoint: [2, 2], normal: [2, 2], pierce: [2, 2], fix: [1, 1] };

  const sketchData = (ref) => {
    const n = findFeature(ref), f = model().featureIdToFeature.get(n.getFeatureId());
    return f?.entities ? { n, f, id: n.getFeatureId() } : stop("UNSUPPORTED", `"${ref}" is not a sketch`);
  };
  /// Every name in an existing sketch that can be constrained: entities and their end points.
  const entityIds = (f) => new Set(f.entities.flatMap((e) => [e.entityId, e.startPointId, e.endPointId, e.centerId, e.geometry?.xCenter !== undefined ? `${e.entityId}.center` : null].filter(Boolean)));

  /// Something outside the sketch: a point or curve of another sketch, a face, edge or vertex of a part, or a plane.
  /// Returns null if it is nothing of the kind, so the caller can say what would be.
  function outside(x, what, old) {
    const place = (id) => nodes().findIndex((n) => n.getFeatureId?.() === id);
    const earlier = (id, name) => { if (old && id && place(id) >= place(old.id)) bad(what, `${name} comes after this sketch in the feature list, so the sketch cannot refer to it`); };
    if (x && typeof x === "object" && x.sketch !== undefined) {
      const from = sketchData(x.sketch);
      if (from.id === old?.id) bad(what, "that is this same sketch: give the ID alone");
      if (!entityIds(from.f).has(x.item)) stop("NOT_FOUND", `${what}: ${nodeName(from.n)} has no item "${x.item}". Use an ID from get_sketch`);
      earlier(from.id, nodeName(from.n));
      return { sketch: from.id, item: x.item, text: `${x.item} of ${nodeName(from.n)}` };
    }
    if (typeof x === "string" && !metadata()[x]) {
      const n = attempt(() => findFeature(x)), id = n && planeId(x);
      if (!n) return null;
      if (n.getFeatureType() !== "defaultPlane" && !/plane|mateConnector/i.test(n.getFeatureType())) bad(what, `${nodeName(n)} is a whole feature. Name one of its edges, points or faces, or for a sketch give {sketch, item}`);
      earlier(n.getFeatureId(), nodeName(n));
      return { id, text: nodeName(n) };
    }
    const id = resolve(x, what), e = entity(id);
    earlier(e?.feature_id, e?.feature ?? id);
    return { id, text: `${label([id])}${e?.part ? ` of ${e.part}` : ""}` };
  }

  // A feature keeps the shape as it was first drawn. Where things are now is in Onshape's solution, by the same IDs.
  const solution = (n) => attempt(() => n.getComputedDataMsg().dragDisplayData.entityData) ?? {};
  const solvedPoint = (n, id) => { const p = solution(n)[id]?.points; return p?.length >= 2 ? [p[0], p[1]] : null; };
  function solved(n, e) {
    const all = { start: e.startPointId, end: e.endPointId, center: e.centerId }, out = {}, own = solution(n)[e.entityId];
    for (const [k, id] of Object.entries(all)) { const p = id && solvedPoint(n, id); if (p) out[k] = p.map(mm); }
    if (typeof own?.radius === "number") out.radius = mm(own.radius);
    if (!e.startPointId && !e.centerId && own?.points?.length === 2) out.at = [...own.points].map(mm);
    return Object.keys(out).length ? out : null;
  }
  /// Whether Onshape says that anything in the sketch can still move.
  function definedness(n) {
    const f = model().featureIdToFeature.get(n.get("featureId") ?? attempt(() => n.getFeatureId()));
    const ids = (attempt(() => n.get("featureMsg").entities) ?? f?.entities ?? []).flatMap((e) => [e.entityId, e.startPointId, e.endPointId].filter(Boolean));
    const code = attempt(() => n.getComputedDataMsg().entityStatus) ?? {}; // 1 can move, 2 cannot; other codes have not been seen
    const free = ids.filter((i) => code[i] === 1);
    if (free.length) return { fully_defined: false, free_to_move: free };
    return { fully_defined: ids.length && ids.every((i) => code[i] === 2) ? true : unknown("Onshape has not reported a known state for every entity") };
  }

  function sketchPlan(a) {
    need("Part Studio"); checkFree();
    const list = (k) => (a[k] === undefined ? [] : Array.isArray(a[k]) ? a[k] : bad(k, "must be a list"));
    if (!a.sketch === !a.plane) stop("INVALID_PARAMETER", "Give either sketch, to change one, or plane, to start a new one");
    const old = a.sketch ? sketchData(a.sketch) : null;
    if (!old && (list("set").length || list("delete").length)) stop("INVALID_PARAMETER", "set and delete need an existing sketch");
    const plane = old ? null : resolve(planeId(a.plane), "plane");
    if (plane && metadata()[plane] && entity(plane)?.shape !== "plane") bad("plane", "must be a flat face or a plane");
    const known = old ? entityIds(old.f) : new Set(), names = new Map(), refs = new Map();
    const refer = (x, what) => {
      const found = outside(x, what, old);
      if (!found) return null;
      const token = `@${found.sketch ? `${found.sketch}/${found.item}` : found.id}`;
      refs.set(token, found);
      return token;
    };
    const steps = list("draw").map((d, i) => {
      const what = d?.key || `draw[${i}]`, shape = SHAPES[d?.shape] ?? bad(what, `shape must be one of ${Object.keys(SHAPES).join(", ")}`);
      if (typeof d.key !== "string" || !/^[a-z][\w-]*$/i.test(d.key) || d.key === "origin") bad(what, "needs a key made of letters, such as \"plate\"");
      if (names.has(d.key) || known.has(d.key) || metadata()[d.key]) bad(what, "that key is already used");
      names.set(d.key, d.shape);
      const made = shape.make(d, what);
      if (made.points.length > 1 && Math.hypot(...made.points[0].map((x, k) => x - made.points[1][k])) < 1e-6) bad(what, "its points are the same");
      return { key: d.key, shape: d.shape, construction: !!d.construction, ...made,
        ...(d.shape === "use" ? { of: refer(d.of, `${what}.of`) ?? stop("NOT_FOUND", `${what}.of: nothing is called "${d.of}"`) } : {}) };
    });
    const item = (x, what) => {
      if (x === "origin" || known.has(x)) return x;
      if (typeof x !== "string" || !names.has(x.split(".")[0])) { const token = refer(x, what); if (token) return token; }
      const [key, part, more] = String(x).split("."), shape = names.get(key);
      if (!shape) stop("NOT_FOUND", `${what}: nothing is called "${x}". Use a key from draw, an ID from get_sketch or query_geometry, {sketch, item} for another sketch, a plane, or "origin"`);
      if (more !== undefined || (part !== undefined && !SHAPES[shape].parts.includes(part))) bad(what, `a ${shape} has these parts: ${SHAPES[shape].parts.join(", ") || "none"}`);
      return x;
    };
    const outer = (x) => x === "origin" || x.startsWith("@"), say = (x) => refs.get(x)?.text ?? x;
    const inside = (items, what) => items.every(outer) ? bad(what, "at least one item must belong to this sketch") : items;
    const rules = list("constraints").map((c, i) => {
      const what = `constraints[${i}]`, limits = RULES[c?.type] ?? bad(what, `type must be one of ${Object.keys(RULES).join(", ")}`);
      const items = Array.isArray(c.items) ? c.items.map((x) => item(x, what)) : bad(what, "needs items");
      if (items.length < limits[0] || items.length > limits[1] || new Set(items).size !== items.length) bad(what, `${c.type} takes ${limits[0] === limits[1] ? limits[0] : limits.join(" or ")} different items`);
      if (c.type === "fix" && outer(items[0])) bad(what, "only items of this sketch can be fixed");
      return { type: c.type, items: inside(items, what) };
    });
    const sizes = steps.flatMap((s) => s.sizes.map(([parts, v]) => ({ items: parts.map((p) => (p ? `${s.key}.${p}` : s.key)), ...v })));
    sizes.push(...list("dimensions").map((d, i) => {
      const what = `dimensions[${i}]`, items = Array.isArray(d?.items) ? d.items.map((x) => item(x, what)) : bad(what, "needs items");
      if (!items.length || items.length > 2 || new Set(items).size !== items.length) bad(what, "takes one or two different items");
      if (d.direction !== undefined && !["aligned", "horizontal", "vertical"].includes(d.direction)) bad(what, "direction must be aligned, horizontal or vertical");
      return { items: inside(items, what), direction: d.direction, ...size(d.value, what) };
    }));
    const sets = list("set").map((s, i) => {
      const what = `set[${i}]`, c = old.f.constraints.find((x) => x.entityId === s?.dimension) ?? stop("NOT_FOUND", `${what}: the sketch has no dimension ${s?.dimension}`);
      const p = constraintValue(c) ?? bad(what, `${s.dimension} is not a dimension`);
      if (s.expect !== undefined && s.expect !== p.expression) stop("STALE_STATE", `${s.dimension} was changed since, so it was not reverted`);
      return { id: c.entityId, from: p.expression, ...size(s.value, what) };
    });
    const gone = list("delete").map((id) => old.f.entities.some((e) => e.entityId === id) || old.f.constraints.some((c) => c.entityId === id) ? id : stop("NOT_FOUND", `The sketch has no entity or constraint ${id}`));
    if (!steps.length && !rules.length && !sizes.length && !sets.length && !gone.length) stop("INVALID_PARAMETER", "Nothing to do");
    if (a.name !== undefined && (typeof a.name !== "string" || !a.name.trim() || a.name.length > 200)) bad("name", "must be a short text");
    const title = old ? nodeName(old.n) : a.name ?? "New sketch";
    const told = (s) => s.of ? `${s.construction ? "construction " : ""}"${s.key}", linked to ${say(s.of)}` : `${s.construction ? "construction " : ""}${s.shape} "${s.key}" at (${s.points[0].map((x) => +x.toFixed(2)).join(", ")}) mm`;
    const changes = [
      ...(old ? [] : [{ what: `Add sketch "${title}"`, from: "", to: `on ${label([plane])}` }]),
      ...steps.map((s) => ({ what: `${title}: draw`, from: "", to: told(s) })),
      ...rules.map((r) => ({ what: `${title}: ${r.type}`, from: "", to: r.items.map(say).join(" and ") })),
      ...sizes.map((s) => ({ what: `${title}: dimension ${s.items.map(say).join(" to ")}${s.direction ? `, ${s.direction}` : ""}`, from: "", to: s.text })),
      ...sets.map((s) => ({ what: `${title}: dimension ${s.id}`, from: s.from, to: s.text })),
      ...gone.map((id) => ({ what: `${title}: delete`, from: id, to: "" })),
    ];
    const subjects = [...(old ? [] : ["new"]), ...(steps.length ? ["draw"] : []), ...(rules.length ? ["constrain"] : []), ...(sizes.length || sets.length ? ["dimension"] : []), ...(gone.length ? ["delete"] : [])];
    return { ...where(), subjects, always_ask: gone.length > 0, affects: partNames(), changes, old, plane, steps, rules, sizes, sets, gone, refs };
  }
  plans.edit_sketch = sketchPlan;

  // ---- driving the open sketch ----
  const openSketch = () => attempt(() => { const c = openEditor(); return c.isSketchFeatureController() && c.viewer.getSketch() ? c : null; });
  const closeSketch = (how) => {
    attempt(() => openSketch()?.clearSketchCreationController());
    return closeFeature(how);
  };

  /// The open sketch as Onshape has it now, including what was just added.
  const live = (c) => c.featureModel.get("featureMsg");
  const TOOL = { line: "LINESEGMENT", rectangle: "RECTANGLE_TWO_CORNERS", circle: "CIRCLE_CENTER_RADIUS", arc: "ARC_START_END_RADIUS", point: "POINT" };
  const m2 = (p) => p.map((x) => x / 1000);

  function tool(c, name) {
    c.clearSketchCreationController();
    command("START_SKETCH_TOOL", name);
    return c.getActiveCreationController() ?? stop("BRIDGE_ERROR", `Onshape did not start its ${name} function`);
  }
  /// Waits until `list` has grown and is still, and returns what is new.
  async function added(c, list, change) {
    const before = new Set(live(c)[list].map((x) => x.entityId));
    const result = await change();
    let last = 0;
    const fresh = await until(() => {
      const now = live(c)[list].filter((x) => !before.has(x.entityId)), same = now.length > 0 && now.length === last;
      last = now.length;
      return same ? now : null;
    }, 8000, 120);
    return { fresh: fresh ?? [], result };
  }

  // Onshape ignores a last point that is a few pixels from the one before, as if the hand had slipped.
  // These are the steps it takes when the point is not ignored.
  const FINISH = {
    line: (t, p) => t.line.setEndPoint(...p), circle: (t, p) => t.circle.setPerimeterPoint(...p), arc: (t, p) => t.arc.setMidPoint(...p),
    rectangle: (t, p) => { t.secondPoint = p; t.computeSecondCorner(); t.computeThirdCorner(); },
  };

  async function draw(c, s) {
    const count = s.shape === "rectangle" ? 4 : 1, t = tool(c, TOOL[s.shape]);
    c.featureModel.set("isConstruction", s.construction ? 1 : 0);
    const { fresh } = await added(c, "entities", () => {
      for (const [i, p] of s.points.entries()) {
        if (typeof t.onMouseClicked !== "function") stop("BRIDGE_ERROR", `Onshape's ${s.shape} function has changed`);
        if (s.points.slice(0, i).some((q) => t.distanceIsTooShort(m2(q), m2(p)))) {
          if (i < s.points.length - 1) stop("REGEN_ERROR", `The ends of arc "${s.key}" are too close together at the current zoom, so Onshape ignores it.`);
          FINISH[s.shape](t, m2(p));
          return t.commit();
        }
        t.onMouseClicked({ sketchPoint: m2(p), disableInferencing: true, isPointerEvent: false, originalEvent: {} });
      }
    });
    c.clearSketchCreationController();
    c.featureModel.set("isConstruction", 0);
    if (fresh.length !== count) stop("REGEN_ERROR", `Onshape did not draw ${s.shape} "${s.key}" (${fresh.length} of ${count} entities).`);
    const ids = {}, e = fresh[0];
    if (s.shape === "rectangle") {
      const side = (k) => fresh.find((x) => x.entityId.endsWith(`.${k}`)) ?? stop("BRIDGE_ERROR", "The sides of the new rectangle could not be told apart");
      for (const k of ["bottom", "top", "left", "right"]) ids[`${s.key}.${k}`] = side(k).entityId;
      for (const k of ["bottom", "top"]) { ids[`${s.key}.${k}_left`] = side(k).startPointId; ids[`${s.key}.${k}_right`] = side(k).endPointId; }
    } else {
      ids[s.key] = e.entityId;
      if (e.startPointId) { ids[`${s.key}.start`] = e.startPointId; ids[`${s.key}.end`] = e.endPointId; }
      if (["circle", "arc"].includes(s.shape)) ids[`${s.key}.center`] = e.centerId ?? `${e.entityId}.center`;
    }
    return { ids, entities: fresh.map((x) => x.entityId) };
  }

  /// Onshape's "use": it copies the selected curve into the sketch and keeps it linked.
  async function use(c, s, ref) {
    const item = await selected(c, ref);
    c.clearSketchCreationController();
    c.featureModel.set("isConstruction", s.construction ? 1 : 0);
    const { fresh } = await added(c, "entities", () => { selectionList().reset([item]); command("START_SKETCH_TOOL", "USE"); });
    c.clearSketchCreationController();
    c.featureModel.set("isConstruction", 0);
    selectionList().reset([]);
    if (fresh.length !== 1) stop("REGEN_ERROR", fresh.length ? `"${s.key}" became ${fresh.length} curves. Use its edges one by one` : `Onshape could not use ${ref.text} in this sketch`);
    const e = fresh[0], ids = { [s.key]: e.entityId };
    if (e.startPointId) { ids[`${s.key}.start`] = e.startPointId; ids[`${s.key}.end`] = e.endPointId; }
    if (e.centerId || e.geometry?.xCenter !== undefined) ids[`${s.key}.center`] = e.centerId ?? `${e.entityId}.center`;
    return { ids, entities: [e.entityId] };
  }

  /// A point on an item, in metres, so that Onshape knows which side of it is meant.
  function on(c, id) {
    if (typeof id !== "string") return [0, 0];
    const n = c.featureModel, e = live(c).entities.find((x) => x.entityId === id), ends = [e?.startPointId, e?.endPointId].map((x) => x && solvedPoint(n, x));
    if (ends[0] && ends[1]) return ends[0].map((x, k) => (x + ends[1][k]) / 2);
    return solvedPoint(n, id) ?? [0, 0];
  }
  async function selected(c, id) {
    if (id.id) return pickOf(id.id);
    if (id.sketch) {
      const find = () => { const d = c.viewer.getModelViewManagers().getManager().retrieveSketchEntityDeterministicId(id.sketch, id.item); return d ? selectionOf(d) : null; };
      return await until(find, 4000) ?? stop("UNAVAILABLE", `Onshape is not showing ${id.text}. If that sketch is hidden, the user can show it`);
    }
    if (id === "origin") return selectionOf(planeId("Origin")) ?? stop("NOT_FOUND", "The origin could not be found");
    const find = () => { const d = c.viewer.getModelViewManagers().getManager().retrieveSketchEntityDeterministicId(c.featureModel.get("featureId"), id); return d ? selectionOf(d) : null; };
    return await until(find, 4000) ?? stop("BRIDGE_ERROR", `The sketch item ${id} cannot be referred to yet`);
  }

  async function constrain(c, type, ids) {
    const items = [];
    for (const id of ids) items.push(await selected(c, id));
    c.clearSketchCreationController();
    const { fresh } = await added(c, "constraints", () => { selectionList().reset(items); command("START_CONSTRAINT_TOOL", type.toUpperCase()); });
    c.clearSketchCreationController();
    selectionList().reset([]);
    return fresh.length ? fresh.map((x) => x.entityId) : stop("REGEN_ERROR", `Onshape did not accept ${type} between these items`);
  }

  const partsOf = (x, names) => { const key = x.split(".")[0], all = Object.keys(names).filter((n) => n.startsWith(`${key}.`)); return all.length ? `it has ${all.join(", ")}` : `"${key}" has no parts`; };

  /// Where Onshape found an item it is about to dimension, in the sketch plane. This also works for items outside the sketch.
  const placeOf = (e) => e.startPoint && e.endPoint && e.isLine() ? [0, 1].map((k) => (e.startPoint[k] + e.endPoint[k]) / 2) : e.position ? [e.position[0], e.position[1]] : null;

  /// Adds a dimension with Onshape's dimension function, then gives it the wanted value.
  async function dimension(c, d, ids) {
    const items = [];
    for (const id of ids) items.push([await selected(c, id), on(c, id)]);
    selectionList().reset([]);
    const t = tool(c, "DIMENSION");
    const { fresh } = await added(c, "constraints", async () => {
      for (const [i, [selection, sketchPoint]] of items.entries()) {
        t.processSelection({ selection, sketchPoint: [...sketchPoint] });
        const known = () => { const e = i ? t.dimension?.secondEntity : t.dimension?.firstEntity; return e && (e.isPoint() || e.isLine() || e.isCircle()); };
        if (!(await until(known, 4000))) stop("REGEN_ERROR", `Onshape cannot dimension ${ids[i].text ?? d.items[i]}`);
        // Only Onshape knows where an outside item lies in this sketch, and it needs that to tell which side is meant.
        const found = typeof ids[i] === "string" ? null : placeOf(i ? t.dimension.secondEntity : t.dimension.firstEntity);
        if (found) t.dimension[i ? "setSecondLocation" : "setFirstLocation"](found);
      }
      // Onshape decides what is measured between two points by where the label is: between them is the straight
      // distance, below is horizontal, beside is vertical.
      const at = items.map(([, p], i) => placeOf(i ? t.dimension.secondEntity : t.dimension.firstEntity) ?? p), gap = 0.01;
      const mid = at.length > 1 ? at[0].map((x, k) => (x + at[1][k]) / 2) : at[0].map((x) => x + gap);
      const text = d.direction === "horizontal" ? [mid[0], Math.min(...at.map((p) => p[1])) - gap] : d.direction === "vertical" ? [Math.min(...at.map((p) => p[0])) - gap, mid[1]] : mid;
      t.onMoveDimension({ sketchPoint: text });
      t.commit();
    });
    const made = fresh.find(constraintValue) ?? stop("REGEN_ERROR", `Onshape did not add the dimension on ${d.items.map((x) => ids[d.items.indexOf(x)].text ?? x).join(" and ")}`);
    t.closeEditBox();
    c.clearSketchCreationController();
    await setValue(c, made.entityId, d);
    return made.entityId;
  }
  const same = (a, b) => String(a ?? "").replace(/\s+/g, "") === String(b ?? "").replace(/\s+/g, "");
  async function setValue(c, id, want) {
    const get = () => live(c).constraints.find((x) => x.entityId === id), k = get(), p = constraintValue(k ?? {})?.clone();
    if (!p) stop("BRIDGE_ERROR", `Dimension ${id} has no value to set`);
    if (same(p.expression, want.text)) return;
    p.expression = want.text;
    c.onConstraintParameterChanged(k, p);
    if (!(await until(() => same(constraintValue(get())?.expression, want.text), 6000))) stop("REGEN_ERROR", `Onshape did not accept ${want.text} for dimension ${id}`);
  }

  /// New points that are exactly where existing geometry is, without anything that keeps them there. Such a point was
  /// worked out from numbers, and stays behind when the other thing moves.
  function unattached(c, names, { steps, rules, sizes, refs }, own) {
    const tied = new Set([...rules, ...sizes].filter((r) => r.items.some((x) => x === "origin" || refs.has(x))).flatMap((r) => r.items));
    const sketch = c.viewer.getSketch(), there = Object.keys(metadata()).map(entity).filter((e) => e && e.feature_id !== own && Array.isArray(e.centre) && (e.kind === "vertex" || e.shape === "circle"));
    const flat = there.map((e) => ({ e, p: [...sketch.worldToPlane(e.centre.map((x) => x / 1000))].slice(0, 2).map(mm) }));
    const out = [];
    for (const [name, id] of Object.entries(names)) {
      const s = steps.find((x) => x.key === name.split(".")[0]);
      if (s.of || (name === s.key && s.shape !== "point")) continue; // a copy is linked, and a circle is judged by its centre
      const here = !tied.has(name) && solvedPoint(c.featureModel, id)?.map(mm);
      const hit = here && flat.find(({ p }) => near(p[0], here[0], 0.005) && near(p[1], here[1], 0.005));
      if (hit) out.push({ item: name, same_place_as: { id: hit.e.id, kind: hit.e.kind, shape: hit.e.shape, part: hit.e.part, feature: hit.e.feature } });
    }
    return out;
  }
  /// What the sketch depends on, and what it only happens to match. Nothing here blocks an edit.
  function design(c, names, plan, own) {
    const { steps, rules, sizes, refs } = plan, used = new Set([...steps.map((s) => s.of), ...[...rules, ...sizes].flatMap((r) => r.items)].filter((x) => refs.has(x)));
    const loose = attempt(() => unattached(c, names, plan, own)) ?? unknown("the positions could not be compared");
    const pairs = sizes.filter((a) => a.direction === "horizontal" && sizes.some((b) => b.direction === "vertical" && a.items.every((x) => b.items.includes(x))));
    return { linked_to: [...used].map((x) => refs.get(x).text),
      ...(Array.isArray(loose) && !loose.length ? {} : { not_attached: loose }),
      ...(Array.isArray(loose) && loose.length ? { not_attached_note: "These only match existing geometry by number. If they belong together, make them coincident or concentric with it, or draw it with use, and drop the dimensions that repeat it." } : {}),
      ...(pairs.length ? { placed_by_x_and_y: pairs.map((p) => p.items.map((x) => refs.get(x)?.text ?? x)) } : {}) };
  }

  edits.edit_sketch = async (a) => {
    const plan = sketchPlan(a), { old, steps, rules, sizes, sets, gone, refs } = plan, names = {}, made = { entities: [], constraints: [], dimensions: [] };
    const before = partNames().length, was = stored();
    let c, id, report;
    touch();
    try {
      if (old) { selectionList().reset([]); command("OPEN_FEATURE_WITH_ID", old.id); }
      else { selectionList().reset([pickOf(plan.plane)]); command("CREATE_FEATURE", "newSketch", attempt(() => findSpec("newSketch").getNamespace()) || ""); }
      c = await until(openSketch, 10000) ?? stop("BRIDGE_ERROR", "Onshape did not open the sketch");
      id = c.featureModel.get("featureId");
      if (old && id !== old.id) stop("BRIDGE_ERROR", "Onshape opened another sketch");
      await settled();
      selectionList().reset([]);
      const real = (x) => refs.get(x) ?? names[x] ?? (x.includes(".") && steps.some((s) => s.of && x.startsWith(`${s.key}.`)) ? stop("INVALID_PARAMETER", `"${x}" does not exist: ${partsOf(x, names)}`) : x);
      if (gone.length) {
        c.deleteSketchEntities(gone);
        const left = () => { const f = live(c); return gone.filter((x) => f.entities.some((e) => e.entityId === x) || f.constraints.some((k) => k.entityId === x)); };
        if (!(await until(() => !left().length, 6000))) stop("REGEN_ERROR", `Onshape did not delete ${left().join(", ")}`);
      }
      for (const s of sets) await setValue(c, s.id, s);
      for (const s of steps) { const r = s.of ? await use(c, s, refs.get(s.of)) : await draw(c, s); Object.assign(names, r.ids); made.entities.push(...r.entities); }
      for (const r of rules) made.constraints.push(...await constrain(c, r.type, r.items.map(real)));
      for (const d of sizes) made.dimensions.push({ id: await dimension(c, d, d.items.map(real)), items: d.items, value: d.text });
      await settled(400);
      const error = attempt(() => c.featureModel.getHasRegenError()) ? attempt(() => c.featureModel.get("regenErrorMsg")) || "Onshape could not solve this sketch" : null;
      if (error) stop("REGEN_ERROR", error);
      report = { names, ...made, ...definedness(c.featureModel), ...design(c, names, plan, id) };
      report.dimensions = made.dimensions.map((d) => ({ ...d, items: d.items.map((x) => refs.get(x)?.text ?? x) }));
      if (!(await closeSketch(a.preview ? "cancel" : "accept"))) stop("BRIDGE_ERROR", "The sketch did not close");
    } catch (e) {
      const clean = await closeSketch("cancel").catch(() => false) && await until(() => stored() === was, 8000);
      if (e instanceof Stop && clean && id) e.data = { ...e.data, applied: false };
      if (e instanceof Stop) { e.message += clean ? " Nothing was changed." : " vibeCAD could not confirm that everything was put back. Read the model again."; }
      throw e;
    }
    if (a.preview) {
      if (!(await until(() => stored() === was, 8000))) stop("BRIDGE_ERROR", "The preview was cancelled, but vibeCAD could not confirm that everything was put back. Read the model again.");
      return { applied: false, preview: report };
    }

    // Read back what was stored, not what was asked for.
    const f = model().featureIdToFeature.get(id);
    if (!f?.entities) stop("BRIDGE_ERROR", "The sketch is not in the feature list after accepting it. Read the model again.");
    const missing = [...made.entities.filter((x) => !f.entities.some((e) => e.entityId === x)),
      ...made.dimensions.filter((d) => !same(constraintValue(f.constraints.find((k) => k.entityId === d.id) ?? {})?.expression, d.value)).map((d) => d.id),
      ...sets.filter((s) => !same(constraintValue(f.constraints.find((k) => k.entityId === s.id) ?? {})?.expression, s.text)).map((s) => s.id)];
    let unnamed = null;
    if (!old && a.name) {
      await act.renameFeature(id, a.name).catch((e) => { unnamed = `Added, but not renamed: ${e.message}`; });
    }
    const back = [...made.entities, ...made.constraints, ...made.dimensions.map((d) => d.id)];
    const undo = !old ? { undo: { tool: "organize_features", args: { action: "delete", feature: id } } }
      : gone.length ? { undo_note: "Deleted sketch items cannot be restored by vibeCAD. The user can press Ctrl+Z." }
        : { undo: { tool: "edit_sketch", args: { sketch: id, ...(back.length ? { delete: back } : {}), ...(sets.length ? { set: sets.map((s) => ({ dimension: s.id, value: s.from, expect: s.text })) } : {}) } } };
    return { applied: true, feature_id: id, name: nodeName(findFeature(id)), ...report, error: problem(findFeature(id)),
      ...(missing.length ? { warning: `Stored differently or missing: ${missing.join(", ")}` } : {}), ...(unnamed ? { name_warning: unnamed } : {}),
      errors: model().regenErrors.errors.length, parts: parts().map(({ id, name, box }) => ({ id, name, box })), part_count_before: before, ...undo };
  };
