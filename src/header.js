// The bar above Onshape. Runs in an isolated world, so page scripts cannot reach it.
(() => {
  if (window !== window.top || window.__osbHeader) return;
  const allowed = __OSB_HOSTS__;
  const host = location.hostname;
  if (!allowed.some((h) => host === h || host.endsWith("." + h))) return;

  const HEIGHT = 34;
  const appShown = () => [...document.querySelectorAll("nav.navbar, form, input")].some((e) => e.getClientRects().length > 0);
  const control = (action) => window.__osbControl(action);
  let state = { sharing: null }, scriptFailed = false;

  const make = (tag, props = {}, ...children) => {
    const e = Object.assign(document.createElement(tag), props);
    e.append(...children);
    return e;
  };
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
  onClick(activity, () => { open = !open; draw(); });
  // copilot.js puts its buttons here and listens for state changes.
  const slot = make("span", { className: "slot" });
  window.__osbSlot = slot;
  const bar = make("div", { className: "bar" }, toggle, label, detail, read, slot, activity, documents, reload);
  const card = make("div", { className: "panel card", hidden: true }), panel = make("div", { className: "panel", hidden: true });
  let open = false, cardId = null, panelText = "";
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
    const rows = (a.changes || []).slice(0, 40).map((c) => make("li", {}, c.what, c.from || c.to ? ": " : "", c.from ? make("s", { textContent: c.from }) : "", c.from && c.to ? " → " : "", make("b", { textContent: c.to || "" })));
    const more = (a.changes || []).length - rows.length;
    const buttons = [button("Allow once", reply("once"), "main")];
    if (!a.always_ask && a.rules.length) buttons.push(button("Allow for this session", reply("session")), button("Always allow", reply("always")));
    buttons.push(button("Deny", reply("deny")));
    card.replaceChildren(make("p", {}, make("b", { textContent: a.client }), " wants to change ", make("b", { textContent: a.place || "this document" })),
      make("ul", {}, ...rows, ...(more > 0 ? [make("li", { textContent: `and ${more} more` })] : [])),
      ...(a.affects?.length ? [make("p", { className: "dim", textContent: `Parts here: ${a.affects.slice(0, 8).join(", ")}` })] : []),
      ...(!a.always_ask && a.rules.length ? [make("p", { className: "dim", textContent: `Rule: ${a.rules.join(", ")}` })] : []), note, make("div", { className: "row" }, ...buttons));
  }

  const MODES = { plan: ["Plan", "Agents can look and suggest, but change nothing"], ask: ["Ask", "Each edit asks you, unless a rule allows it"], "accept-edits": ["Accept edits", "Edits run directly. Deleting and similar still ask"] };
  function drawPanel() {
    panel.hidden = !open;
    const r = state.rules || {}, key = JSON.stringify([open, r, state.log]);
    if (!open || key === panelText) return;
    panelText = key;
    const rule = (x) => make("li", {}, x, " ", button("Remove", () => send({ do: "forget_rule", rule: x })));
    const allowed = [...(r.allow || []), ...(r.session_allow || [])];
    panel.replaceChildren(
      make("h3", { textContent: "How edits run" }),
      make("div", { className: "row" }, ...Object.entries(MODES).map(([k, [name, why]]) => { const b = button(name, () => send({ do: "mode", mode: k }), r.mode === k ? "main" : ""); b.title = why; b.setAttribute("aria-pressed", String(r.mode === k)); return b; })),
      make("p", { className: "dim", textContent: MODES[r.mode]?.[1] || "" }),
      ...(r.unconfirmed ? [make("p", { textContent: "The rules file was changed outside the bridge. Its permissions are off until you confirm them." }), button("Confirm the new rules", () => send({ do: "confirm_rules" }))] : []),
      make("h3", { textContent: "Allowed without asking" }), allowed.length ? make("ul", {}, ...allowed.map(rule)) : make("p", { className: "dim", textContent: "Nothing yet" }),
      ...((r.deny || []).length ? [make("h3", { textContent: "Never allowed" }), make("ul", {}, ...r.deny.map((x) => make("li", { textContent: x })))] : []),
      make("h3", { textContent: "Changes by agents" }),
      (state.log || []).length ? make("ul", {}, ...state.log.map((e) => make("li", { className: e.undone ? "dim" : "" },
        `${new Date(e.at).toLocaleTimeString()} ${e.client}: `, (e.changes || []).slice(0, 4).map((c) => `${c.what}${c.from || c.to ? ` ${c.from || ""} → ${c.to || ""}` : ""}`).join("; "), e.undone ? " (undone)" : ""))) : make("p", { className: "dim", textContent: "None since the bridge started" }));
  }
  const css = make("style", { textContent: `
    .bar{box-sizing:border-box;height:${HEIGHT}px;display:flex;align-items:center;gap:10px;padding:0 12px;
      background:#16181d;color:#e8eaed;border-bottom:1px solid #30343c;font:13px/1 system-ui,sans-serif;user-select:none}
    .panel{position:absolute;top:${HEIGHT + 6}px;right:8px;width:min(380px,calc(100vw - 16px));max-height:calc(100vh - ${HEIGHT + 14}px);overflow:auto;box-sizing:border-box;
      padding:12px 14px;background:#16181d;color:#e8eaed;border:1px solid #3a3f49;border-radius:8px;box-shadow:0 8px 28px #0008;font:13px/1.45 system-ui,sans-serif;overflow-wrap:anywhere}
    .panel[hidden]{display:none} .card{border-color:#7ab7ff;z-index:1} p{margin:0 0 8px} h3{font-size:12px;margin:12px 0 6px;color:#aeb4be} h3:first-child{margin-top:0}
    ul{margin:0 0 8px;padding-left:18px} .dim{color:#aeb4be} .row{display:flex;flex-wrap:wrap;gap:8px;margin-bottom:8px}
    input{box-sizing:border-box;width:100%;margin-bottom:10px;padding:6px 8px;font:inherit;color:inherit;background:#0f1115;border:1px solid #3a3f49;border-radius:6px}
    .main{background:#2f6fde;border-color:#2f6fde} .main:hover{background:#3d7cea}
    .detail{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;line-height:1.4;color:#aeb4be}
    .slot{display:flex;gap:10px} .read{color:#aeb4be;white-space:nowrap}
    button{font:inherit;color:inherit;background:#262a32;border:1px solid #3a3f49;border-radius:6px;padding:5px 10px;cursor:pointer}
    button:hover{background:#323742} button:focus-visible{outline:2px solid #7ab7ff;outline-offset:1px}
    .switch{flex:none;width:38px;height:20px;padding:0;border-radius:10px;position:relative;background:#4a4f5a}
    .switch:hover{background:#5a606c} .knob{position:absolute;top:2px;left:2px;width:14px;height:14px;border-radius:50%;background:#fff}
    .on .switch{background:#2f9e5b;border-color:#2f9e5b} .on .knob{left:20px}` });
  const holder = make("div");
  holder.style.cssText = `all:initial;position:fixed;top:0;left:0;right:0;height:${HEIGHT}px;z-index:2147483647`;
  holder.attachShadow({ mode: "closed" }).append(css, bar, card, panel);
  // Move Onshape's two fixed containers. Moving the body would misplace its menus.
  const push = make("style", { textContent:
    `nav.navbar.fixed-top{top:${HEIGHT}px!important}.os-content-container{top:${HEIGHT + 40}px!important}` });

  function mount() {
    if (!document.documentElement) return;
    if (!push.isConnected) { document.documentElement.append(push); window.dispatchEvent(new Event("resize")); }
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
    label.textContent = state.sharing === null ? "Connecting" : on ? "Bridge on" : "Bridge off";
    detail.textContent = scriptFailed && !appShown() ? "Onshape did not finish loading: the network changed. Retrying."
      : on ? state.detail || "" : state.sharing === false ? "Agents cannot see Onshape" : "";
    drawCard(); drawPanel();
    read.textContent = on ? (state.read_at ? `Agent read ${ago(state.read_at)}` : "Not read by an agent yet") : "";
  }

  // Where a button is, for the end-to-end tests, which then press it with a real click.
  window.__osbFind = (text) => {
    const b = [card, panel, bar].flatMap((x) => [...x.querySelectorAll("button, input")]).find((e) => (e.textContent || e.placeholder) === text && e.getClientRects().length);
    const r = b?.getBoundingClientRect();
    return r ? { x: r.x + r.width / 2, y: r.y + r.height / 2 } : null;
  };
  window.__osbHeader = (next) => { state = next; draw(); window.__osbCopilotState?.(next); };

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
})();
