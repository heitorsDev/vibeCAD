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
  const spot = (p, what) => Array.isArray(p) && p.length === 2 && p.every(Number.isFinite) ? p : bad(what, "must be [x, y] in mm, in the sketch plane");

  // What each shape needs, the parts of it that can be named later, and its points in mm.
  const SHAPES = {
    line: { parts: ["start", "end"], make: (d, w) => ({ points: [spot(d.from, `${w}.from`), spot(d.to, `${w}.to`)], sizes: d.length ? [[[""], positive(d.length, `${w}.length`)]] : [] }) },
    rectangle: { parts: ["bottom", "top", "left", "right", "bottom_left", "bottom_right", "top_left", "top_right"], make: (d, w) => {
      const a = spot(d.corner, `${w}.corner`), wide = positive(d.width, `${w}.width`), high = positive(d.height, `${w}.height`);
      return { points: [a, [a[0] + (wide.mm ?? 40), a[1] + (high.mm ?? 30)]], sizes: [[["bottom"], wide], [["left"], high]] };
    } },
    circle: { parts: ["center"], make: (d, w) => {
      const c = spot(d.center, `${w}.center`), across = positive(d.diameter, `${w}.diameter`);
      return { points: [c, [c[0] + (across.mm ?? 20) / 2, c[1]]], sizes: [[[""], across]] };
    } },
    arc: { parts: ["start", "end", "center"], make: (d, w) => {
      const [a, b, c] = [spot(d.from, `${w}.from`), spot(d.to, `${w}.to`), spot(d.through, `${w}.through`)];
      if (Math.abs((b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0])) < 1e-6) bad(w, "the three points of an arc cannot lie on one line");
      return { points: [a, b, c], sizes: d.radius ? [[[""], positive(d.radius, `${w}.radius`)]] : [] };
    } },
    point: { parts: [], make: (d, w) => ({ points: [spot(d.at, `${w}.at`)], sizes: [] }) },
  };
  // How many items each constraint takes.
  const RULES = { coincident: [2, 2], concentric: [2, 2], horizontal: [1, 2], vertical: [1, 2], parallel: [2, 2], perpendicular: [2, 2], tangent: [2, 2], equal: [2, 2], midpoint: [2, 2], fix: [1, 1] };

  const sketchData = (ref) => {
    const n = findFeature(ref), f = model().featureIdToFeature.get(n.getFeatureId());
    return f?.entities ? { n, f, id: n.getFeatureId() } : stop("UNSUPPORTED", `"${ref}" is not a sketch`);
  };
  /// Every name in an existing sketch that can be constrained: entities and their end points.
  const entityIds = (f) => new Set(f.entities.flatMap((e) => [e.entityId, e.startPointId, e.endPointId, e.centerId, e.geometry?.xCenter !== undefined ? `${e.entityId}.center` : null].filter(Boolean)));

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
    const known = old ? entityIds(old.f) : new Set(), names = new Map();
    const steps = list("draw").map((d, i) => {
      const what = d?.key || `draw[${i}]`, shape = SHAPES[d?.shape] ?? bad(what, `shape must be one of ${Object.keys(SHAPES).join(", ")}`);
      if (typeof d.key !== "string" || !/^[a-z][\w-]*$/i.test(d.key) || d.key === "origin") bad(what, "needs a key made of letters, such as \"plate\"");
      if (names.has(d.key) || known.has(d.key)) bad(what, "that key is already used");
      names.set(d.key, d.shape);
      const made = shape.make(d, what);
      if (made.points.length > 1 && Math.hypot(...made.points[0].map((x, k) => x - made.points[1][k])) < 1e-6) bad(what, "its points are the same");
      return { key: d.key, shape: d.shape, construction: !!d.construction, ...made };
    });
    const item = (x, what) => {
      if (x === "origin" || known.has(x)) return x;
      const [key, part, more] = String(x).split("."), shape = names.get(key);
      if (!shape) stop("NOT_FOUND", `${what}: nothing is called "${x}". Use a key from draw, an ID from get_sketch, or "origin"`);
      if (more !== undefined || (part !== undefined && !SHAPES[shape].parts.includes(part))) bad(what, `a ${shape} has these parts: ${SHAPES[shape].parts.join(", ") || "none"}`);
      return x;
    };
    const rules = list("constraints").map((c, i) => {
      const what = `constraints[${i}]`, limits = RULES[c?.type] ?? bad(what, `type must be one of ${Object.keys(RULES).join(", ")}`);
      const items = Array.isArray(c.items) ? c.items.map((x) => item(x, what)) : bad(what, "needs items");
      if (items.length < limits[0] || items.length > limits[1] || new Set(items).size !== items.length) bad(what, `${c.type} takes ${limits[0] === limits[1] ? limits[0] : limits.join(" or ")} different items`);
      return { type: c.type, items };
    });
    const sizes = steps.flatMap((s) => s.sizes.map(([parts, v]) => ({ items: parts.map((p) => (p ? `${s.key}.${p}` : s.key)), of: s.key, ...v })));
    sizes.push(...list("dimensions").map((d, i) => {
      const what = `dimensions[${i}]`, items = Array.isArray(d?.items) ? d.items.map((x) => item(x, what)) : bad(what, "needs items");
      if (!items.length || items.length > 2 || new Set(items).size !== items.length) bad(what, "takes one or two different items");
      if (d.direction !== undefined && !["horizontal", "vertical"].includes(d.direction)) bad(what, "direction must be horizontal or vertical");
      return { items, direction: d.direction, ...size(d.value, what) };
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
    const told = (s) => `${s.construction ? "construction " : ""}${s.shape} "${s.key}" at (${s.points[0].map((x) => +x.toFixed(2)).join(", ")}) mm`;
    const changes = [
      ...(old ? [] : [{ what: `Add sketch "${title}"`, from: "", to: `on ${label([plane])}` }]),
      ...steps.map((s) => ({ what: `${title}: draw`, from: "", to: told(s) })),
      ...rules.map((r) => ({ what: `${title}: ${r.type}`, from: "", to: r.items.join(" and ") })),
      ...sizes.map((s) => ({ what: `${title}: dimension ${s.items.join(" to ")}`, from: "", to: s.text })),
      ...sets.map((s) => ({ what: `${title}: dimension ${s.id}`, from: s.from, to: s.text })),
      ...gone.map((id) => ({ what: `${title}: delete`, from: id, to: "" })),
    ];
    const subjects = [...(old ? [] : ["new"]), ...(steps.length ? ["draw"] : []), ...(rules.length ? ["constrain"] : []), ...(sizes.length || sets.length ? ["dimension"] : []), ...(gone.length ? ["delete"] : [])];
    return { ...where(), subjects, always_ask: gone.length > 0, affects: partNames(), changes, old, plane, steps, rules, sizes, sets, gone };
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
  /// Makes a change and waits for the constraint it adds.
  async function added(c, change) {
    const before = new Set(live(c).constraints.map((x) => x.entityId));
    await change();
    return await until(() => { const now = live(c).constraints.filter((x) => !before.has(x.entityId)); return now.length ? now : null; }, 8000) ?? [];
  }

  // Onshape ignores a last point that is a few pixels from the one before, as if the hand had slipped.
  // These are the steps it takes when the point is not ignored.
  const FINISH = {
    line: (t, p) => t.line.setEndPoint(...p), circle: (t, p) => t.circle.setPerimeterPoint(...p), arc: (t, p) => t.arc.setMidPoint(...p),
    rectangle: (t, p) => { t.secondPoint = p; t.computeSecondCorner(); t.computeThirdCorner(); },
  };

  /// What a sketch function sends while `f` runs. Onshape makes the ID of a new shape itself and puts it in there,
  /// so the next steps can refer to the shape without waiting for the answer. Onshape handles them in order.
  function sentBy(t, f) {
    const send = t.sendCreationMessage, sent = [];
    if (typeof send !== "function") stop("BRIDGE_ERROR", "Onshape's sketch functions have changed");
    t.sendCreationMessage = function (m, ...rest) { sent.push(m); return send.call(this, m, ...rest); };
    try { f(); } finally { delete t.sendCreationMessage; }
    return sent;
  }

  // Each shape's own functions for its size, with the value in the same message. `items` is what the dimension is stored on.
  const between = (a, b) => a.map((x, k) => (x + b[k]) / 2), GAP = 0.01;
  const OWN_SIZE = {
    line: (t, id, p, d) => t.addLengthDimensionToLine(between(...p).map((x) => x + GAP), d.mm / 1000, d.text, id, null),
    circle: (t, id, p, d) => t.addDiameterDimensionToCircle([p[1][0] + GAP, p[0][1] + GAP], d.mm / 1000, d.text, id),
    arc: (t, id, p, d) => t.addRadiusDimensionToArc(p[2].map((x) => x + GAP), d.mm / 1000, d.text, id),
    rectangle: (t, id, p, d) => {
      const wide = d.items[0].endsWith(".bottom"), mid = between(...p);
      t.updateRectangleDimensions(wide ? [mid[0], Math.min(p[0][1], p[1][1]) - GAP] : [Math.min(p[0][0], p[1][0]) - GAP, mid[1]], d.mm / 1000, d.text, wide, id);
    },
  };
  const sizeItems = (s, id, d) => s.shape !== "rectangle" ? [id] : (d.items[0].endsWith(".bottom") ? ["left", "right"] : ["top", "bottom"]).map((k) => `${id}.${k}`);

  /// Sends one shape and its own sizes. Returns the ID Onshape gave it.
  function draw(c, s, sizes) {
    const t = tool(c, TOOL[s.shape]), points = s.points.map(m2);
    c.featureModel.set("isConstruction", s.construction ? 1 : 0);
    const [message] = sentBy(t, () => {
      for (const [i, p] of points.entries()) {
        if (typeof t.onMouseClicked !== "function") stop("BRIDGE_ERROR", `Onshape's ${s.shape} function has changed`);
        if (points.slice(0, i).some((q) => t.distanceIsTooShort(q, p))) {
          if (i < points.length - 1) stop("REGEN_ERROR", `The ends of arc "${s.key}" are too close together at the current zoom, so Onshape ignores it.`);
          FINISH[s.shape](t, p);
          return t.commit();
        }
        t.onMouseClicked({ sketchPoint: [...p], disableInferencing: true, isPointerEvent: false, originalEvent: {} });
      }
    });
    const id = message?.sketchEntityId ?? stop("REGEN_ERROR", `Onshape did not draw ${s.shape} "${s.key}"`);
    // The value of an expression is not known here, so those take the longer way.
    for (const d of sizes) if (!d.expression) { OWN_SIZE[s.shape](t, id, points, d); d.stored_on = sizeItems(s, id, d); }
    c.clearSketchCreationController();
    c.featureModel.set("isConstruction", 0);
    return id;
  }
  /// The names of a shape's parts, once Onshape has it.
  async function drawn(c, s, id) {
    const count = s.shape === "rectangle" ? 4 : 1, mine = () => live(c).entities.filter((x) => x.entityId === id || (count > 1 && x.entityId.startsWith(`${id}.`)));
    const fresh = await until(() => { const now = mine(); return now.length >= count ? now : null; }, 8000);
    if (fresh?.length !== count) stop("REGEN_ERROR", `Onshape did not draw ${s.shape} "${s.key}" (${mine().length} of ${count} entities).`);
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
  /// The dimension that a shape's own function added.
  async function ownSize(c, d, before) {
    const mine = (k) => !before.has(k.entityId) && constraintValue(k) && d.stored_on.every((id) => k.parameters.some((p) => p.value === id));
    return (await until(() => live(c).constraints.find(mine), 8000))?.entityId ?? stop("REGEN_ERROR", `Onshape did not add the dimension on ${d.items.join(" and ")}`);
  }

  /// A point on an item, in metres, so that Onshape knows which side of it is meant.
  function on(c, id) {
    const n = c.featureModel, e = live(c).entities.find((x) => x.entityId === id), ends = [e?.startPointId, e?.endPointId].map((x) => x && solvedPoint(n, x));
    if (ends[0] && ends[1]) return ends[0].map((x, k) => (x + ends[1][k]) / 2);
    return solvedPoint(n, id) ?? [0, 0];
  }
  async function selected(c, id) {
    if (id === "origin") return selectionOf(planeId("Origin")) ?? stop("NOT_FOUND", "The origin could not be found");
    const find = () => { const d = c.viewer.getModelViewManagers().getManager().retrieveSketchEntityDeterministicId(c.featureModel.get("featureId"), id); return d ? selectionOf(d) : null; };
    return await until(find, 4000) ?? stop("BRIDGE_ERROR", `The sketch item ${id} cannot be referred to yet`);
  }

  async function constrain(c, type, ids) {
    const items = [];
    for (const id of ids) items.push(await selected(c, id));
    c.clearSketchCreationController();
    const fresh = await added(c, () => { selectionList().reset(items); command("START_CONSTRAINT_TOOL", type.toUpperCase()); });
    c.clearSketchCreationController();
    selectionList().reset([]);
    return fresh.length ? fresh.map((x) => x.entityId) : stop("REGEN_ERROR", `Onshape did not accept ${type} between these items`);
  }

  /// Adds a dimension with Onshape's dimension function. It starts with the value as drawn.
  async function dimension(c, d, ids) {
    const items = [];
    for (const id of ids) items.push([await selected(c, id), on(c, id)]);
    selectionList().reset([]);
    const at = items.map(([, p]) => p), mid = at.length > 1 ? between(...at) : at[0], gap = GAP;
    const low = Math.min(...at.map((p) => p[1])), left = Math.min(...at.map((p) => p[0]));
    // Between two points, Onshape decides the direction by where the label is: below is horizontal, beside is vertical.
    const text = d.direction === "horizontal" ? [mid[0], low - gap] : d.direction === "vertical" ? [left - gap, mid[1]] : [mid[0] + gap, mid[1] + gap];
    const t = tool(c, "DIMENSION");
    const fresh = await added(c, async () => {
      for (const [i, [selection, sketchPoint]] of items.entries()) {
        t.processSelection({ selection, sketchPoint: [...sketchPoint] });
        const known = () => { const e = i ? t.dimension?.secondEntity : t.dimension?.firstEntity; return e && (e.isPoint() || e.isLine() || e.isCircle()); };
        if (!(await until(known, 4000))) stop("REGEN_ERROR", `Onshape cannot dimension ${d.items[i]}`);
      }
      t.onMoveDimension({ sketchPoint: text });
      t.commit();
    });
    const made = fresh.find(constraintValue) ?? stop("REGEN_ERROR", `Onshape did not add the dimension on ${d.items.join(" and ")}`);
    t.closeEditBox();
    c.clearSketchCreationController();
    return made.entityId;
  }
  const same = (a, b) => String(a ?? "").replace(/\s+/g, "") === String(b ?? "").replace(/\s+/g, "");
  /// Sends new values together, then waits until Onshape has them all.
  async function setValues(c, wants) {
    const get = (id) => live(c).constraints.find((x) => x.entityId === id), now = (w) => constraintValue(get(w.id) ?? {})?.expression;
    for (const w of wants) {
      const k = get(w.id), p = constraintValue(k ?? {})?.clone() ?? stop("BRIDGE_ERROR", `Dimension ${w.id} has no value to set`);
      if (same(p.expression, w.text)) continue;
      p.expression = w.text;
      c.onConstraintParameterChanged(k, p);
    }
    const left = () => wants.filter((w) => !same(now(w), w.text));
    if (!(await until(() => !left().length, 8000))) stop("REGEN_ERROR", `Onshape did not accept ${left().map((w) => `${w.text} for dimension ${w.id}`).join(", ")}`);
  }

  edits.edit_sketch = async (a) => {
    const plan = sketchPlan(a), { old, steps, rules, sizes, sets, gone } = plan, names = {}, made = { entities: [], constraints: [], dimensions: [] };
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
      const real = (x) => names[x] ?? x;
      if (gone.length) {
        c.deleteSketchEntities(gone);
        const left = () => { const f = live(c); return gone.filter((x) => f.entities.some((e) => e.entityId === x) || f.constraints.some((k) => k.entityId === x)); };
        if (!(await until(() => !left().length, 6000))) stop("REGEN_ERROR", `Onshape did not delete ${left().join(", ")}`);
      }
      if (sets.length) await setValues(c, sets);
      const earlier = new Set(live(c).constraints.map((k) => k.entityId));
      const sent = steps.map((s) => [s, draw(c, s, sizes.filter((d) => d.of === s.key))]);
      for (const [s, id] of sent) { const r = await drawn(c, s, id); Object.assign(names, r.ids); made.entities.push(...r.entities); }
      for (const d of sizes) if (d.stored_on) d.id = await ownSize(c, d, earlier);
      for (const r of rules) made.constraints.push(...await constrain(c, r.type, r.items.map(real)));
      for (const d of sizes) d.id ??= await dimension(c, d, d.items.map(real));
      await setValues(c, sizes);
      made.dimensions.push(...sizes.map((d) => ({ id: d.id, items: d.items, value: d.text })));
      await settled();
      const error = attempt(() => c.featureModel.getHasRegenError()) ? attempt(() => c.featureModel.get("regenErrorMsg")) || "Onshape could not solve this sketch" : null;
      if (error) stop("REGEN_ERROR", error);
      report = { names, ...made, ...definedness(c.featureModel) };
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
