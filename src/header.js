// The options bar above Onshape, the approval card and the Activity, Style and Settings panels.
const appShown = () => [...document.querySelectorAll("nav.navbar, form, input")].some((e) => e.getClientRects().length > 0);
const control = (action) => window.__osbControl(action);
// terminal.js replaces this to follow the state and the style.
let changed = () => {};
let state = { sharing: null }, scriptFailed = false;

// Only real clicks count, never ones made by a script.
const onClick = (e, f) => e.addEventListener("click", (ev) => { if (ev.isTrusted) f(); });

const knob = make("span", { className: "knob" });
const toggle = make("button", { className: "switch", type: "button" }, knob);
toggle.setAttribute("role", "switch");
toggle.setAttribute("aria-label", "Share Onshape context with agents");
const label = make("strong"), detail = make("span", { className: "detail" }), read = make("span", { className: "read" });
const documents = make("button", { type: "button", textContent: "Documents" });
const reload = make("button", { type: "button", textContent: "Reload" });
onClick(toggle, () => state.sharing !== null && control(state.sharing ? "share_off" : "share_on"));
onClick(documents, () => { location.href = "/documents"; });
onClick(reload, () => location.reload());

const activity = make("button", { type: "button", textContent: "Activity" });
onClick(activity, () => { open = open === "activity" ? null : "activity"; draw(); });
const styling = make("button", { type: "button", textContent: "Style" });
onClick(styling, () => { open = open === "style" ? null : "style"; draw(); });
const settings = make("button", { type: "button", textContent: "Settings" });
onClick(settings, () => { open = open === "settings" ? null : "settings"; draw(); });
// Shown while there is something to install or to restart.
const news = make("button", { type: "button", className: "news", hidden: true });
onClick(news, () => { open = "settings"; draw(); });
// terminal.js puts its buttons here.
const slot = make("span", { className: "slot" });
const yolo = make("b", { className: "yolo", textContent: "YOLO", title: "Agents change the model without asking. Change this under Activity.", hidden: true });
const bar = make("div", { className: "bar" }, make("span", { className: "logo" }, "vibe", make("b", { textContent: "CAD" })), toggle, label, yolo, detail, read, news, slot, activity, styling, settings, documents, reload);
const card = make("div", { className: "panel pop card", hidden: true }), panel = make("div", { className: "panel pop", hidden: true });
let open = null, cardId = null, panelText = "";
const send = (msg) => control(JSON.stringify(msg));
const button = (text, f, className = "") => { const b = make("button", { type: "button", textContent: text, className }); onClick(b, f); return b; };

// The card for one request. Built once per request, so typing a note is never interrupted.
function drawCard() {
  const a = state.ask;
  card.hidden = !a;
  if (!a) { cardId = null; return; }
  if (cardId === a.id) return;
  cardId = a.id;
  const note = make("input", { type: "text", placeholder: "Optional note to the agent", maxLength: 500 });
  note.addEventListener("keydown", (e) => e.stopPropagation());
  const reply = (choice) => () => send({ do: "answer", id: a.id, choice, note: note.value });
  if (a.kind === "pick") {
    card.replaceChildren(make("p", {}, make("b", { textContent: a.client }), " asks you to select:"), make("p", { textContent: a.message }),
      note, make("div", { className: "row" }, button("Use my selection", reply("picked"), "main"), button("Decline", reply("deny"))));
    return;
  }
  const rows = (a.changes || []).slice(0, a.always_ask ? 400 : 40).map((c) => make("li", {}, c.what, c.from || c.to ? ": " : "", c.from ? make("s", { textContent: c.from }) : "", c.from && c.to ? " → " : "", make("b", { textContent: c.to || "" })));
  const more = (a.changes || []).length - rows.length;
  const buttons = [button("Allow once", reply("once"), "main")];
  if (!a.always_ask && a.rules.length) buttons.push(button("Allow for this session", reply("session")), button("Always allow", reply("always")));
  buttons.push(button("Deny", reply("deny")));
  card.replaceChildren(make("p", {}, make("b", { textContent: a.client }), " wants to change ", make("b", { textContent: a.place || "this document" })),
    make("ul", {}, ...rows, ...(more > 0 ? [make("li", { textContent: `and ${more} more` })] : [])),
    ...(a.affects?.length ? [make("p", { className: "dim", textContent: `Parts here: ${a.affects.slice(0, 8).join(", ")}` })] : []),
    ...(!a.always_ask && a.rules.length ? [make("p", { className: "dim", textContent: `Rule: ${a.rules.join(", ")}` })] : []), note, make("div", { className: "row" }, ...buttons));
}

const MODES = { plan: ["Plan", "Agents can look and suggest, but change nothing"], ask: ["Ask", "Each edit asks you, unless a rule allows it"], "accept-edits": ["Accept edits", "Edits run directly. Deleting and similar still ask"], yolo: ["Yolo", "Nothing asks, not even deleting. Rules under Never allowed still hold"] };
function drawPanel() {
  panel.hidden = !open;
  activity.setAttribute("aria-expanded", String(open === "activity")); styling.setAttribute("aria-expanded", String(open === "style")); settings.setAttribute("aria-expanded", String(open === "settings"));
  if (open === "style") return drawStyle();
  if (open === "settings") return drawSettings();
  const r = state.rules || {}, key = JSON.stringify([open, r, state.log]);
  if (!open || key === panelText) return;
  panelText = key;
  const rule = (x) => make("li", {}, x, " ", button("Remove", () => send({ do: "forget_rule", rule: x })));
  const allowed = [...(r.allow || []), ...(r.session_allow || [])];
  panel.replaceChildren(
    make("h3", { textContent: "How edits run" }),
    make("div", { className: "row" }, ...Object.entries(MODES).map(([k, [name, why]]) => { const b = button(name, () => send({ do: "mode", mode: k }), r.mode === k ? "main" : ""); b.title = why; b.setAttribute("aria-pressed", String(r.mode === k)); return b; })),
    make("p", { className: "dim", textContent: MODES[r.mode]?.[1] || "" }),
    ...(r.unconfirmed ? [make("p", { textContent: "The rules file was changed outside vibeCAD. Its permissions are off until you confirm them." }), button("Confirm the new rules", () => send({ do: "confirm_rules" }))] : []),
    make("h3", { textContent: "Allowed without asking" }), allowed.length ? make("ul", {}, ...allowed.map(rule)) : make("p", { className: "dim", textContent: "Nothing yet" }),
    ...((r.deny || []).length ? [make("h3", { textContent: "Never allowed" }), make("ul", {}, ...r.deny.map((x) => make("li", { textContent: x })))] : []),
    make("h3", { textContent: "Changes by agents" }),
    (state.log || []).length ? make("ul", {}, ...state.log.map((e) => make("li", { className: e.undone ? "dim" : "" },
      `${new Date(e.at).toLocaleTimeString()} ${e.client}: `, (e.changes || []).slice(0, 4).map((c) => `${c.what}${c.from || c.to ? ` ${c.from || ""} → ${c.to || ""}` : ""}`).join("; "), e.undone ? " (undone)" : ""))) : make("p", { className: "dim", textContent: "None since vibeCAD started" }));
}
// The Settings panel: the version and its updates.
function drawSettings() {
  const u = state.update || {}, busy = ["checking", "downloading", "installing"].includes(u.step), key = `settings${JSON.stringify(u)}`;
  if (panelText === key) return;
  panelText = key;
  const ask = (what, more) => () => send({ do: "update", what, ...more });
  const says = u.step === "checking" ? "Checking for updates…" : u.step === "downloading" ? `Downloading ${u.offer}…` : u.step === "installing" ? `Installing ${u.offer}…`
    : u.step === "installed" ? `${u.offer} is installed. It opens the next time you start vibeCAD.`
    : u.offer ? `${u.offer} is available.` : u.checked_at ? `No newer version. Checked at ${new Date(u.checked_at).toLocaleTimeString()}.` : "Not checked yet.";
  const box = (name, k, why) => {
    const input = make("input", { type: "checkbox", checked: u[k] === true });
    input.setAttribute("aria-label", name);
    input.addEventListener("change", (e) => { if (e.isTrusted) ask("set", { [k]: input.checked })(); });
    return [make("label", { className: "choice" }, input, name), make("p", { className: "dim", textContent: why })];
  };
  const buttons = u.step === "installed" ? [button("Restart now", ask("restart"), "main")]
    : busy ? [] : [...(u.offer ? [button("Install update", ask("install"), "main")] : []), button("Check now", ask("check"))];
  panel.replaceChildren(make("h3", { textContent: "Updates" }), make("p", {}, "vibeCAD ", make("b", { textContent: u.version || "" })), make("p", { textContent: says }),
    ...(u.error ? [make("p", { className: "bad", textContent: u.error })] : []),
    ...(u.step === "installed" ? [make("p", { className: "dim", textContent: "Restarting closes the window and ends the agent in the terminal." })] : []),
    make("div", { className: "row" }, ...buttons),
    ...box("Check automatically", "automatic", "When vibeCAD starts, and every 6 hours. Nothing is installed until you press Install update."),
    ...box("Include release candidates", "candidates", "Early versions for testing. They can have more bugs."));
}
// The Style panel. A change shows at once and is saved a moment later.
const STYLE = [
  ["Colours", [["accent", "Accent"], ["background", "Background"], ["text", "Text"]]],
  ["Glass", [["glass", "Wallpaper glass"], ["glass_opacity", "Tint", 0, 100, "%"], ["blur", "Blur", 0, 80, "px"], ["saturation", "Saturation", 0, 200, "%"]]],
  ["Onshape", [["onshape_style", "Match this style"], ["onshape_opacity", "Tint", 0, 100, "%"], ["onshape_font", "Monospace font"]]],
  ["Layout", [["radius", "Corners", 0, 28, "px"], ["gap", "Gap", 0, 32, "px"], ["terminal_width", "Terminal width", 280, 1200, "px"], ["font_size", "Terminal text", 9, 22, "px"]]],
];
// Saturation is that of the wallpaper: 0 leaves the glass without a colour of its own.
const PRESETS = [
  ["Ember", { accent: "#ff8a1f", background: "#0e0d0c", text: "#ece6df", saturation: 120 }],
  ["Unimate", { accent: "#a24bff", background: "#050505", text: "#ffffff", saturation: 0 }],
  ["Ocean", { accent: "#3ea6ff", background: "#0a0f16", text: "#dfe9f3", saturation: 80 }],
  ["Jade", { accent: "#35c98f", background: "#0b120f", text: "#dce8dd", saturation: 120 }],
  ["Rose", { accent: "#ff5f8f", background: "#120b0e", text: "#f4e4ea", saturation: 70 }],
  ["Gold", { accent: "#f2b632", background: "#12100a", text: "#f1ead7", saturation: 90 }],
  ["Crimson", { accent: "#ff4b3e", background: "#0f0a0a", text: "#f0e2e0", saturation: 40 }],
  ["Mono", { accent: "#d6d6d6", background: "#0b0b0b", text: "#ededed", saturation: 0 }],
];
let saving = 0, unsaved = {};
function restyle(change) {
  Object.assign(unsaved, change);
  state.style = { ...look.style, ...change };
  applyStyle();
  clearTimeout(saving);
  saving = setTimeout(() => { send({ do: "style", set: unsaved }); unsaved = {}; }, 250);
}
function applyStyle() {
  if (state.style && look.set({ ...state.style, ...unsaved })) { paint(holder); changed(); }
}
function drawStyle() {
  const s = look.style, focused = holderRoot.activeElement;
  // Not redrawn while you drag a slider.
  if (!s || (panelText === "style" && panel.contains(focused))) return;
  const key = `style${JSON.stringify(s)}`;
  if (panelText === key) return;
  panelText = key;
  const row = ([k, name, least, most, unit]) => {
    const v = s[k], shown = make("output", { textContent: unit ? `${v}${unit}` : typeof v === "string" ? v : "" });
    const input = typeof v === "boolean" ? make("input", { type: "checkbox", checked: v }) : typeof v === "string" ? make("input", { type: "color", value: v })
      : make("input", { type: "range", min: least, max: most, value: v });
    input.addEventListener("input", (e) => {
      if (!e.isTrusted) return;
      const next = typeof v === "boolean" ? input.checked : typeof v === "string" ? input.value : +input.value;
      shown.textContent = unit ? `${next}${unit}` : typeof next === "string" ? next : "";
      panelText = "style";
      restyle({ [k]: next });
    });
    return make("label", { className: "set" }, make("span", { textContent: name }), input, shown);
  };
  const presets = PRESETS.map(([name, colours]) => {
    const b = button(name, () => { panelText = ""; restyle(colours); drawStyle(); }, "preset");
    b.prepend(...["background", "accent", "text"].map((k) => { const dot = make("i"); dot.style.background = colours[k]; return dot; }));
    b.setAttribute("aria-pressed", String(Object.entries(colours).every(([k, v]) => s[k] === v)));
    return b;
  });
  const reset = button("Reset", () => { unsaved = {}; clearTimeout(saving); panelText = ""; send({ do: "style", reset: true }); });
  panel.replaceChildren(make("h3", { textContent: "Presets" }), make("div", { className: "row presets" }, ...presets), ...STYLE.flatMap(([title, rows]) => [make("h3", { textContent: title }), ...rows.map(row)]), make("div", { className: "row end" }, reset));
}

const css = make("style", { textContent: `${TUI}
  .bar{height:${HEIGHT}px;display:flex;align-items:center;gap:4px;padding:0 10px 0 14px;color:var(--t);font:12.5px/1 var(--mono);user-select:none}
  .panel{position:absolute;top:${HEIGHT + 4}px;right:10px;width:min(400px,calc(100vw - 20px));max-height:calc(100vh - ${HEIGHT + 14}px);overflow:auto;padding:12px 14px;font:12.5px/1.5 var(--mono);overflow-wrap:anywhere;scrollbar-color:var(--line) transparent}
  .card{border-color:var(--a);z-index:1} p{margin:0 0 8px} h3{font-size:12px;margin:14px 0 6px;color:var(--a);font-weight:600;text-transform:lowercase} h3::before{content:"── ";color:var(--line)} h3:first-child{margin-top:0}
  ul{margin:0 0 8px;padding-left:18px} .dim{color:var(--dim)} .row{display:flex;flex-wrap:wrap;gap:6px;margin-bottom:8px} .panel .row button:not(.main){border:1px solid var(--line)} .end{justify-content:flex-end;margin:12px 0 0}
  input[type=text]{width:100%;margin-bottom:10px;padding:6px 8px;font:inherit;color:inherit;background:var(--soft);border:1px solid var(--line);border-radius:6px}
  .set{display:grid;grid-template-columns:140px 1fr 62px;gap:10px;align-items:center;height:26px} .set output{text-align:right;color:var(--dim)} .set input{accent-color:var(--a);width:100%;margin:0}
  .set input[type=checkbox]{width:15px;height:15px} .set input[type=color]{height:18px;width:44px;padding:0;border:1px solid var(--line);border-radius:4px;background:none}
  .presets{display:grid;grid-template-columns:repeat(4,1fr)} .preset{display:flex;align-items:center;padding:5px 7px;font-size:11.5px} .preset i{width:8px;height:12px;flex:none} .preset i:first-child{border-radius:3px 0 0 3px;box-shadow:inset 0 0 0 1px #fff3} .preset i:nth-child(3){border-radius:0 3px 3px 0;margin-right:6px}
  .preset[aria-pressed=true]{border-color:var(--a)!important;background:var(--soft)}
  .yolo{flex:none;background:var(--a);color:var(--b);padding:2px 5px;margin-left:6px;font-size:11px} .yolo[hidden]{display:none}
  .news{color:var(--a)} .news[hidden]{display:none} .bad{color:#ff7a6b} .choice{display:flex;align-items:center;gap:8px} .choice input{accent-color:var(--a);width:15px;height:15px;margin:0} .choice+p{margin:2px 0 10px 23px}
  .detail{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;line-height:1.4;color:var(--dim);padding:0 8px}
  .slot{display:flex;gap:4px} .read{color:var(--dim);white-space:nowrap;padding-right:6px} strong{font-weight:600;text-transform:lowercase} .logo{flex:none;font-weight:700;font-size:14px;color:var(--a);padding-right:8px} .logo b{background:var(--a);color:var(--b);padding:2px 3px;margin-left:1px}
  .switch{flex:none;width:auto;padding:4px 6px;color:var(--dim);font-size:15px;line-height:1} .knob::before{content:"○"} .on .knob::before{content:"●";color:var(--a)}
  @media(max-width:900px){.read{display:none}}` });
const holder = make("div");
holder.style.cssText = `all:initial;position:fixed;top:0;left:0;right:0;height:${HEIGHT}px;z-index:2147483647`;
const holderRoot = holder.attachShadow({ mode: "closed" });
holderRoot.append(css, bar, card, panel);

function mount() {
  if (!document.documentElement) return;
  look.apply();
  if (!holder.isConnected) document.documentElement.append(holder);
}

function ago(ms) {
  const s = Math.max(0, Math.round((Date.now() - ms) / 1000));
  return s < 60 ? `${s} s ago` : s < 3600 ? `${Math.floor(s / 60)} min ago` : `${Math.floor(s / 3600)} h ago`;
}

function draw() {
  const on = state.sharing === true;
  bar.classList.toggle("on", on);
  toggle.setAttribute("aria-checked", String(on));
  label.textContent = state.sharing === null ? "Connecting" : state.busy ? "Agent is editing" : on ? "On" : "Off";
  detail.textContent = scriptFailed && !appShown() ? "Onshape did not finish loading: the network changed. Retrying."
    : on ? state.detail || "" : state.sharing === false ? "Agents cannot see Onshape" : "";
  yolo.hidden = state.rules?.mode !== "yolo";
  const u = state.update || {};
  news.hidden = !u.offer;
  news.textContent = u.step === "installed" ? "Restart to update" : `Update ${u.offer}`;
  drawCard(); drawPanel();
  read.textContent = on ? (state.read_at ? `Agent read ${ago(state.read_at)}` : "Not read by an agent yet") : "";
}

// Where a button is, for the end-to-end tests, which then press it with a real click.
window.__osbFind = (text) => {
  const b = [card, panel, bar].flatMap((x) => [...x.querySelectorAll("button, input")]).find((e) => (e.textContent || e.getAttribute("aria-label") || e.placeholder) === text && e.getClientRects().length);
  const r = b?.getBoundingClientRect();
  return r ? { x: r.x + r.width / 2, y: r.y + r.height / 2 } : null;
};
window.__osbHeader = (next) => { state = next; applyStyle(); draw(); changed(); };

// A network change cancels Onshape's scripts and leaves a white page. Retry, at most 5 times in 2 minutes.
window.addEventListener("error", (e) => {
  if (e.target?.tagName !== "SCRIPT" || scriptFailed) return;
  scriptFailed = true;
  setTimeout(() => {
    draw();
    if (appShown()) return;
    const recent = JSON.parse(sessionStorage.getItem("osbRetries") || "[]").filter((t) => Date.now() - t < 120000);
    if (recent.length >= 5) { detail.textContent = "Onshape did not load. Check the network, then press Reload."; return; }
    sessionStorage.setItem("osbRetries", JSON.stringify([...recent, Date.now()]));
    location.reload();
  }, 2000);
}, true);

mount(); draw();
document.addEventListener("DOMContentLoaded", mount);
setInterval(() => { mount(); draw(); }, 1000);
control("hello");
