// The terminal on the glass, and the small box that asks about the selection in place.
// It only shows and types: the daemon owns the program and its pseudo-terminal.
{
  const say = (request) => window.__osbControl("terminal " + JSON.stringify(request));
  // Only real clicks count. Keeping the focus where it was lets Onshape keep it too.
  const press = (text, title, f, className = "") => {
    const b = make("button", { type: "button", textContent: text, title, className });
    b.addEventListener("mousedown", (e) => e.preventDefault());
    b.addEventListener("click", (e) => { if (e.isTrusted) f(); });
    return b;
  };
  let now = { open: false, agents: [], running: null, starting: false };
  const wide = () => look.style?.terminal_width ?? 460;

  // ---- the terminal

  const screen = make("div", { className: "screen" });
  const welcome = make("div", { className: "welcome" });
  const about = make("span", { className: "about" });
  const end = press("End", "End this agent", () => say({ do: "stop" }));
  const hide = press("Hide", "Hide the terminal. The agent keeps running", () => say({ do: "open", value: false }));
  const picker = make("input", { type: "file", accept: "image/*", multiple: true, hidden: true });
  picker.setAttribute("aria-label", "Images for the agent");
  picker.addEventListener("change", (e) => { const files = [...picker.files]; picker.value = ""; if (e.isTrusted) attachImages(files); });
  const image = press("Image", "Give the agent an image. You can also paste one, or drop it here", () => picker.click());
  const notice = make("div", { className: "problem notice", hidden: true });
  const grip = make("div", { className: "grip", title: "Drag to resize" });
  const side = make("div", { className: "side", hidden: true }, grip, make("div", { className: "top" }, about, image, end, hide), notice, picker, screen, welcome);
  side.setAttribute("role", "complementary");
  side.setAttribute("aria-label", "Agent terminal");

  const term = new globalThis.Terminal({ allowTransparency: true, cursorBlink: true, cursorStyle: "bar", scrollback: 5000, macOptionIsMeta: true, rightClickSelectsWord: false, fontSize: 13,
    fontFamily: '"JetBrainsMono Nerd Font","JetBrains Mono",ui-monospace,monospace' });
  const fitter = new globalThis.FitAddon.FitAddon();
  term.loadAddon(fitter);
  term.onData((text) => { if (now.running) say({ do: "input", text }); });
  term.onResize(({ cols, rows }) => say({ do: "size", cols, rows }));
  // Links in agent output are never opened by a click: they are untrusted text.
  term.options.linkHandler = { activate() {} };
  // A program in the terminal may not read or set your clipboard.
  term.parser.registerOscHandler(52, () => true);
  let opened = false;
  function fit() {
    if (side.hidden || !screen.clientWidth) return;
    if (!opened) { opened = true; term.open(screen); }
    fitter.fit();
  }
  function colours() {
    const s = look.style;
    if (!s) return;
    term.options.fontSize = s.font_size;
    term.options.theme = { background: "#00000000", foreground: s.text, cursor: s.accent, cursorAccent: s.background, selectionBackground: s.accent + "66",
      black: "#2a2725", brightBlack: "#8a837b", yellow: "#f0b34a", brightYellow: "#ffcf7a", red: "#ff6b5e", brightRed: "#ff9489", green: "#8fce7d", brightGreen: "#b2e5a3",
      blue: s.accent, brightBlue: s.accent, magenta: "#d99bd0", brightMagenta: "#efbde8", cyan: "#86c7c1", brightCyan: "#aee3de", white: s.text, brightWhite: "#ffffff" };
  }

  // ---- images. The agent runs in a terminal, which takes only text. So vibeCAD saves the image and pastes its path,
  // which Claude Code and Codex turn into an attachment. Nothing is sent until you press Enter.

  const READY = ["image/png", "image/jpeg", "image/gif", "image/webp"], MAX_IMAGE = 10_000_000;
  let noticeEnds = 0;
  function tell(text) {
    notice.textContent = text;
    notice.hidden = !text;
    clearTimeout(noticeEnds);
    if (text) noticeEnds = setTimeout(() => tell(""), 8000);
  }
  const base64 = (blob) => new Promise((done, failed) => {
    const r = new FileReader();
    r.onload = () => done(r.result.slice(r.result.indexOf(",") + 1));
    r.onerror = () => failed(r.error);
    r.readAsDataURL(blob);
  });
  /// Agents read four formats. Whatever else the browser can show becomes a PNG.
  async function readable(file) {
    if (READY.includes(file.type)) return file;
    const picture = await createImageBitmap(file), canvas = new OffscreenCanvas(picture.width, picture.height);
    canvas.getContext("2d").drawImage(picture, 0, 0);
    return canvas.convertToBlob({ type: "image/png" });
  }
  async function attachImages(files) {
    const images = files.filter((f) => f.type.startsWith("image/"));
    if (!images.length) return tell("Only images can be added here.");
    if (!now.running) return tell("Start an agent first, then add the image.");
    if (menuOpen()) return tell("The agent is waiting for an answer in the terminal. Answer it first.");
    tell("");
    for (const f of images) {
      try {
        const blob = await readable(f);
        if (blob.size > MAX_IMAGE) tell(`${f.name || "The image"} is larger than 10 MB.`);
        else say({ do: "image", data: await base64(blob) });
      } catch { tell(`${f.name || "The image"} could not be read.`); }
    }
    term.focus();
  }
  const imagesIn = (data) => [...(data?.files ?? [])].filter((f) => f.type.startsWith("image/"));

  grip.addEventListener("pointerdown", (e) => {
    if (!e.isTrusted) return;
    e.preventDefault();
    grip.setPointerCapture(e.pointerId);
    const move = (m) => restyle({ terminal_width: Math.round(Math.max(280, Math.min(1200, innerWidth * 0.6, innerWidth - m.clientX))) });
    grip.addEventListener("pointermove", move);
    grip.addEventListener("pointerup", () => grip.removeEventListener("pointermove", move), { once: true });
  });

  // ---- the inline box

  let frozen = null, asked = 0, waitingFor = 0, boxOpen = false, returnTo = null, hover = null, pressed = null;
  const title = make("summary"), context = make("pre"), detail = make("details", {}, title, context);
  const question = make("textarea", { rows: 2, placeholder: "Ask about this selection", maxLength: 3000 });
  question.setAttribute("aria-label", "Ask about this selection");
  const problem = make("div", { className: "problem", hidden: true });
  const go = press("Send", "Send to the terminal (Enter)", send, "main");
  const box = make("div", { className: "box pop", hidden: true }, make("div", { className: "top" }, detail, press("Close", "Close (Escape)", closeBox)), question, problem, make("div", { className: "row" }, go));
  box.setAttribute("role", "dialog");
  box.setAttribute("aria-label", "Ask about the selection");
  let typed = "", real = false;

  function openBox(at) {
    if (!boxOpen) returnTo = document.activeElement === shell ? null : document.activeElement;
    boxOpen = true;
    frozen = null; waitingFor = ++asked;
    question.value = typed = "";
    problem.hidden = true;
    say({ do: "freeze", ask: waitingFor });
    box.hidden = false;
    drawBox();
    const w = box.offsetWidth, h = box.offsetHeight, right = innerWidth - look.room - 8;
    const x = at?.x ?? right - w, y = at?.y ?? HEIGHT + 60, left = x + 28 + w <= right ? x + 28 : x - 28 - w;
    box.style.left = `${Math.max(8, Math.min(left, right - w))}px`;
    box.style.top = `${Math.max(HEIGHT + 8, Math.min(y + 28, innerHeight - h - 8))}px`;
    question.focus({ preventScroll: true });
  }
  function closeBox() {
    if (!boxOpen) return;
    boxOpen = false; frozen = null; box.hidden = true;
    leave();
  }
  // Gives the keyboard back to Onshape.
  function leave() {
    kept = null;
    inside.activeElement?.blur();
    if (returnTo?.isConnected && returnTo !== document.body) returnTo.focus({ preventScroll: true });
    returnTo = null;
  }
  // If the agent shows a menu, Enter would choose from it. The user must answer that first.
  function menuOpen() {
    if (!now.running || !opened) return false;
    const b = term.buffer.active, lines = [];
    for (let i = Math.max(0, b.baseY + term.rows - 24); i < b.baseY + term.rows; i++) lines.push(b.getLine(i)?.translateToString(true) ?? "");
    return /^\W*[❯›>]\s*\d+[.)]\s/m.test(lines.join("\n")) || /\b(esc to cancel|y\/n|press enter to (confirm|continue))\b/i.test(lines.join("\n"));
  }
  function send() {
    if (!frozen || !typed.trim()) return;
    if (menuOpen()) { problem.textContent = "The agent is waiting for an answer in the terminal. Answer it first."; problem.hidden = false; return; }
    say({ do: "ask", text: typed.trim(), frozen: frozen.id });
    closeBox();
  }
  function drawBox() {
    title.textContent = frozen ? frozen.label : "Reading the selection…";
    context.textContent = frozen?.context || "No Onshape context will be sent.";
    go.disabled = !frozen || !now.agents.some((a) => a.installed);
  }

  // ---- header buttons

  const agent = press("Agent", "Show or hide the agent terminal", () => { const show = !now.open; say({ do: "open", value: show }); if (show) setTimeout(() => now.running && term.focus(), 200); });
  const askHere = press("Ask", "Ask about the selection (Ctrl+I)", () => openBox(pressed));
  slot.append(askHere, agent);

  // ---- drawing

  function draw() {
    askHere.hidden = !(state.sharing === true && state.selected > 0);
    agent.setAttribute("aria-expanded", String(now.open));
    agent.textContent = now.running && !now.open ? "Agent ●" : "Agent";
    about.textContent = now.running ?? "";
    end.hidden = image.hidden = !now.running;
    side.hidden = !now.open;
    side.style.width = `min(${wide()}px, 60vw)`;
    look.make_room(now.open ? wide() : 0);
    screen.hidden = !now.running && !now.starting;
    welcome.hidden = !screen.hidden;
    if (!welcome.hidden) {
      const usable = now.agents.filter((a) => a.installed);
      welcome.replaceChildren(
        ...(now.note ? [make("p", { className: "problem", textContent: now.note })] : []),
        make("p", { textContent: usable.length ? "Start an agent here. It sees what is open in Onshape and can edit it when you allow it." : "Claude Code and Codex were not found. Install one, then open this panel again." }),
        make("div", { className: "row start" }, ...usable.map((a) => press(a.name, `Start ${a.name}`, () => { say({ do: "start", id: a.id }); setTimeout(() => term.focus(), 200); }, a.id === (now.last ?? usable[0].id) ? "main" : ""))),
        make("p", { className: "dim", textContent: "Ctrl+I asks about your selection in place." }));
    }
    drawBox();
    fit();
  }
  let returned = () => {};
  changed = () => { paint(shell); colours(); draw(); returned(); };
  const bytes = (text) => Uint8Array.from(atob(text), (c) => c.charCodeAt(0));
  window.__osbTerminal = (m) => {
    if (m.reset) term.reset();
    if (m.data) term.write(bytes(m.data));
    if (m.problem) tell(m.problem);
    if (m.frozen && boxOpen && m.frozen.ask === waitingFor) { frozen = m.frozen; drawBox(); }
    if (m.state) { now = m.state; draw(); }
  };
  // For the end-to-end tests: what the terminal shows.
  window.__osbScreen = () => Array.from({ length: term.rows }, (_, i) => term.buffer.active.getLine(term.buffer.active.baseY + i)?.translateToString(true) ?? "").join("\n");

  // ---- keyboard: nothing typed here may reach Onshape, and no page script may type here

  const css = make("style", { textContent: `${TUI} ${__OSB_TERMINAL_CSS__}
    .side,.box{pointer-events:auto;position:absolute;display:flex;flex-direction:column;color:var(--t);font:12.5px/1.5 var(--mono)}
    .side{top:${HEIGHT}px;right:0;bottom:0;padding:0 10px 10px 14px}
    .grip{position:absolute;left:0;top:0;bottom:0;width:10px;cursor:col-resize} .grip:hover::after{content:"";position:absolute;left:4px;top:35%;bottom:35%;width:2px;border-radius:2px;background:var(--a)}
    .side>.top{display:flex;align-items:center;gap:2px;height:28px;flex:none} .about{flex:1;color:var(--a);text-transform:lowercase} .about:not(:empty)::before{content:"▌"}
    .notice{padding:2px 6px 6px} .side.over{outline:2px dashed var(--a);outline-offset:-6px;border-radius:10px}
    .screen{flex:1;min-height:0;overflow:hidden} .xterm{height:100%;padding:0} .xterm .xterm-viewport,.xterm .xterm-scrollable-element{background:transparent!important} .xterm .xterm-viewport{scrollbar-width:none}
    .welcome{margin:auto 0;padding:0 6px} p{margin:0 0 12px} .dim{color:var(--dim)} .problem{color:#ff9489;margin:0}
    .start button{border:1px solid var(--line);padding:6px 14px} .start{margin-bottom:14px}
    .box{width:min(360px,calc(100vw - 16px));gap:8px;padding:10px 12px;border-color:var(--a)} .box .top,.row{display:flex;gap:6px;align-items:flex-start} .box .row{justify-content:flex-end}
    details{flex:1;min-width:0} summary{cursor:pointer;color:var(--a);overflow-wrap:anywhere}
    pre{margin:6px 0 0;max-height:200px;overflow:auto;white-space:pre-wrap;overflow-wrap:anywhere;font:11.5px/1.4 var(--mono);color:var(--dim)}
    .box textarea{display:block;width:100%;resize:none;font:inherit;color:inherit;background:var(--soft);border:1px solid var(--line);border-radius:6px;padding:6px 8px}` });
  const shell = make("div");
  // One below the header, whose approval card must never be covered.
  shell.style.cssText = "all:initial;color-scheme:dark;position:fixed;inset:0;z-index:2147483646;pointer-events:none";
  const inside = shell.attachShadow({ mode: "closed" });
  inside.append(css, side, box);
  new ResizeObserver(() => fit()).observe(side);

  const isShortcut = (e) => e.ctrlKey && !e.altKey && !e.shiftKey && !e.metaKey && e.key.toLowerCase() === "i";
  function typingInPage() {
    let e = document.activeElement;
    while (e?.shadowRoot?.activeElement) e = e.shadowRoot.activeElement;
    return !!e && (e.isContentEditable || e.tagName === "IFRAME"
      || e.matches("textarea,select,input:not([type=button],[type=checkbox],[type=radio],[type=submit],[type=range],[type=image],[type=reset])"));
  }
  // The page sees events before the terminal does. So each one is stopped at the window, and a copy
  // that cannot leave the closed shadow root is given to the terminal.
  function handOver(e) {
    const to = inside.activeElement;
    if (!to) return;
    const init = { bubbles: true, cancelable: e.cancelable, composed: false };
    for (const k of ["key", "code", "keyCode", "charCode", "which", "location", "repeat", "isComposing", "ctrlKey", "altKey", "shiftKey", "metaKey", "data", "inputType", "clipboardData"]) if (k in e) init[k] = e[k];
    if (!to.dispatchEvent(new e.constructor(e.type, init))) e.preventDefault();
  }
  const inTerminal = () => screen.contains(inside.activeElement);

  // Onshape moves the keyboard to its own fields whenever a feature opens, also when an agent opens it. What you type
  // to the agent would land in the feature it is editing. So the keyboard stays here until you click elsewhere.
  // The exception is a tool that really presses keys in Onshape: it gets the keyboard, and gives it back.
  let kept = null, tabbed = false, lent = false, takes = [];
  const here = () => document.activeElement === shell && !!inside.activeElement;
  function retake() {
    if (!kept || state.hands || here() || !document.hasFocus()) return;
    if (tabbed || !kept.isConnected || !kept.getClientRects().length) { kept = null; return; }
    takes = [...takes.filter((t) => Date.now() - t < 1000), Date.now()];
    if (takes.length > 30) { kept = null; return; } // something insists: do not fight over it for ever
    kept.focus({ preventScroll: true });
  }
  inside.addEventListener("focusin", (e) => { kept = e.target.matches("textarea") ? e.target : null; tabbed = false; });
  for (const t of ["focusin", "focusout", "blur"]) window.addEventListener(t, () => queueMicrotask(retake), true);
  window.addEventListener("pointerdown", (e) => { if (e.isTrusted && e.target !== shell && !state.hands) kept = null; }, true);
  returned = () => { if (lent && !state.hands) retake(); lent = !!state.hands; };

  // Keys whose press was taken here; their release is taken too. Others were pressed in Onshape,
  // which must see them released.
  const taken = new Set();
  function onKey(e) {
    if (e.type === "keyup") {
      if (taken.delete(e.code)) { e.stopImmediatePropagation(); if (inTerminal()) handOver(e); }
      return;
    }
    // The keyboard was taken a moment ago and is not back yet.
    const caught = e.type === "keydown" && e.isTrusted && kept && !here();
    if (caught) retake();
    if (e.target === shell || (caught && here())) {
      if (e.type === "keydown") taken.add(e.code);
      if (e.type === "keydown" && e.key === "Tab" && !inTerminal()) tabbed = true;
      e.stopImmediatePropagation();
      if (!e.isTrusted) { e.preventDefault(); return; }
      if (inTerminal()) {
        if (e.type === "keydown" && e.ctrlKey && e.shiftKey && e.code === "KeyC") {
          e.preventDefault();
          if (term.hasSelection()) navigator.clipboard.writeText(term.getSelection()).catch(() => {});
        } else if (!(e.type === "keydown" && e.ctrlKey && !e.altKey && e.code === "KeyV")) handOver(e); // Ctrl+V and Ctrl+Shift+V become a paste event
        return;
      }
      if (e.type !== "keydown" || e.isComposing) return;
      if (e.key === "Escape" || (isShortcut(e) && boxOpen)) { e.preventDefault(); closeBox(); return; }
      if (inside.activeElement === question && e.key === "Enter" && !e.shiftKey) { e.preventDefault(); if (!e.repeat) send(); }
      return;
    }
    if (e.type === "keydown" && e.isTrusted && !e.repeat && isShortcut(e) && !typingInPage()) {
      taken.add(e.code);
      e.preventDefault();
      e.stopImmediatePropagation();
      openBox(hover);
    }
  }
  // A page script can type into the focused field with execCommand. Such a change has no
  // "beforeinput" event of its own, so it is dropped.
  function onText(e) {
    if (e.target !== shell) return;
    e.stopImmediatePropagation();
    if (e.type === "beforeinput") { real = e.isTrusted; return; }
    const allowedText = e.isTrusted && (e.type !== "input" || real);
    if (e.type === "input") real = false;
    if (e.type === "paste" && inTerminal() && e.isTrusted && imagesIn(e.clipboardData).length) { e.preventDefault(); attachImages(imagesIn(e.clipboardData)); return; }
    if (inside.activeElement === question) {
      if (e.type === "input") { if (allowedText) typed = question.value; else question.value = typed; }
    } else if (inTerminal()) {
      if (allowedText) handOver(e); else if (e.type === "input") inside.activeElement.value = "";
    }
  }
  for (const t of ["keydown", "keypress", "keyup"]) window.addEventListener(t, onKey, true);
  for (const t of ["beforeinput", "input", "compositionstart", "compositionupdate", "compositionend", "copy", "cut", "paste"]) window.addEventListener(t, onText, true);
  // A file dropped on the panel is for the agent. Onshape would import it, and the browser would open it.
  for (const t of ["dragenter", "dragover", "dragleave", "drop"]) window.addEventListener(t, (e) => {
    const over = e.target === shell && !side.hidden && e.dataTransfer?.types.includes("Files");
    side.classList.toggle("over", over && t !== "drop" && t !== "dragleave");
    if (!over) return;
    e.preventDefault();
    e.stopImmediatePropagation();
    if (t === "dragover") e.dataTransfer.dropEffect = "copy";
    if (t === "drop" && e.isTrusted) attachImages([...e.dataTransfer.files]);
  }, true);
  window.addEventListener("blur", (e) => { if (e.target === window) taken.clear(); });
  // Onshape must not treat clicks and scrolling here as its own. Releases pass: the terminal follows them on the document.
  for (const t of ["pointerdown", "mousedown", "click", "dblclick", "contextmenu", "wheel"]) shell.addEventListener(t, (e) => e.stopPropagation());
  const overPage = (e) => e.isTrusted && e.target !== shell && e.clientY > HEIGHT;
  window.addEventListener("pointermove", (e) => { hover = overPage(e) ? { x: e.clientX, y: e.clientY } : pressed; }, { capture: true, passive: true });
  window.addEventListener("pointerdown", (e) => { if (overPage(e)) pressed = { x: e.clientX, y: e.clientY }; }, true);

  const attach = () => { if (document.documentElement && !shell.isConnected) document.documentElement.append(shell); };
  attach();
  setInterval(attach, 1000);
  document.fonts?.ready.then(fit);
  say({ do: "hello" });
}
