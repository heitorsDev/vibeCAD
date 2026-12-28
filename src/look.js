// How everything looks: the glass, the place Onshape gets, and Onshape's own colours.
// look.js, header.js and terminal.js run as one script in an isolated world, so page scripts cannot reach them.
const HEIGHT = 34;
const make = (tag, props = {}, ...children) => {
  const e = Object.assign(document.createElement(tag), props);
  e.append(...children);
  return e;
};

const look = (() => {
  let style = null, room = 0, picture = null, windows = [], tokens = null;
  const base = make("style"), theme = make("style"), glassSheet = make("style");
  const root = () => document.documentElement;
  const put = (sheet, text) => { if (sheet.textContent !== text) sheet.textContent = text; };

  // ---- the place Onshape gets: a rounded card, with room for the header and the terminal

  function layout() {
    const s = style, right = room ? `min(${room}px, 60vw)` : `${s.gap}px`;
    const veil = (percent) => `color-mix(in srgb, ${s.background} ${percent}%, transparent)`;
    root().style.setProperty("--osb-accent", s.accent);
    const before = base.textContent;
    // Onshape has two fixed containers. Moving the body instead would misplace its menus.
    put(base, `
      html{background:${s.background}!important}
      body:has(>* .os-content-container),body:has(>.os-content-container){background:transparent!important}
      nav.navbar.fixed-top{top:${HEIGHT}px!important;left:${s.gap}px!important;right:${right}!important;width:auto!important;border-radius:${s.radius}px ${s.radius}px 0 0!important;overflow:visible}
      .os-content-container{top:${HEIGHT + 40}px!important;left:${s.gap}px!important;right:${right}!important;bottom:${s.gap}px!important;width:auto!important;max-width:none!important;height:auto!important;
        border-radius:0 0 ${s.radius}px ${s.radius}px!important;overflow:hidden!important}
      .os-items-footer{left:${s.gap}px!important;right:${right}!important;bottom:${s.gap}px!important;width:auto!important;border-radius:0 0 ${s.radius}px ${s.radius}px;overflow:hidden}
      html:has(nav.navbar.fixed-top)::after{content:"";position:fixed;top:${HEIGHT}px;left:${s.gap}px;right:${right};bottom:${s.gap}px;pointer-events:none;z-index:2147483000;border:1px solid color-mix(in srgb,${s.accent} 30%,transparent);border-radius:${s.radius}px}
      ${s.glass ? `html::before{content:"";position:fixed;inset:0;z-index:-1;pointer-events:none;background:${veil(s.glass_opacity)}}` : ""}
      ${s.onshape_style ? `nav.navbar.fixed-top,.os-content-container{background:${veil(s.glass ? s.onshape_opacity : 100)}!important}` : ""}`);
    if (before !== base.textContent) window.dispatchEvent(new Event("resize"));
  }

  // ---- glass: Chromium windows cannot be see-through, so the wallpaper is drawn behind, in the same place

  async function drawGlass() {
    if (!style?.glass || !picture) return put(glassSheet, "");
    const place = windows.find((w) => w.title === document.title) ?? windows[0] ?? { x: 0, y: 0, w: innerWidth, h: innerHeight };
    const key = `${picture.length}|${place.w}x${place.h}|${style.blur}|${style.saturation}`;
    if (drawGlass.key !== key) {
      const image = new Image();
      image.src = picture;
      try { await image.decode(); } catch { return; }
      // Small, because blurring hides the difference and a large picture would slow the page down.
      const w = style.blur >= 8 ? 640 : Math.min(1920, place.w), h = Math.round((w * place.h) / place.w), blur = (style.blur * w) / place.w;
      const canvas = Object.assign(document.createElement("canvas"), { width: w, height: h }), c = canvas.getContext("2d");
      c.filter = `blur(${blur}px) saturate(${style.saturation}%)`;
      // Like a desktop does: fill the screen, cut what is too much. A bit larger, so blurred edges do not fade.
      const scale = Math.max((w + 4 * blur) / image.width, (h + 4 * blur) / image.height);
      c.drawImage(image, (w - image.width * scale) / 2, (h - image.height * scale) / 2, image.width * scale, image.height * scale);
      drawGlass.key = key;
      drawGlass.url = canvas.toDataURL("image/jpeg", 0.9);
    }
    const veil = `color-mix(in srgb, ${style.background} ${style.glass_opacity}%, transparent)`;
    put(glassSheet, `html::before{background:linear-gradient(${veil},${veil}),url(${drawGlass.url}) ${-place.x}px ${-place.y}px / ${place.w}px ${place.h}px no-repeat!important}`);
  }

  // ---- Onshape's colours. It has a dark theme made of named colours. Each gets the matching colour from
  // your palette: greys follow background and text, blues become the accent, and red, green and
  // yellow keep their meaning. New names in a later Onshape are covered the same way.

  const parse = (c) => {
    const m = /^#([0-9a-f]{3,8})$/i.exec(c.trim());
    if (!m) return null;
    const h = m[1].length < 6 ? [...m[1]].map((x) => x + x).join("") : m[1];
    return [0, 2, 4, 6].map((i) => (h.slice(i, i + 2) ? parseInt(h.slice(i, i + 2), 16) / 255 : 1));
  };
  function readTokens() {
    const palette = {}, dark = {};
    for (const sheet of document.styleSheets) {
      let rules;
      try { rules = sheet.cssRules; } catch { continue; }
      for (const r of rules) {
        const into = r.selectorText === '[data-os-theme="dark"]' ? dark : r.selectorText === ":root, [data-os-theme]" ? palette : null;
        if (into) for (const p of r.style) if (p.startsWith("--os-")) into[p] = r.style.getPropertyValue(p).trim();
      }
    }
    const resolve = (v, depth = 0) => {
      const m = /^var\((--[\w-]+)\)$/.exec(v ?? "");
      return m && depth < 6 ? resolve(palette[m[1]] ?? dark[m[1]], depth + 1) : v;
    };
    const out = Object.entries(dark).map(([k, v]) => [k, parse(resolve(v) ?? "")]).filter(([, c]) => c);
    return out.length > 100 ? out : null;
  }
  // These colour the drawing itself, where Onshape's colours carry meaning.
  const DRAWING = /constraint|dimension|manipulator|construction|sketch|legend|view-cube|plane/;
  function recolour(name, [r, g, b, a]) {
    const s = style, max = Math.max(r, g, b), min = Math.min(r, g, b), l = (max + min) / 2, d = max - min;
    const sat = d ? d / (1 - Math.abs(2 * l - 1)) : 0;
    const hue = !d ? 0 : max === r ? (((g - b) / d) % 6) * 60 : max === g ? ((b - r) / d + 2) * 60 : ((r - g) / d + 4) * 60;
    // Plain values, because Onshape's 3D code reads some of these and does not know color-mix().
    const mix = (x, y, percent) => parse(x).slice(0, 3).map((v, i) => (v * percent + parse(y)[i] * (100 - percent)) / 100);
    let c;
    if (sat < 0.14 || (hue > 195 && hue < 250 && l < 0.2)) c = mix(s.text, s.background, Math.max(0, Math.min(1, (l - 0.17) / 0.8)) * 100 + (l > 0.13 && l < 0.4 ? 5 : 0));
    else if (hue > 180 && hue < 255) {
      const filled = /fill|background|hover|active|selected/.test(name);
      c = l > 0.72 ? mix(s.accent, s.text, 45) : l < 0.32 ? mix(s.accent, s.background, 34) : mix(s.accent, "#000", filled ? 62 : 100);
    } else return null;
    return `#${[...c, ...(a < 1 ? [a] : [])].map((v) => Math.round(Math.max(0, Math.min(1, v)) * 255).toString(16).padStart(2, "0")).join("")}`;
  }
  // The theme Onshape itself chose, which can change after loading. It comes back when matching is turned off.
  let theirs = null, watching = null, watcher = null;
  function setTheme(body, name) {
    if (!name || body.dataset.osTheme === name) return;
    body.dataset.osTheme = name;
    watcher.takeRecords(); // our own change is not theirs
  }
  function follow(body) {
    if (watching === body) return;
    watching = body;
    theirs = body.dataset.osTheme ?? null;
    watcher?.disconnect();
    watcher = new MutationObserver(() => { theirs = body.dataset.osTheme ?? null; onshape(); });
    watcher.observe(body, { attributes: true, attributeFilter: ["data-os-theme"] });
  }
  function onshape() {
    const body = document.body;
    if (!body) return;
    follow(body);
    if (!style.onshape_style) {
      put(theme, "");
      setTheme(body, theirs);
      return;
    }
    if (theirs) setTheme(body, "dark");
    tokens ??= readTokens();
    if (!tokens) return;
    const s = style, soft = (n) => `color-mix(in srgb, ${s.accent} ${n}%, transparent)`;
    const names = tokens.filter(([k]) => !DRAWING.test(k)).map(([k, c]) => [k, recolour(k, c)]).filter(([, c]) => c).map(([k, c]) => `${k}:${c}!important`);
    const font = s.onshape_font ? `body,body :is(button,input,select,textarea,div,span,a,li,label,h1,h2,h3,h4,p,td,th):not([class*=icon],.ace_editor *){font-family:var(--osb-font)!important;letter-spacing:-.045em}` : "";
    put(theme, `
      html{--osb-font:"JetBrainsMono Nerd Font","JetBrains Mono",ui-monospace,monospace}
      body[data-os-theme="dark"],body[data-os-theme="dark"] [data-os-theme]{${names.join(";")}}
      .os-panel-select-bar,.custom-toolbar,.content-pane-folder,.content-pane-folder .panel-content-pane,#canvas,.os-tab-bar-content,.os-tab-bar,.element-tab-bar{background:transparent!important}
      .content-pane-folder :is(.os-search-box-container,.os-search-box-input),.command-search-trigger{background:${soft(7)}!important;border-radius:6px!important}
      .os-tab-bar-tab{background:transparent!important}
      .os-tab-bar-tab.active{background:${soft(16)}!important;border-color:${s.accent}!important;box-shadow:inset 0 -2px ${s.accent}!important}
      .context-menu-item,.context-menu *,.dropdown-divider{border-color:${soft(22)}!important}
      .ace_editor,.ace_gutter,.ace_scroller{background:transparent!important} .ace_editor .ace_gutter-active-line,.ace_editor .ace_active-line{background:${soft(9)}!important}
      ::selection{background:${soft(45)}} *{scrollbar-color:${soft(45)} transparent}
      :is(.dropdown-menu,.context-menu,.ns-dialog,.modal-content,.popover){border-radius:${Math.min(10, s.radius)}px!important;border-color:${soft(35)}!important}
      ${font}`);
  }

  function apply() {
    if (!root()) return;
    for (const sheet of [base, theme, glassSheet]) if (!sheet.isConnected) root().append(sheet);
    if (!style) return;
    layout(); onshape(); drawGlass();
  }
  window.__osbLook = { glass: (m) => { if (m.image !== undefined) { picture = m.image; drawGlass.key = null; } windows = m.windows; drawGlass(); } };
  return {
    get style() { return style; },
    get room() { return room; },
    set(next) { if (JSON.stringify(next) === JSON.stringify(style)) return false; style = next; apply(); return true; },
    make_room(px) { if (px !== room) { room = px; apply(); } },
    apply,
  };
})();

// Shared by the header and the terminal, inside their closed shadow roots.
const TUI = `
  :host{--mono:"JetBrainsMono Nerd Font","JetBrains Mono",ui-monospace,monospace;--a:var(--osb-a);--b:var(--osb-b);--t:var(--osb-t);
    --dim:color-mix(in srgb,var(--t) 62%,transparent);--line:color-mix(in srgb,var(--a) 34%,transparent);--soft:color-mix(in srgb,var(--a) 15%,transparent)}
  *{box-sizing:border-box} [hidden]{display:none!important}
  button{font:inherit;color:var(--dim);background:none;border:0;border-radius:5px;padding:4px 8px;cursor:pointer;text-transform:lowercase;white-space:nowrap}
  button:hover:enabled{color:var(--a);background:var(--soft)} button[aria-expanded=true],button[aria-pressed=true]{color:var(--a)}
  button:focus-visible,input:focus-visible,textarea:focus-visible{outline:1px solid var(--a);outline-offset:1px} :disabled{opacity:.45;cursor:default}
  .main{color:var(--b)!important;background:var(--a)!important;font-weight:600} .main:hover:enabled{background:color-mix(in srgb,var(--a) 82%,var(--t))!important}
  .pop{background:color-mix(in srgb,var(--b) 88%,transparent);backdrop-filter:blur(22px);color:var(--t);border:1px solid var(--line);border-radius:10px;box-shadow:0 12px 40px #000a}`;
const paint = (holder) => {
  const s = look.style;
  if (s) for (const [k, v] of [["a", s.accent], ["b", s.background], ["t", s.text]]) holder.style.setProperty(`--osb-${k}`, v);
};
