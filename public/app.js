// @ts-check
/**
 * Panel de agentes: cliente. Recibe el estado por SSE (/api/events) y pinta el kanban,
 * los conectores padre-hijo, la vista de árbol y el detalle lateral. Solo lectura.
 *
 * @typedef {import("../src/data/types.ts").Agent} Agent
 * @typedef {import("../src/data/types.ts").Snapshot} Snapshot
 * @typedef {import("../src/data/types.ts").SourceState} SourceState
 * @typedef {import("../src/data/types.ts").TimelineItem} TimelineItem
 * @typedef {import("../src/data/types.ts").Column} Column
 */

// ---------- constantes ----------

/** @type {{ id: Column, title: string, hint: string }[]} */
const COLUMNS = [
  { id: "cola", title: "En cola / arrancando", hint: "Preparándose para empezar" },
  { id: "trabajando", title: "Trabajando", hint: "En marcha o esperando a sus hijos" },
  { id: "esperandote", title: "Esperándote", hint: "Preguntas o aprobaciones para ti" },
  { id: "pausa", title: "En pausa / idle", hint: "Sin trabajo en curso" },
  { id: "hecho", title: "Hecho", hint: "Último turno completado" },
  { id: "error", title: "Error / cancelado", hint: "Fallaron o se cancelaron" },
];

/** @type {Record<string, string>} */
const COLUMN_COLOR = {
  cola: "var(--c-cola)",
  trabajando: "var(--c-trabajando)",
  esperandote: "var(--c-esperandote)",
  pausa: "var(--c-pausa)",
  hecho: "var(--c-hecho)",
  error: "var(--c-error)",
};

/** @type {Record<string, string>} */
const STATUS_LABEL = {
  idle: "Inactivo",
  preparing: "Preparando",
  queued: "En cola",
  starting: "Arrancando",
  running: "Trabajando",
  waiting: "Esperando a hijos",
  completed: "Hecho",
  interrupted: "Interrumpido",
  failed: "Error",
  cancelled: "Cancelado",
  rolled_back: "Revertido",
};

/** @type {Record<string, string>} */
const KIND_LABEL = { orquestador: "Orquestador", principal: "Thread", hijo: "Hijo", subagente: "Subagente" };

/** @type {Record<string, { label: string, color: string }>} */
const PROVIDERS = {
  claudeAgent: { label: "Claude", color: "#D97757" },
  codex: { label: "Codex", color: "#10A37F" },
  cursor: { label: "Cursor", color: "#3B82F6" },
  grok: { label: "Grok", color: "#A855F7" },
  opencode: { label: "OpenCode", color: "#CA8A04" },
};
const EXTRA_COLORS = ["#14B8A6", "#EC4899", "#84CC16", "#F97316", "#06B6D4", "#E11D48"];

const LIVE = new Set(["queued", "preparing", "starting", "running", "waiting"]);
const TIMELINE_PAGE = 40;

/** @param {string} id */
function providerInfo(id) {
  const known = PROVIDERS[id];
  if (known) return known;
  let hash = 0;
  for (const ch of id) hash = (hash * 31 + ch.charCodeAt(0)) >>> 0;
  return { label: id, color: EXTRA_COLORS[hash % EXTRA_COLORS.length] };
}

// ---------- estado ----------

const store = {
  /** @type {Map<string, Agent>} */
  agents: new Map(),
  /** @type {SourceState | null} */
  source: null,
  generatedAt: "",
  lastChangeAt: 0,
  lastCheckAt: 0,
  /** @type {"connecting" | "live" | "reconnecting" | "down"} */
  conn: "connecting",
  /** @type {string | null} */
  selected: null,
  /** @type {string | null} */
  hover: null,
  view: "kanban",
};

const prefs = loadPrefs();

function loadPrefs() {
  const defaults = {
    text: "",
    project: "",
    provider: "",
    kind: "",
    active: false,
    archived: false,
    compact: false,
    links: "all",
    theme: "auto",
    scale: 1,
    view: "kanban",
  };
  try {
    const saved = JSON.parse(localStorage.getItem("panel-agentes") ?? "{}");
    return { ...defaults, ...saved, text: "" };
  } catch {
    return defaults;
  }
}

function savePrefs() {
  try {
    const { text: _text, ...rest } = prefs;
    localStorage.setItem("panel-agentes", JSON.stringify(rest));
  } catch {
    // sin almacenamiento: no pasa nada
  }
}

// ---------- utilidades DOM ----------

/**
 * @param {string} sel
 * @returns {HTMLElement}
 */
function $(sel) {
  const el = document.querySelector(sel);
  if (!(el instanceof HTMLElement) && !(el instanceof SVGElement)) throw new Error(`Falta ${sel}`);
  return /** @type {HTMLElement} */ (el);
}

/**
 * Crea un elemento. Todo el texto va por textContent: nada de HTML del servidor.
 * @param {string} tag
 * @param {Record<string, any>} [attrs]
 * @param {(Node | string | null | undefined | false)[]} [children]
 * @returns {HTMLElement}
 */
function h(tag, attrs = {}, children = []) {
  const el = document.createElement(tag);
  for (const [key, value] of Object.entries(attrs)) {
    if (value === undefined || value === null || value === false) continue;
    if (key === "class") el.className = value;
    else if (key === "text") el.textContent = value;
    else if (key === "style") for (const [p, v] of Object.entries(value)) el.style.setProperty(p, String(v));
    else if (key.startsWith("on")) el.addEventListener(key.slice(2), value);
    else el.setAttribute(key, value === true ? "" : String(value));
  }
  for (const child of children) {
    if (child === null || child === undefined || child === false) continue;
    el.append(child);
  }
  return el;
}

const SVG_NS = "http://www.w3.org/2000/svg";

/** @param {string} name @param {string} [cls] */
function icon(name, cls = "ico") {
  const svg = document.createElementNS(SVG_NS, "svg");
  svg.setAttribute("class", cls);
  svg.setAttribute("aria-hidden", "true");
  const use = document.createElementNS(SVG_NS, "use");
  use.setAttribute("href", `#i-${name}`);
  svg.append(use);
  return svg;
}

/**
 * Quita los huecos (null, false…) de una lista de hijos.
 * @param {(Node | string | null | undefined | false)[]} list
 * @returns {(Node | string)[]}
 */
function present(list) {
  return /** @type {(Node | string)[]} */ (list.filter((x) => x !== null && x !== undefined && x !== false));
}

// ---------- tiempo ----------

/** @param {number} ms */
function duration(ms) {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return `${s} s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m} min`;
  const hrs = Math.floor(m / 60);
  if (hrs < 24) return m % 60 ? `${hrs} h ${m % 60} min` : `${hrs} h`;
  const d = Math.floor(hrs / 24);
  return hrs % 24 ? `${d} d ${hrs % 24} h` : `${d} d`;
}

/** @param {string | number | null | undefined} iso */
function ago(iso) {
  if (!iso) return "—";
  const t = typeof iso === "number" ? iso : Date.parse(iso);
  if (!Number.isFinite(t)) return "—";
  const diff = Date.now() - t;
  if (diff < 3000) return "ahora";
  return `hace ${duration(diff)}`;
}

/** @param {string | null | undefined} iso */
function since(iso) {
  if (!iso) return "—";
  const t = Date.parse(iso);
  return Number.isFinite(t) ? duration(Date.now() - t) : "—";
}

/** @param {string | null | undefined} iso */
function clock(iso) {
  if (!iso) return "—";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "—";
  const sameDay = d.toDateString() === new Date().toDateString();
  const time = d.toLocaleTimeString("es-ES", { hour: "2-digit", minute: "2-digit", second: "2-digit" });
  return sameDay ? time : `${d.toLocaleDateString("es-ES", { day: "2-digit", month: "2-digit" })} ${time}`;
}

/** @param {string | null | undefined} iso */
function fullDate(iso) {
  if (!iso) return "—";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "—";
  return `${d.toLocaleString("es-ES")} (${ago(iso)})`;
}

// ---------- filtros y orden ----------

/** @param {Agent} a */
function isActive(a) {
  return LIVE.has(a.status) || a.waitingOnUser !== null;
}

/** @param {Agent} a */
function matches(a) {
  if (!prefs.archived && a.archived) return false;
  if (prefs.project && a.projectId !== prefs.project) return false;
  if (prefs.provider && a.provider !== prefs.provider) return false;
  if (prefs.kind && a.kind !== prefs.kind) return false;
  if (prefs.active && !isActive(a)) return false;
  if (prefs.text) {
    const hay = [a.title, a.projectTitle, a.model, providerInfo(a.provider).label, a.id, a.now?.text, KIND_LABEL[a.kind], STATUS_LABEL[a.status]]
      .join(" \n ")
      .toLowerCase();
    for (const word of prefs.text.toLowerCase().split(/\s+/).filter(Boolean)) if (!hay.includes(word)) return false;
  }
  return true;
}

/** @param {Agent} a */
function rootOf(a) {
  /** @type {Agent} */
  let cur = a;
  const seen = new Set();
  while (cur.parentId && !seen.has(cur.id)) {
    seen.add(cur.id);
    const parent = store.agents.get(cur.parentId);
    if (!parent) break;
    cur = parent;
  }
  return cur;
}

/** @param {Agent} a */
function depthOf(a) {
  let depth = 0;
  let cur = a;
  while (cur.parentId && depth < 20) {
    const parent = store.agents.get(cur.parentId);
    if (!parent) break;
    cur = parent;
    depth += 1;
  }
  return depth;
}

/**
 * Orden estable dentro de cada columna: lo que te espera arriba; luego las familias juntas
 * (la más reciente primero) y, dentro de la familia, por profundidad y antigüedad.
 * @param {Agent} a @param {Agent} b
 */
function compareCards(a, b) {
  const wa = a.waitingOnUser ? 0 : 1;
  const wb = b.waitingOnUser ? 0 : 1;
  if (wa !== wb) return wa - wb;
  const ra = rootOf(a);
  const rb = rootOf(b);
  if (ra.id !== rb.id) {
    const pa = ra.pinned ? 0 : 1;
    const pb = rb.pinned ? 0 : 1;
    if (pa !== pb) return pa - pb;
    return rb.createdAt.localeCompare(ra.createdAt) || ra.id.localeCompare(rb.id);
  }
  const da = depthOf(a);
  const db = depthOf(b);
  if (da !== db) return da - db;
  return a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id);
}

/** Familia (ancestros + descendientes) de un id. @param {string} id */
function family(id) {
  const out = new Set();
  let cur = store.agents.get(id);
  const guard = new Set();
  while (cur && !guard.has(cur.id)) {
    guard.add(cur.id);
    out.add(cur.id);
    cur = cur.parentId ? store.agents.get(cur.parentId) : undefined;
  }
  const stack = [id];
  while (stack.length) {
    const node = store.agents.get(/** @type {string} */ (stack.pop()));
    if (!node) continue;
    out.add(node.id);
    for (const child of node.childIds) if (!out.has(child)) stack.push(child);
  }
  return out;
}

// ---------- piezas comunes ----------

/** @param {Agent} a */
function kindBadge(a) {
  return h("span", { class: `kind kind-${a.kind}`, title: KIND_LABEL[a.kind] }, [icon(a.kind), KIND_LABEL[a.kind]]);
}

/** @param {Agent} a */
function statusPill(a) {
  const label = a.waitingOnUser ? "Te espera" : STATUS_LABEL[a.status] ?? a.status;
  const color = COLUMN_COLOR[a.column];
  return h("span", { class: "status-pill", style: { "--st-color": color } }, [label]);
}

/** @param {Agent} a */
function providerChip(a) {
  const info = providerInfo(a.provider);
  const label = a.model ? `${info.label} · ${a.model}` : info.label;
  return h("span", { class: "chip provider", title: `Proveedor: ${a.providerInstanceId}`, style: { "--prov": info.color } }, [label]);
}

/** @param {Agent} a */
function prChips(a) {
  return a.pullRequests.map((pr) =>
    h("a", { class: "chip pr", href: pr.url, target: "_blank", rel: "noopener noreferrer", title: `${pr.repository}#${pr.number}${pr.state ? ` (${pr.state})` : ""}`, onclick: (/** @type {Event} */ e) => e.stopPropagation() }, [
      icon("pr"),
      `#${pr.number}`,
    ]),
  );
}

/** @param {string} kind */
function waitText(kind) {
  return `Te espera: ${kind}`;
}

// ---------- tarjetas ----------

/** @type {Map<string, HTMLElement>} */
const cardEls = new Map();
/** @type {Map<string, string>} */
const cardKeys = new Map();

/** @param {Agent} a */
function cardKey(a) {
  return JSON.stringify(a);
}

/** @param {HTMLElement} el @param {Agent} a */
function fillCard(el, a) {
  const info = providerInfo(a.provider);
  el.style.setProperty("--prov", info.color);
  el.className = [
    "card",
    `st-${a.status}`,
    a.waitingOnUser ? "waits-user" : "",
    store.selected === a.id ? "selected" : "",
    el.classList.contains("enter") ? "enter" : "",
  ]
    .filter(Boolean)
    .join(" ");
  const live = LIVE.has(a.status);
  const foot = [
    h("span", { title: `Desde ${fullDate(a.statusSince)}` }, ["En estado ", h("b", { "data-since": a.statusSince }, [since(a.statusSince)])]),
    h("span", { title: `Última actividad ${fullDate(a.lastActivityAt)}` }, ["Actividad ", h("b", { "data-ago": a.lastActivityAt }, [ago(a.lastActivityAt)])]),
  ];
  if (a.childIds.length) {
    foot.push(
      h("span", { class: a.activeChildren ? "kids" : "", title: `${a.childIds.length} hijos en total` }, [
        a.activeChildren ? `${a.activeChildren} hijo${a.activeChildren === 1 ? "" : "s"} activo${a.activeChildren === 1 ? "" : "s"}` : `${a.childIds.length} hijo${a.childIds.length === 1 ? "" : "s"}`,
      ]),
    );
  }
  el.replaceChildren(...present([
    h("div", { class: "card-top" }, [kindBadge(a), a.pinned ? h("span", { class: "pin", title: "Fijado" }, [icon("pin")]) : null, statusPill(a)]),
    h("h3", { class: "card-title", title: a.title }, [a.title]),
    a.waitingOnUser ? h("div", { class: "wait-alert" }, [icon("question"), waitText(a.waitingOnUser.kind)]) : null,
    h("div", { class: "chips" }, [providerChip(a), h("span", { class: "chip", title: a.workspaceRoot ?? a.projectId }, [a.projectTitle]), ...prChips(a), a.archived ? h("span", { class: "chip" }, ["Archivado"]) : null]),
    h("div", { class: `now${live ? " live" : ""}`, title: a.now?.text ?? "" }, [
      icon(a.now?.icon ?? "dot"),
      h("span", { class: "now-text" }, [a.status === "waiting" && a.pendingChildren ? `Esperando a ${a.pendingChildren} hijo${a.pendingChildren === 1 ? "" : "s"} · ${a.now?.text ?? ""}` : a.now?.text ?? "Sin actividad"]),
    ]),
    h("div", { class: "foot" }, foot),
  ]));
}

/** @param {Agent} a */
function createCard(a) {
  const el = h("article", { tabindex: "0", "data-id": a.id, role: "button", "aria-label": a.title });
  el.addEventListener("mouseenter", () => setHover(a.id));
  el.addEventListener("mouseleave", () => setHover(null));
  el.addEventListener("focus", () => setHover(a.id));
  el.addEventListener("blur", () => setHover(null));
  el.addEventListener("click", () => select(el.dataset.id ?? null));
  el.addEventListener("keydown", (e) => {
    if (e.key === "Enter" || e.key === " ") {
      e.preventDefault();
      select(el.dataset.id ?? null);
    }
  });
  return el;
}

// ---------- kanban ----------

const board = $("#board");
const linksSvg = /** @type {SVGSVGElement} */ (/** @type {unknown} */ ($("#links")));
/** @type {Map<string, { col: HTMLElement, list: HTMLElement, count: HTMLElement, empty: HTMLElement }>} */
const columnEls = new Map();

function buildColumns() {
  for (const col of COLUMNS) {
    const count = h("span", { class: "count" }, ["0"]);
    const list = h("div", { class: "cards" });
    const empty = h("div", { class: "empty" }, ["Nada por aquí"]);
    const el = h("section", { class: "column", "data-col": col.id, "aria-label": col.title }, [
      h("header", { class: "col-head" }, [h("h2", {}, [col.title]), count]),
      h("p", { class: "col-hint" }, [col.hint]),
      list,
      empty,
    ]);
    board.append(el);
    columnEls.set(col.id, { col: el, list, count, empty });
  }
}

function renderKanban() {
  board.classList.toggle("compact", prefs.compact);
  const visible = [...store.agents.values()].filter(matches);
  /** @type {Map<string, Agent[]>} */
  const byCol = new Map(COLUMNS.map((c) => [c.id, []]));
  for (const a of visible) byCol.get(a.column)?.push(a);

  // FLIP: posiciones antes del cambio.
  /** @type {Map<string, DOMRect>} */
  const before = new Map();
  for (const [id, el] of cardEls) if (el.isConnected) before.set(id, el.getBoundingClientRect());

  const keep = new Set(visible.map((a) => a.id));
  for (const [id, el] of cardEls) {
    if (!keep.has(id)) {
      el.remove();
      cardEls.delete(id);
      cardKeys.delete(id);
    }
  }

  /** @type {HTMLElement[]} */
  const changed = [];
  for (const col of COLUMNS) {
    const items = /** @type {Agent[]} */ (byCol.get(col.id)).sort(compareCards);
    const parts = /** @type {NonNullable<ReturnType<typeof columnEls.get>>} */ (columnEls.get(col.id));
    parts.count.textContent = String(items.length);
    parts.empty.hidden = items.length > 0;
    parts.col.classList.toggle("has-items", items.length > 0);
    let prev = /** @type {Element | null} */ (null);
    for (const a of items) {
      let el = cardEls.get(a.id);
      const key = cardKey(a);
      if (!el) {
        el = createCard(a);
        el.classList.add("enter");
        setTimeout(() => el?.classList.remove("enter"), 500);
        cardEls.set(a.id, el);
      }
      if (cardKeys.get(a.id) !== key) {
        const hadKey = cardKeys.has(a.id);
        fillCard(el, a);
        cardKeys.set(a.id, key);
        if (hadKey) changed.push(el);
      }
      const expected = prev ? prev.nextElementSibling : parts.list.firstElementChild;
      if (expected !== el) {
        if (prev) prev.after(el);
        else parts.list.prepend(el);
      }
      prev = el;
    }
  }

  // FLIP: anima lo que se movió.
  let moved = false;
  for (const [id, el] of cardEls) {
    const old = before.get(id);
    if (!old) continue;
    const now = el.getBoundingClientRect();
    const dx = old.left - now.left;
    const dy = old.top - now.top;
    if (Math.abs(dx) > 1 || Math.abs(dy) > 1) {
      moved = true;
      el.animate([{ transform: `translate(${dx}px, ${dy}px)` }, { transform: "none" }], {
        duration: Math.abs(dx) > 1 ? 650 : 380,
        easing: "cubic-bezier(0.2, 0.8, 0.2, 1)",
      });
    }
  }
  for (const el of changed) {
    if (el.matches(".st-running, .st-waiting")) continue;
    el.classList.remove("flash");
    void el.offsetWidth;
    el.classList.add("flash");
  }
  applyFocus();
  if (moved) animateLinks(700);
  else drawLinks();
}

// ---------- conectores ----------

let linksAnim = 0;

/** @param {number} ms */
function animateLinks(ms) {
  const end = performance.now() + ms;
  cancelAnimationFrame(linksAnim);
  const step = () => {
    drawLinks();
    if (performance.now() < end && !document.hidden) linksAnim = requestAnimationFrame(step);
  };
  if (document.hidden) drawLinks();
  else linksAnim = requestAnimationFrame(step);
}

function drawLinks() {
  const mode = prefs.links;
  const focusId = store.hover ?? store.selected;
  const fam = focusId ? family(focusId) : null;
  const w = board.scrollWidth;
  const hgt = board.scrollHeight;
  linksSvg.setAttribute("width", String(w));
  linksSvg.setAttribute("height", String(hgt));
  linksSvg.setAttribute("viewBox", `0 0 ${w} ${hgt}`);
  const frag = document.createDocumentFragment();
  if (mode !== "none" && store.view === "kanban") {
    const base = board.getBoundingClientRect();
    for (const [id, el] of cardEls) {
      const a = store.agents.get(id);
      if (!a?.parentId) continue;
      const parentEl = cardEls.get(a.parentId);
      if (!parentEl) continue;
      const inFam = fam ? fam.has(id) && fam.has(a.parentId) : false;
      if (mode === "focus" && !inFam) continue;
      const p = parentEl.getBoundingClientRect();
      const c = el.getBoundingClientRect();
      const px = { l: p.left - base.left, r: p.right - base.left, y: p.top - base.top + Math.min(34, p.height / 2) };
      const cx = { l: c.left - base.left, r: c.right - base.left, y: c.top - base.top + Math.min(34, c.height / 2) };
      let d;
      let ex;
      if (cx.l > px.r + 4) {
        const k = Math.max(40, (cx.l - px.r) / 2);
        d = `M${px.r} ${px.y} C${px.r + k} ${px.y} ${cx.l - k} ${cx.y} ${cx.l} ${cx.y}`;
        ex = cx.l;
      } else if (cx.r < px.l - 4) {
        const k = Math.max(40, (px.l - cx.r) / 2);
        d = `M${px.l} ${px.y} C${px.l - k} ${px.y} ${cx.r + k} ${cx.y} ${cx.r} ${cx.y}`;
        ex = cx.r;
      } else {
        const k = 22 + Math.min(40, Math.abs(cx.y - px.y) / 8);
        d = `M${px.l} ${px.y} C${px.l - k} ${px.y} ${cx.l - k} ${cx.y} ${cx.l} ${cx.y}`;
        ex = cx.l;
      }
      const live = LIVE.has(a.status);
      const cls = [live ? "live" : "", inFam ? "hl" : fam ? "dim" : ""].filter(Boolean).join(" ");
      const path = document.createElementNS(SVG_NS, "path");
      path.setAttribute("d", d);
      path.setAttribute("class", `link-path ${cls}`);
      const dot = document.createElementNS(SVG_NS, "circle");
      dot.setAttribute("cx", String(ex));
      dot.setAttribute("cy", String(cx.y));
      dot.setAttribute("r", "4.5");
      dot.setAttribute("class", `link-end ${cls}`);
      frag.append(path, dot);
    }
  }
  linksSvg.replaceChildren(frag);
}

// ---------- resaltado ----------

/** @param {string | null} id */
function setHover(id) {
  if (store.hover === id) return;
  store.hover = id;
  applyFocus();
  drawLinks();
}

function applyFocus() {
  const focusId = store.hover ?? store.selected;
  const fam = focusId ? family(focusId) : null;
  board.classList.toggle("focusing", fam !== null);
  for (const [id, el] of cardEls) {
    el.classList.toggle("fam", fam?.has(id) ?? false);
    el.classList.toggle("focus-root", id === focusId);
    el.classList.toggle("selected", id === store.selected);
  }
}

// ---------- vista árbol ----------

const treeEl = $("#tree");

/** @param {Agent} a @param {Set<string>} shown */
function treeNode(a, shown) {
  const info = providerInfo(a.provider);
  const node = h(
    "div",
    {
      class: `node st-${a.status}${a.waitingOnUser ? " waits-user" : ""}${store.selected === a.id ? " selected" : ""}`,
      style: { "--prov": info.color },
      tabindex: "0",
      role: "button",
      onclick: () => select(a.id),
      onkeydown: (/** @type {KeyboardEvent} */ e) => {
        if (e.key === "Enter") select(a.id);
      },
    },
    [
      kindBadge(a),
      h("span", { class: "node-title", title: a.title }, [a.title]),
      statusPill(a),
      h("span", { class: "node-meta" }, [
        `${info.label}${a.model ? ` · ${a.model}` : ""} · ${a.waitingOnUser ? waitText(a.waitingOnUser.kind) : (a.now?.text ?? "sin actividad")} · ${ago(a.lastActivityAt)}`,
      ]),
    ],
  );
  const kids = a.childIds.map((id) => store.agents.get(id)).filter((c) => c && shown.has(c.id));
  const li = h("li", {}, [node]);
  if (kids.length) {
    li.append(h("ul", {}, kids.map((c) => treeNode(/** @type {Agent} */ (c), shown))));
  }
  return li;
}

function renderTree() {
  const all = [...store.agents.values()];
  const matching = all.filter(matches);
  // Una familia se muestra si alguno de sus miembros pasa el filtro; se muestran sus ramas útiles.
  /** @type {Set<string>} */
  const shown = new Set();
  for (const a of matching) {
    let cur = /** @type {Agent | undefined} */ (a);
    while (cur && !shown.has(cur.id)) {
      if (cur.archived && !prefs.archived && cur.id !== a.id) break;
      shown.add(cur.id);
      cur = cur.parentId ? store.agents.get(cur.parentId) : undefined;
    }
  }
  const roots = all.filter((a) => shown.has(a.id) && (!a.parentId || !shown.has(a.parentId)));
  roots.sort((a, b) => {
    const ka = (a.childIds.length ? 0 : 2) + (a.kind === "orquestador" ? 0 : 1);
    const kb = (b.childIds.length ? 0 : 2) + (b.kind === "orquestador" ? 0 : 1);
    if (ka !== kb) return ka - kb;
    const la = isActive(a) || a.activeChildren ? 0 : 1;
    const lb = isActive(b) || b.activeChildren ? 0 : 1;
    if (la !== lb) return la - lb;
    return b.lastActivityAt.localeCompare(a.lastActivityAt);
  });
  const families = roots.filter((r) => r.childIds.some((id) => shown.has(id)) || r.kind === "orquestador");
  const loose = roots.filter((r) => !families.includes(r));
  const out = [];
  if (!families.length && !loose.length) out.push(h("p", { class: "empty" }, ["Ningún agente con estos filtros"]));
  for (const r of families) {
    const sub = r.kind === "orquestador" ? "Orquestador" : "Familia";
    out.push(h("section", { class: "tree-card" }, [h("h3", {}, [`${sub} · ${r.projectTitle}`]), h("ul", { class: "tree-list" }, [treeNode(r, shown)])]));
  }
  if (loose.length) {
    out.push(h("h2", { class: "tree-section" }, [`Threads sin hijos (${loose.length})`]));
    out.push(h("section", { class: "tree-card", style: { "grid-column": "1 / -1" } }, [h("ul", { class: "tree-list" }, loose.map((r) => treeNode(r, shown)))]));
  }
  treeEl.replaceChildren(...out);
}

// ---------- detalle lateral ----------

const detail = $("#detail");
const detailInner = $("#detail-inner");
const timelineState = {
  /** @type {string | null} */
  id: null,
  /** @type {TimelineItem[]} */
  items: [],
  hasMore: false,
  loading: false,
  error: "",
  lastUpdated: "",
};

/** @param {string | null} id */
function select(id) {
  store.selected = id;
  if (id) {
    detail.classList.add("open");
    detail.setAttribute("aria-hidden", "false");
    if (timelineState.id !== id) {
      timelineState.id = id;
      timelineState.items = [];
      timelineState.hasMore = false;
      timelineState.error = "";
      timelineState.lastUpdated = "";
      void loadTimeline(false);
    }
  } else {
    detail.classList.remove("open");
    detail.setAttribute("aria-hidden", "true");
    timelineState.id = null;
  }
  applyFocus();
  drawLinks();
  renderDetail();
  if (store.view === "tree") renderTree();
  if (id) cardEls.get(id)?.scrollIntoView({ block: "nearest", inline: "nearest", behavior: "smooth" });
}

/**
 * @param {boolean} older true para cargar la página anterior; false para refrescar la más nueva
 */
async function loadTimeline(older) {
  const id = timelineState.id;
  if (!id || timelineState.loading) return;
  timelineState.loading = true;
  const before = older && timelineState.items.length ? timelineState.items[timelineState.items.length - 1].ordinal : "";
  try {
    const res = await fetch(`/api/timeline?thread=${encodeURIComponent(id)}&limit=${TIMELINE_PAGE}${before !== "" ? `&before=${before}` : ""}`);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const body = /** @type {{ items: TimelineItem[], hasMore: boolean }} */ (await res.json());
    if (timelineState.id !== id) return;
    if (older) {
      timelineState.items.push(...body.items);
      timelineState.hasMore = body.hasMore;
    } else {
      const known = new Set(timelineState.items.map((i) => i.id));
      const fresh = new Map(body.items.map((i) => [i.id, i]));
      const minOrdinal = body.items.length ? body.items[body.items.length - 1].ordinal : Number.MAX_SAFE_INTEGER;
      const rest = timelineState.items.filter((i) => !fresh.has(i.id) && i.ordinal < minOrdinal);
      for (const item of body.items) if (timelineState.items.length && !known.has(item.id)) /** @type {any} */ (item).isNew = true;
      timelineState.items = [...body.items, ...rest];
      if (!rest.length) timelineState.hasMore = body.hasMore;
    }
    timelineState.error = "";
  } catch (error) {
    timelineState.error = `No se pudo cargar la cronología (${error instanceof Error ? error.message : String(error)}). Se reintentará.`;
  } finally {
    timelineState.loading = false;
    renderDetail();
  }
}

/** @param {string} label @param {Node | string | null | undefined} value */
function metaRow(label, value) {
  return [h("dt", {}, [label]), h("dd", {}, [value ?? "—"])];
}

/** @param {Agent | undefined} a @param {string} fallbackId */
function relButton(a, fallbackId) {
  if (!a) return h("div", { class: "rel" }, [h("span", { class: "rel-title" }, [`${fallbackId} (no disponible)`])]);
  return h("button", { type: "button", class: "rel", style: { "--prov": providerInfo(a.provider).color }, onclick: () => select(a.id) }, [
    kindBadge(a),
    h("span", { class: "rel-title", title: a.title }, [a.title]),
    statusPill(a),
  ]);
}

function renderDetail() {
  const id = store.selected;
  const a = id ? store.agents.get(id) : undefined;
  if (!id || !a) {
    if (id && !a) {
      detailInner.replaceChildren(
        h("div", { class: "d-head" }, [h("h2", {}, ["Este agente ya no está en T3"]), h("button", { type: "button", class: "icon-btn d-close", "aria-label": "Cerrar", onclick: () => select(null) }, [icon("close")])]),
      );
    }
    return;
  }
  const info = providerInfo(a.provider);
  const parent = a.parentId ? store.agents.get(a.parentId) : undefined;
  const root = rootOf(a);
  const env = store.source?.environmentId;
  const t3Link = env ? `t3-thread://v2/${encodeURIComponent(env)}/${a.id}` : null;

  const meta = h("dl", { class: "meta" }, [
    ...metaRow("Estado", `${STATUS_LABEL[a.status] ?? a.status} (${a.status}) · columna «${COLUMNS.find((c) => c.id === a.column)?.title}»`),
    ...metaRow("En este estado", `${since(a.statusSince)} (desde ${clock(a.statusSince)})`),
    ...metaRow("Última actividad", fullDate(a.lastActivityAt)),
    ...metaRow("Tipo", KIND_LABEL[a.kind]),
    ...metaRow("Proyecto", a.projectTitle),
    ...metaRow("Carpeta", a.workspaceRoot ? h("code", {}, [a.workspaceRoot]) : null),
    ...metaRow("Proveedor", `${info.label} (${a.providerInstanceId})`),
    ...metaRow("Modelo", a.model),
    ...metaRow("Modo", a.runtimeMode),
    ...metaRow("Creado", `${fullDate(a.createdAt)}${a.createdBy ? ` · por ${a.createdBy}` : ""}${a.creationSource ? ` · vía ${a.creationSource}` : ""}`),
    ...metaRow("Actualizado", fullDate(a.updatedAt)),
    ...metaRow("Ítems", String(a.itemCount)),
    ...metaRow("Hijos", a.childIds.length ? `${a.childIds.length} (${a.activeChildren} activos)` : "0"),
    ...(a.pendingChildren ? metaRow("Esperando a", `${a.pendingChildren} tarea(s) en segundo plano`) : []),
    ...metaRow("Marcas", [a.pinned ? "fijado" : "", a.archived ? "archivado" : "", a.settled ? "asentado" : "", a.snoozed ? "pospuesto" : ""].filter(Boolean).join(", ") || "—"),
    ...(a.branch ? metaRow("Rama", h("code", {}, [a.branch])) : []),
    ...(a.worktreePath ? metaRow("Worktree", h("code", {}, [a.worktreePath])) : []),
    ...(a.lastError ? metaRow("Último error", a.lastError) : []),
    ...metaRow("Thread id", h("code", {}, [a.id])),
  ]);

  const children = a.childIds.map((cid) => relButton(store.agents.get(cid), cid));

  const tl = timelineState.id === a.id ? timelineState : null;
  const timeline = h(
    "ol",
    { class: "timeline" },
    (tl?.items ?? []).map((item) =>
      h("li", { class: `tl-item ${item.status}${/** @type {any} */ (item).isNew ? " new" : ""}` }, [
        icon(item.icon),
        h("span", { class: "tl-label" }, [
          item.label,
          item.status === "running" || item.status === "pending" || item.status === "waiting" ? h("span", { class: "tl-badge running" }, ["en curso"]) : null,
          item.status === "failed" ? h("span", { class: "tl-badge failed" }, ["falló"]) : null,
        ]),
        h("span", { class: "tl-time", title: fullDate(item.updatedAt) }, [clock(item.startedAt ?? item.updatedAt)]),
        item.summary ? h("div", { class: "tl-summary" }, [item.summary]) : null,
      ]),
    ),
  );
  for (const item of tl?.items ?? []) delete (/** @type {any} */ (item).isNew);

  detailInner.replaceChildren(...present([
    h("div", { class: "d-head" }, [
      h("div", {}, [h("div", { class: "card-top" }, [kindBadge(a), statusPill(a)]), h("h2", {}, [a.title])]),
      h("button", { type: "button", class: "icon-btn d-close", "aria-label": "Cerrar detalle", title: "Cerrar (Esc)", onclick: () => select(null) }, [icon("close")]),
    ]),
    a.waitingOnUser ? h("div", { class: "wait-alert" }, [icon("question"), `${waitText(a.waitingOnUser.kind)} · desde ${clock(a.waitingOnUser.since)} — respóndele en T3 Code`]) : null,
    h("div", { class: "chips" }, [providerChip(a), h("span", { class: "chip" }, [a.projectTitle]), ...prChips(a)]),
    h("div", { class: `now${LIVE.has(a.status) ? " live" : ""}` }, [icon(a.now?.icon ?? "dot"), h("span", {}, [a.now?.text ?? "Sin actividad"])]),
    t3Link ? h("a", { class: "btn", href: t3Link, title: "Abre este thread en la app de T3 Code" }, [icon("external"), "Abrir en T3 Code"]) : null,
    h("div", { class: "d-section" }, [
      h("h3", {}, ["Relaciones"]),
      h("div", { class: "rel-list" }, [
        a.parentId ? h("div", {}, [h("div", { class: "col-hint" }, ["Padre"]), relButton(parent, a.parentId)]) : h("div", { class: "col-hint" }, ["Sin padre: es un thread de nivel superior."]),
        root.id !== a.id && root.id !== a.parentId ? h("div", {}, [h("div", { class: "col-hint" }, ["Raíz"]), relButton(root, root.id)]) : null,
        children.length ? h("div", { class: "col-hint" }, [`Hijos y subagentes (${children.length})`]) : null,
        ...children,
      ]),
    ]),
    h("div", { class: "d-section" }, [h("h3", {}, ["Metadatos"]), meta]),
    h("div", { class: "d-section" }, [
      h("h3", {}, [`Cronología (lo más reciente arriba)${tl?.lastUpdated ? "" : ""}`]),
      tl?.error ? h("div", { class: "banner error" }, [tl.error]) : null,
      timeline,
      tl && !tl.items.length && !tl.loading && !tl.error ? h("p", { class: "empty" }, ["Sin ítems"]) : null,
      tl?.loading && !tl.items.length ? h("p", { class: "empty" }, ["Cargando…"]) : null,
      tl?.hasMore
        ? h("button", { type: "button", class: "btn more", disabled: tl.loading, onclick: () => void loadTimeline(true) }, [tl.loading ? "Cargando…" : `Cargar ${TIMELINE_PAGE} más antiguos`])
        : null,
    ]),
  ]));
}

// ---------- cabecera, filtros y leyenda ----------

const connEl = $("#conn");
const connText = $("#conn-text");
const updatedEl = $("#updated");
const banner = $("#banner");
const summaryEl = $("#summary");

function renderStatus() {
  const src = store.source;
  let state = store.conn;
  let text = "Conectando…";
  if (store.conn === "reconnecting") text = "Sin conexión con el panel · reintentando";
  if (store.conn === "live") {
    if (src && !src.ok) {
      state = "down";
      text = "Fuente de T3 no disponible";
    } else {
      text = "En vivo";
    }
  }
  connEl.dataset.state = state;
  connText.textContent = text;
  updatedEl.textContent = store.lastChangeAt ? `Último cambio ${ago(store.lastChangeAt)}` : "Sin datos aún";
  updatedEl.title = store.lastCheckAt ? `Comprobado ${ago(store.lastCheckAt)} · ${new Date(store.lastCheckAt).toLocaleTimeString("es-ES")}` : "";

  let msg = "";
  let kind = "";
  if (store.conn === "reconnecting") {
    msg = "Se perdió la conexión con el servidor del panel. Reintentando cada 2 s; si no vuelve, comprueba que «npm start» sigue en marcha.";
    kind = "error";
  } else if (src && !src.ok) {
    msg = `No se puede leer la base de datos de T3 (${src.error ?? "error desconocido"}). Reintentando cada 2 s. Se muestra el último estado conocido.`;
    kind = "error";
  } else if (src && src.t3Running === false) {
    msg = "T3 Code está cerrado: los datos son los últimos que guardó. Se actualizarán solos cuando vuelva a arrancar.";
    kind = "warn";
  }
  banner.hidden = !msg;
  banner.className = `banner ${kind}`;
  banner.replaceChildren(...(msg ? [icon("alert"), h("span", {}, [msg])] : []));
}

function renderSummary() {
  const visible = [...store.agents.values()].filter((a) => !a.archived || prefs.archived);
  const working = visible.filter((a) => a.column === "trabajando").length;
  const waiting = visible.filter((a) => a.column === "esperandote").length;
  const archived = [...store.agents.values()].filter((a) => a.archived).length;
  summaryEl.replaceChildren(
    h("span", {}, [h("b", {}, [String(visible.length)]), " threads"]),
    h("span", {}, [h("b", {}, [String(working)]), " trabajando"]),
    h("span", {}, [h("b", {}, [String(waiting)]), " te esperan"]),
    h("span", { title: "Ocultos salvo con «Archivados»" }, [h("b", {}, [String(archived)]), " archivados"]),
  );
  document.title = waiting ? `(${waiting}) Panel de agentes` : working ? `▶ ${working} · Panel de agentes` : "Panel de agentes";
}

/** @param {HTMLSelectElement} select @param {[string, string][]} options @param {string} allLabel */
function fillSelect(select, options, allLabel) {
  const current = select.value;
  const sig = JSON.stringify(options);
  if (select.dataset.sig === sig) return;
  select.dataset.sig = sig;
  select.replaceChildren(h("option", { value: "" }, [allLabel]), ...options.map(([v, l]) => h("option", { value: v }, [l])));
  select.value = options.some(([v]) => v === current) ? current : "";
}

function renderFilterOptions() {
  /** @type {Map<string, string>} */
  const projects = new Map();
  /** @type {Set<string>} */
  const providers = new Set();
  for (const a of store.agents.values()) {
    projects.set(a.projectId, a.projectTitle);
    providers.add(a.provider);
  }
  fillSelect(
    /** @type {HTMLSelectElement} */ ($("#f-project")),
    [...projects].sort((x, y) => x[1].localeCompare(y[1], "es")),
    "Todos los proyectos",
  );
  fillSelect(
    /** @type {HTMLSelectElement} */ ($("#f-provider")),
    [...providers].map((p) => /** @type {[string, string]} */ ([p, providerInfo(p).label])).sort((x, y) => x[1].localeCompare(y[1], "es")),
    "Todos los proveedores",
  );
  /** @type {HTMLSelectElement} */ ($("#f-project")).value = prefs.project;
  /** @type {HTMLSelectElement} */ ($("#f-provider")).value = prefs.provider;
}

function renderLegend() {
  const providers = new Set([...store.agents.values()].map((a) => a.provider));
  const items = [...providers].map((p) => {
    const info = providerInfo(p);
    return h("span", {}, [h("span", { class: "sw", style: { "--prov": info.color } }), info.label]);
  });
  $("#legend").replaceChildren(
    h("span", {}, ["Proveedores:"]),
    ...items,
    h("span", {}, ["·"]),
    ...["orquestador", "principal", "hijo", "subagente"].map((k) => h("span", { class: `kind kind-${k}` }, [icon(k), KIND_LABEL[k]])),
    h("span", {}, ["· Línea verde discontinua: hijo trabajando · Pasa el ratón por una tarjeta para ver su árbol · Esc cierra el detalle"]),
  );
}

/**
 * requestAnimationFrame se congela en pestañas ocultas; ahí se usa setTimeout para que el
 * panel siga al día y esté listo al volver a la pestaña.
 * @param {() => void} fn
 */
function nextFrame(fn) {
  if (document.hidden) setTimeout(fn, 0);
  else requestAnimationFrame(fn);
}

let renderQueued = false;
function render() {
  if (renderQueued) return;
  renderQueued = true;
  nextFrame(() => {
    renderQueued = false;
    renderFilterOptions();
    renderSummary();
    renderStatus();
    renderLegend();
    if (store.view === "kanban") renderKanban();
    else renderTree();
    renderDetail();
  });
}

// ---------- eventos del servidor ----------

/** @param {Agent[]} upserts */
function refreshTimelineIfNeeded(upserts) {
  const id = timelineState.id;
  if (!id) return;
  const changed = upserts.find((a) => a.id === id);
  if (!changed) return;
  const key = `${changed.lastActivityAt}|${changed.itemCount}|${changed.now?.text}|${changed.now?.status}`;
  if (key === timelineState.lastUpdated) return;
  timelineState.lastUpdated = key;
  void loadTimeline(false);
}

function connect() {
  const es = new EventSource("/api/events");
  es.addEventListener("open", () => {
    store.conn = "live";
    renderStatus();
  });
  es.addEventListener("error", () => {
    store.conn = "reconnecting";
    renderStatus();
    // Si el navegador da la conexión por perdida del todo, se abre otra a los 2 s.
    if (es.readyState === EventSource.CLOSED) setTimeout(connect, 2000);
  });
  es.addEventListener("snapshot", (ev) => {
    const snap = /** @type {Snapshot} */ (JSON.parse(/** @type {MessageEvent} */ (ev).data));
    store.conn = "live";
    store.agents = new Map(snap.agents.map((a) => [a.id, a]));
    store.source = snap.source;
    store.generatedAt = snap.generatedAt;
    store.lastChangeAt = Date.now();
    store.lastCheckAt = Date.now();
    render();
    if (timelineState.id) void loadTimeline(false);
  });
  es.addEventListener("patch", (ev) => {
    const patch = /** @type {{ generatedAt: string, source: SourceState, upserts: Agent[], removes: string[] }} */ (JSON.parse(/** @type {MessageEvent} */ (ev).data));
    for (const a of patch.upserts) store.agents.set(a.id, a);
    for (const id of patch.removes) store.agents.delete(id);
    store.source = patch.source;
    store.generatedAt = patch.generatedAt;
    if (patch.upserts.length || patch.removes.length) store.lastChangeAt = Date.now();
    store.lastCheckAt = Date.now();
    render();
    refreshTimelineIfNeeded(patch.upserts);
  });
  es.addEventListener("tick", (ev) => {
    const tick = /** @type {{ generatedAt: string, source: SourceState }} */ (JSON.parse(/** @type {MessageEvent} */ (ev).data));
    store.source = tick.source;
    store.lastCheckAt = Date.now();
    renderStatus();
  });
}

// ---------- controles ----------

function applyTheme() {
  document.documentElement.dataset.theme = prefs.theme;
  document.documentElement.style.setProperty("--scale", String(prefs.scale));
  const themeBtn = $("#theme");
  const name = prefs.theme === "light" ? "sun" : prefs.theme === "dark" ? "moon" : "auto";
  themeBtn.replaceChildren(icon(name));
  themeBtn.title = prefs.theme === "light" ? "Tema: claro" : prefs.theme === "dark" ? "Tema: oscuro" : "Tema: automático";
}

function applyView() {
  store.view = prefs.view;
  for (const btn of document.querySelectorAll(".seg")) {
    btn.setAttribute("aria-pressed", String(/** @type {HTMLElement} */ (btn).dataset.view === store.view));
  }
  $("#board-wrap").hidden = store.view !== "kanban";
  treeEl.hidden = store.view !== "tree";
  render();
}

function bindControls() {
  const text = /** @type {HTMLInputElement} */ ($("#f-text"));
  let debounce = 0;
  text.addEventListener("input", () => {
    clearTimeout(debounce);
    debounce = window.setTimeout(() => {
      prefs.text = text.value.trim();
      render();
    }, 120);
  });
  /** @type {[string, "project" | "provider" | "kind" | "links"][]} */
  const selects = [
    ["#f-project", "project"],
    ["#f-provider", "provider"],
    ["#f-kind", "kind"],
    ["#f-links", "links"],
  ];
  for (const [sel, key] of selects) {
    const el = /** @type {HTMLSelectElement} */ ($(sel));
    el.value = prefs[key];
    el.addEventListener("change", () => {
      prefs[key] = el.value;
      savePrefs();
      render();
    });
  }
  /** @type {[string, "active" | "archived" | "compact"][]} */
  const checks = [
    ["#f-active", "active"],
    ["#f-archived", "archived"],
    ["#f-compact", "compact"],
  ];
  for (const [sel, key] of checks) {
    const el = /** @type {HTMLInputElement} */ ($(sel));
    el.checked = prefs[key];
    el.addEventListener("change", () => {
      prefs[key] = el.checked;
      savePrefs();
      render();
    });
  }
  $("#theme").addEventListener("click", () => {
    prefs.theme = prefs.theme === "auto" ? "light" : prefs.theme === "light" ? "dark" : "auto";
    savePrefs();
    applyTheme();
  });
  $("#font-up").addEventListener("click", () => {
    prefs.scale = Math.min(1.6, Math.round((prefs.scale + 0.1) * 10) / 10);
    savePrefs();
    applyTheme();
    animateLinks(300);
  });
  $("#font-down").addEventListener("click", () => {
    prefs.scale = Math.max(0.8, Math.round((prefs.scale - 0.1) * 10) / 10);
    savePrefs();
    applyTheme();
    animateLinks(300);
  });
  for (const btn of document.querySelectorAll(".seg")) {
    btn.addEventListener("click", () => {
      prefs.view = /** @type {HTMLElement} */ (btn).dataset.view ?? "kanban";
      savePrefs();
      applyView();
    });
  }
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape") select(null);
    if (e.key === "/" && document.activeElement !== text) {
      e.preventDefault();
      text.focus();
    }
  });
  const topbar = $(".topbar");
  const syncTopbar = () => document.documentElement.style.setProperty("--topbar-h", `${topbar.offsetHeight}px`);
  new ResizeObserver(syncTopbar).observe(topbar);
  syncTopbar();
  window.addEventListener("resize", () => drawLinks());
  document.addEventListener("visibilitychange", () => {
    if (!document.hidden) render();
  });
  new ResizeObserver(() => drawLinks()).observe(board);
}

// Refresca los tiempos relativos cada segundo sin repintar las tarjetas.
setInterval(() => {
  for (const el of document.querySelectorAll("[data-ago]")) el.textContent = ago(/** @type {HTMLElement} */ (el).dataset.ago);
  for (const el of document.querySelectorAll("[data-since]")) el.textContent = since(/** @type {HTMLElement} */ (el).dataset.since);
  updatedEl.textContent = store.lastChangeAt ? `Último cambio ${ago(store.lastChangeAt)}` : "Sin datos aún";
}, 1000);

buildColumns();
applyTheme();
bindControls();
applyView();
connect();
