// The side copilot: a chat panel on the right, and a small box to ask about the selection in place.
// Runs in the header's isolated world. It only draws: the daemon owns the conversation.
(() => {
  if (window !== window.top || window.__osbCopilot || !window.__osbSlot) return;

  const TOP = 34, WIDTH = "min(340px, 50vw)";
  const ask = (request) => window.__osbControl("copilot " + JSON.stringify(request));
  const make = (tag, props = {}, ...children) => {
    const e = Object.assign(document.createElement(tag), props);
    e.append(...children);
    return e;
  };
  // Only real clicks count. Keeping the focus where it was lets Onshape keep it too.
  const button = (text, title, f, className = "") => {
    const b = make("button", { type: "button", textContent: text, title, className });
    b.addEventListener("mousedown", (e) => e.preventDefault());
    b.addEventListener("click", (e) => { if (e.isTrusted) f(); });
    return b;
  };

  let chat = { open: false, count: 0, turn: 0, harness: null, harnesses: [], running: false, stopping: false };
  let bridge = { sharing: null };
  const items = [];

  // ---- agent text: untrusted, so it only ever becomes text nodes

  function inline(text) {
    return text.split(/(`[^`\n]+`|\*\*[^*\n]+\*\*)/).map((s) =>
      /^`[^`]+`$/.test(s) ? make("code", { textContent: s.slice(1, -1) })
      : /^\*\*[^*]+\*\*$/.test(s) ? make("strong", { textContent: s.slice(2, -2) })
      : document.createTextNode(s));
  }
  function rich(text) {
    return text.split(/^```.*$/m).flatMap((part, i) => {
      if (i % 2) return [make("pre", { textContent: part.replace(/^\n|\n$/g, "") })];
      return part.replace(/^\n+|\n+$/g, "").split("\n").flatMap((line, n) => {
        const heading = line.match(/^#{1,6} (.*)/);
        const body = heading ? [make("strong", { textContent: heading[1] })] : inline(line.replace(/^(\s*)[-*] /, "$1• "));
        return n ? ["\n", ...body] : body;
      });
    });
  }

  function drawItem(item) {
    if (item.kind === "tool") {
      const mark = item.live ? "…" : item.ok ? "✓" : item.ok === false ? "✕" : "–";
      const e = make("div", { className: "tool" }, `${mark} ${item.text}`);
      e.title = item.live ? "Running" : item.ok ? "Done" : "Failed or not finished";
      return e;
    }
    if (item.kind !== "user") return make("div", { className: item.kind }, ...(item.kind === "agent" ? rich(item.text) : [item.text]));
    const about = item.context
      ? make("details", {}, make("summary", {}, item.label || "Onshape context"), make("pre", { textContent: item.context }))
      : make("div", { className: "about" }, "No Onshape context sent");
    return make("div", { className: "user" }, make("div", {}, item.text), about);
  }

  // ---- text fields

  // A page script can type into the focused field with execCommand. Such a change has no
  // "beforeinput" event, so it is undone, and only text you typed can be sent.
  const fields = new Map();
  function field(placeholder, send, escape) {
    const e = make("textarea", { rows: 2, placeholder, maxLength: 3000, spellcheck: true });
    e.setAttribute("aria-label", placeholder);
    fields.set(e, { text: "", typed: false, send, escape });
    return e;
  }
  const textOf = (e) => fields.get(e).text.trim();
  function clear(e) { e.value = fields.get(e).text = ""; grow(e); }
  function grow(e) { e.style.height = "auto"; e.style.height = `${Math.min(e.scrollHeight + 2, 140)}px`; }

  // ---- panel

  const picker = make("select", { title: "Which agent answers" });
  picker.setAttribute("aria-label", "Agent");
  picker.addEventListener("change", (e) => { if (e.isTrusted) ask({ do: "harness", id: picker.value }); });
  const fresh = button("New", "Start a new conversation", () => ask({ do: "new" }));
  const hide = button("✕", "Close the panel", () => ask({ do: "open", value: false }));
  const log = make("div", { className: "log" });
  log.setAttribute("role", "log");
  const empty = make("div", { className: "empty" });
  const look = button("Check again", "Look for installed agents", () => ask({ do: "look" }));
  const chip = make("div", { className: "chip" });
  const input = field("Ask about your model", sendPanel, leave);
  const go = button("Send", "Send (Enter)", sendPanel, "main");
  const stop = button("Stop", "Stop the agent", () => ask({ do: "stop" }), "main");
  const panel = make("div", { className: "copilot" },
    make("div", { className: "top" }, picker, fresh, hide), log,
    make("div", { className: "bottom" }, chip, input, make("div", { className: "row" }, go, stop)));
  panel.setAttribute("role", "complementary");
  panel.setAttribute("aria-label", "Side copilot");

  function sendPanel() {
    if (!textOf(input) || chat.running || !chat.harness) return;
    ask({ do: "send", text: textOf(input) });
    clear(input);
  }

  // ---- inline box

  let frozen = null, asked = 0, waitingFor = 0, boxTurn = 0, boxOpen = false, returnTo = null;
  let hover = null, press = null;
  const about = make("details"), aboutTitle = make("summary"), aboutText = make("pre");
  about.append(aboutTitle, aboutText);
  const reply = make("div", { className: "reply" });
  reply.setAttribute("role", "status");
  const question = field("Ask about this selection", sendBox, closeBox);
  const boxGo = button("Send", "Send (Enter)", sendBox, "main");
  const boxStop = button("Stop", "Stop the agent", () => ask({ do: "stop" }), "main");
  const more = button("Open in panel", "Show the whole conversation", () => { ask({ do: "open", value: true }); closeBox(); });
  const box = make("div", { className: "box", hidden: true },
    make("div", { className: "top" }, about, button("✕", "Close (Escape)", closeBox)),
    reply, question, make("div", { className: "row" }, more, boxGo, boxStop));
  box.setAttribute("role", "dialog");
  box.setAttribute("aria-label", "Ask about the selection");

  function openBox(at) {
    if (!boxOpen) returnTo = document.activeElement === holder ? null : document.activeElement;
    boxOpen = true;
    frozen = null; waitingFor = ++asked; boxTurn = 0;
    clear(question);
    ask({ do: "freeze", ask: waitingFor });
    box.hidden = false;
    drawBox();
    place(at);
    question.focus({ preventScroll: true });
  }
  function closeBox() {
    if (!boxOpen) return;
    boxOpen = false; frozen = null; box.hidden = true;
    leave();
  }
  // Gives the keyboard back to Onshape.
  function leave() {
    root.activeElement?.blur();
    if (returnTo?.isConnected && returnTo !== document.body) returnTo.focus({ preventScroll: true });
    returnTo = null;
  }
  function sendBox() {
    if (!frozen || !textOf(question) || chat.running || !chat.harness) return;
    boxTurn = chat.turn + 1;
    ask({ do: "send", text: textOf(question), frozen: frozen.id });
    clear(question);
    drawBox();
  }
  // Beside the pointer, not on top of what it points at.
  function place(at) {
    const w = box.offsetWidth, h = box.offsetHeight, gap = 28;
    const right = innerWidth - (chat.open ? panel.offsetWidth : 0) - 8;
    const x = at?.x ?? right - w, y = at?.y ?? TOP + 60;
    const left = x + gap + w <= right ? x + gap : x - gap - w;
    box.style.left = `${Math.max(8, Math.min(left, right - w))}px`;
    box.style.top = `${Math.max(TOP + 8, Math.min(y + gap, innerHeight - h - 8))}px`;
  }

  // ---- header buttons

  const agent = button("Agent", "Open or close the side copilot", () => ask({ do: "open", value: !chat.open }));
  const askHere = button("Ask", "Ask about the selection (Ctrl+I)", () => openBox(press));
  window.__osbSlot.append(askHere, agent);

  // ---- drawing

  const current = () => chat.harnesses.find((h) => h.id === chat.harness);
  const problem = () => chat.harness ? "" : chat.harnesses.find((h) => h.blocked)?.blocked
    || "No coding agent was found. Install Claude Code or Codex, sign in to it once in a terminal, then check again.";
  const busyText = () => chat.stopping ? "Stopping…" : `${current()?.name || "The agent"} is working…`;

  function drawBox() {
    if (!boxOpen) return;
    aboutTitle.textContent = frozen ? frozen.label : "Reading the selection…";
    aboutText.textContent = frozen?.context || "No Onshape context will be sent.";
    const mine = boxTurn ? items.filter((i) => i.turn === boxTurn && i.kind !== "user") : [];
    const answers = mine.filter((i) => i.kind !== "tool"), tool = mine.filter((i) => i.live && i.kind === "tool").pop();
    const lines = answers.map(drawItem);
    if (chat.running) lines.push(make("div", { className: "note" }, tool ? `… ${tool.text}` : busyText()));
    if (!chat.harness) lines.push(make("div", { className: "problem" }, problem()));
    reply.replaceChildren(...lines);
    reply.hidden = !lines.length;
    reply.scrollTop = reply.scrollHeight;
    question.placeholder = boxTurn ? "Ask a follow-up" : "Ask about this selection";
    boxGo.hidden = chat.running; boxStop.hidden = !chat.running;
    boxGo.disabled = !frozen || !chat.harness; boxStop.disabled = chat.stopping;
    if (box.offsetTop + box.offsetHeight > innerHeight - 8) box.style.top = `${Math.max(TOP + 8, innerHeight - box.offsetHeight - 8)}px`;
  }

  const layout = make("style");
  function draw() {
    const on = bridge.sharing === true;
    askHere.hidden = !(on && bridge.selected > 0);
    agent.setAttribute("aria-expanded", String(chat.open));
    agent.textContent = chat.running && !chat.open ? "Agent…" : "Agent";
    chip.textContent = on ? `Sends with your message: ${bridge.detail || "no document is open"}` : "Bridge off: no Onshape context is sent";
    chip.title = chip.textContent;
    panel.hidden = !chat.open;
    // Make room for the panel the way the header does: move Onshape's two fixed containers.
    const room = chat.open
      ? `nav.navbar.fixed-top,.os-content-container{right:${WIDTH}!important;max-width:calc(100% - ${WIDTH})!important}` : "";
    if (layout.textContent !== room) { layout.textContent = room; window.dispatchEvent(new Event("resize")); }

    picker.replaceChildren(...chat.harnesses.map((h) => make("option", {
      value: h.id, disabled: !h.installed || !!h.blocked, selected: h.id === chat.harness,
      textContent: h.name + (h.blocked ? " (blocked)" : h.installed ? "" : " (not installed)") })));
    picker.disabled = chat.count > 0 || !chat.harness;
    picker.title = chat.count > 0 ? "Start a new conversation to change the agent" : "Which agent answers";
    fresh.disabled = chat.running || !chat.count;
    go.hidden = chat.running; stop.hidden = !chat.running;
    go.disabled = !chat.harness; stop.disabled = chat.stopping;
    empty.replaceChildren(...(chat.harness ? ["Ask about what is open or selected in Onshape.\nPress Ctrl+I to ask in place."] : [problem(), look]));
    drawBox();
  }

  window.__osbCopilotState = (next) => { bridge = next; draw(); };
  const nodes = [], waiting = make("div", { className: "note" });
  window.__osbCopilot = (next) => {
    if (next.frozen) {
      if (boxOpen && next.frozen.ask === waitingFor) { frozen = next.frozen; drawBox(); }
      return;
    }
    const follow = log.scrollHeight - log.scrollTop - log.clientHeight < 40;
    chat = next;
    while (items.length > chat.count) { items.pop(); nodes.pop().remove(); }
    for (const [i, item] of Object.entries(chat.items)) {
      const node = drawItem(item);
      if (nodes[i]) nodes[i].replaceWith(node);
      items[i] = item; nodes[i] = node;
    }
    waiting.textContent = busyText();
    log.replaceChildren(...(items.length ? nodes : [empty]), ...(chat.running ? [waiting] : []));
    draw();
    if (follow) log.scrollTop = log.scrollHeight;
  };

  // ---- keyboard: nothing typed here may reach Onshape, and nothing in Onshape may type here

  const css = make("style", { textContent: `
    :host{all:initial;color-scheme:dark}
    *{box-sizing:border-box} [hidden]{display:none!important}
    .copilot,.box{pointer-events:auto;position:absolute;display:flex;flex-direction:column;gap:8px;padding:10px;
      background:#16181d;color:#e8eaed;font:13px/1.45 system-ui,sans-serif}
    .copilot{top:${TOP}px;right:0;bottom:0;width:${WIDTH};border-left:1px solid #30343c}
    .box{width:min(340px,calc(100vw - 16px));border:1px solid #3a3f49;border-radius:8px;box-shadow:0 6px 24px #0008}
    .top,.row{display:flex;gap:6px;align-items:flex-start} .row{justify-content:flex-end;margin-top:6px} .box .row{margin:0}
    .bottom{flex:none} select{flex:1;min-width:0} .box details{flex:1;min-width:0}
    .log{flex:1;min-height:0;overflow-y:auto;display:flex;flex-direction:column;gap:8px;user-select:text;cursor:auto}
    .log>*,.reply>*{white-space:pre-wrap;overflow-wrap:anywhere}
    .reply{max-height:40vh;overflow-y:auto;user-select:text}
    .user{align-self:flex-end;max-width:92%;background:#2a3140;border-radius:8px;padding:6px 9px}
    .about,summary,.tool,.note,.chip,.empty{color:#aeb4be;font-size:12px}
    summary{cursor:pointer;overflow-wrap:anywhere;white-space:normal} .chip{overflow:hidden;text-overflow:ellipsis;white-space:nowrap;margin-bottom:6px}
    .problem{color:#ffb4a8} .empty button{display:block;margin-top:8px}
    pre{margin:4px 0;padding:6px;background:#0f1115;border-radius:6px;font:12px/1.4 ui-monospace,monospace;white-space:pre-wrap;overflow-wrap:anywhere;max-height:240px;overflow-y:auto}
    code{font:12px ui-monospace,monospace;background:#0f1115;border-radius:4px;padding:1px 4px}
    textarea{display:block;width:100%;resize:none;font:inherit;color:inherit;background:#0f1115;border:1px solid #3a3f49;border-radius:6px;padding:6px 8px}
    button,select{font:inherit;color:inherit;background:#262a32;border:1px solid #3a3f49;border-radius:6px;padding:4px 9px;cursor:pointer}
    button:hover:enabled{background:#323742} :disabled{opacity:.5;cursor:default} .main{background:#2b5fa8;border-color:#2b5fa8}
    .main:hover:enabled{background:#356fc0} :focus-visible{outline:2px solid #7ab7ff;outline-offset:1px}` });
  const holder = make("div");
  // One below the header, whose approval card must never be covered.
  holder.style.cssText = "all:initial;color-scheme:dark;position:fixed;inset:0;z-index:2147483646;pointer-events:none";
  const root = holder.attachShadow({ mode: "closed" });
  root.append(css, panel, box);

  const isShortcut = (e) => e.ctrlKey && !e.altKey && !e.shiftKey && !e.metaKey && e.key.toLowerCase() === "i";
  function typingInPage() {
    let e = document.activeElement;
    while (e?.shadowRoot?.activeElement) e = e.shadowRoot.activeElement;
    return !!e && (e.isContentEditable || e.tagName === "IFRAME"
      || e.matches("textarea,select,input:not([type=button],[type=checkbox],[type=radio],[type=submit],[type=range],[type=image],[type=reset])"));
  }

  // Keys whose press was taken here; their release is taken too. Others were pressed in Onshape,
  // which must see them released.
  const taken = new Set();
  function onKey(e) {
    const inside = e.target === holder;
    if (e.type === "keyup") {
      if (taken.delete(e.code)) e.stopImmediatePropagation();
      return;
    }
    if (inside) {
      if (e.type === "keydown") taken.add(e.code);
      e.stopImmediatePropagation();
      if (!e.isTrusted || e.type !== "keydown" || e.isComposing) return;
      const active = root.activeElement, f = fields.get(active);
      if (isShortcut(e)) { e.preventDefault(); if (boxOpen) closeBox(); else openBox(hover); return; }
      if (e.key === "Escape") { e.preventDefault(); if (box.contains(active)) closeBox(); else leave(); return; }
      if (f && e.key === "Enter" && !e.shiftKey) { e.preventDefault(); if (!e.repeat) f.send(); }
      return;
    }
    if (e.type === "keydown" && e.isTrusted && !e.repeat && isShortcut(e) && !typingInPage()) {
      taken.add(e.code);
      e.preventDefault();
      e.stopImmediatePropagation();
      openBox(hover);
    }
  }
  function onText(e) {
    if (e.target !== holder) return;
    e.stopImmediatePropagation();
    const active = root.activeElement, f = fields.get(active);
    if (!f) return;
    if (e.type === "beforeinput") f.typed = e.isTrusted;
    if (e.type !== "input") return;
    if (e.isTrusted && f.typed) f.text = active.value; else active.value = f.text;
    f.typed = false;
    grow(active);
  }
  // On the window, before the page's own listeners.
  for (const t of ["keydown", "keypress", "keyup"]) window.addEventListener(t, onKey, true);
  for (const t of ["beforeinput", "input", "compositionstart", "compositionupdate", "compositionend", "copy", "cut", "paste"])
    window.addEventListener(t, onText, true);
  window.addEventListener("blur", (e) => { if (e.target === window) taken.clear(); });
  // Onshape must not treat clicks and scrolling here as its own.
  for (const t of ["pointerdown", "pointerup", "mousedown", "mouseup", "click", "dblclick", "contextmenu", "wheel"])
    holder.addEventListener(t, (e) => e.stopPropagation());
  const overPage = (e) => e.isTrusted && e.target !== holder && e.clientY > TOP;
  window.addEventListener("pointermove", (e) => { hover = overPage(e) ? { x: e.clientX, y: e.clientY } : press; }, { capture: true, passive: true });
  window.addEventListener("pointerdown", (e) => { if (overPage(e)) press = { x: e.clientX, y: e.clientY }; }, true);

  function mount() {
    if (!document.documentElement) return;
    if (!layout.isConnected) document.documentElement.append(layout);
    if (!holder.isConnected) document.documentElement.append(holder);
  }
  mount();
  draw();
  document.addEventListener("DOMContentLoaded", mount);
  setInterval(mount, 1000);
  ask({ do: "hello" });
})();
