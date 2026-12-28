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

  // copilot.js puts its buttons here and listens for state changes.
  const slot = make("span", { className: "slot" });
  window.__osbSlot = slot;

  const bar = make("div", { className: "bar" }, toggle, label, detail, read, slot, documents, reload);
  const css = make("style", { textContent: `
    .bar{box-sizing:border-box;height:${HEIGHT}px;display:flex;align-items:center;gap:10px;padding:0 12px;
      background:#16181d;color:#e8eaed;border-bottom:1px solid #30343c;font:13px/1 system-ui,sans-serif;user-select:none}
    .detail{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;line-height:1.4;color:#aeb4be}
    .slot{display:flex;gap:10px} .read{color:#aeb4be;white-space:nowrap}
    button{font:inherit;color:inherit;background:#262a32;border:1px solid #3a3f49;border-radius:6px;padding:5px 10px;cursor:pointer}
    button:hover{background:#323742} button:focus-visible{outline:2px solid #7ab7ff;outline-offset:1px}
    .switch{flex:none;width:38px;height:20px;padding:0;border-radius:10px;position:relative;background:#4a4f5a}
    .switch:hover{background:#5a606c} .knob{position:absolute;top:2px;left:2px;width:14px;height:14px;border-radius:50%;background:#fff}
    .on .switch{background:#2f9e5b;border-color:#2f9e5b} .on .knob{left:20px}` });
  const holder = make("div");
  holder.style.cssText = `all:initial;position:fixed;top:0;left:0;right:0;height:${HEIGHT}px;z-index:2147483647`;
  holder.attachShadow({ mode: "closed" }).append(css, bar);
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
    read.textContent = on ? (state.read_at ? `Agent read ${ago(state.read_at)}` : "Not read by an agent yet") : "";
  }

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
