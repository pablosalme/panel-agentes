// @ts-check
/**
 * Panel de agentes: cliente. Recibe el estado por SSE (/api/events) y pinta los contadores, el mapa
 * de orquestadores, el kanban agrupado por familias, «Hoy» y el cajón de detalle. Solo lectura.
 *
 * Nada se rehace entero en cada refresco: las fichas, las tarjetas y las secciones del detalle son
 * nodos que se reutilizan por id y solo se rellenan si cambió lo que pintan (así no parpadean ni
 * pierden el foco).
 *
 * @typedef {import("../src/data/types.ts").Agent} Agent
 * @typedef {import("../src/data/types.ts").Snapshot} Snapshot
 * @typedef {import("../src/data/types.ts").SourceState} SourceState
 * @typedef {import("../src/data/types.ts").TimelineItem} TimelineItem
 * @typedef {import("../src/data/types.ts").Column} Column
 * @typedef {import("../src/data/types.ts").Org} Org
 * @typedef {import("../src/data/types.ts").OrgNode} OrgNode
 * @typedef {import("../src/data/types.ts").TokenTotals} TokenTotals
 * @typedef {import("../src/data/types.ts").Today} Today
 * @typedef {import("../src/data/types.ts").TodayEvent} TodayEvent
 */

import {
  dataAsOf,
  emptyKind,
  faviconFor,
  fmtCount,
  groupTurns,
  hasFilters,
  kidRank,
  laneGroup,
  loadTimelineInto,
  mergeSource,
  newTimelineState,
  normalizePrefs,
  PREFS_VERSION,
  projectName,
  projectRedundant,
  STATS,
  safeHref,
  scalePct,
  sections,
  staleInfo,
  statOf,
  statWanted,
  stripScope,
  todayCounts,
  todayKind,
  todayWaitText,
} from "./logic.js";

// ---------- constantes ----------

/** @type {{ id: Column, title: string }[]} */
const COLUMNS = [
  { id: "cola", title: "En cola" },
  { id: "trabajando", title: "Trabajando" },
  { id: "esperandote", title: "Te espera" },
  { id: "pausa", title: "En pausa" },
  { id: "hecho", title: "Hecho" },
  { id: "error", title: "Error" },
];

/** Columnas cuyas familias salen plegadas mientras no digas lo contrario. */
const FOLDED_BY_DEFAULT = new Set(["pausa", "hecho", "error"]);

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
const PROJECT_COLORS = ["#6366F1", "#0EA5E9", "#14B8A6", "#22C55E", "#EAB308", "#F97316", "#EF4444", "#EC4899", "#A855F7", "#64748B", "#84CC16", "#06B6D4"];

const LIVE = new Set(["queued", "preparing", "starting", "running", "waiting"]);
const TIMELINE_PAGE = 40;
const STAT_BY_ID = new Map(STATS.map((s) => [s.id, s]));
const VIEWS = ["mapa", "kanban", "hoy"];

/** @param {string} s */
function hash(s) {
  let n = 0;
  for (const ch of s) n = (n * 31 + ch.charCodeAt(0)) >>> 0;
  return n;
}

/** @param {string} id */
function providerInfo(id) {
  return PROVIDERS[id] ?? { label: id, color: EXTRA_COLORS[hash(id) % EXTRA_COLORS.length] };
}

/** @param {string} id */
function projectColor(id) {
  return PROJECT_COLORS[hash(id) % PROJECT_COLORS.length];
}

/** «claude-opus-5-5» → «Opus 5.5»; el resto se deja casi igual. @param {string | null} model */
function shortModel(model) {
  if (!model) return "";
  const parts = model.replace(/^claude-/, "").split("-");
  if (/^(opus|sonnet|haiku|fable)$/.test(parts[0])) {
    const nums = parts.slice(1).filter((p) => /^\d+$/.test(p));
    return `${parts[0][0].toUpperCase()}${parts[0].slice(1)}${nums.length ? ` ${nums.join(".")}` : ""}`;
  }
  return model.replace(/^gpt-/i, "GPT-");
}

/** @param {number} n @param {string} one @param {string} many */
function plural(n, one, many) {
  return `${n} ${n === 1 ? one : many}`;
}

// ---------- estado ----------

const store = {
  /** Lo que manda el servidor: sin archivados salvo con «Ver archivados». @type {Map<string, Agent>} */
  agents: new Map(),
  /** Archivados pedidos a demanda (detalle, hijos archivados, «Hoy»). @type {Map<string, Agent>} */
  extra: new Map(),
  /** Archivados en total (los cuenta el servidor). */
  archivedTotal: 0,
  /** @type {SourceState | null} */
  source: null,
  /** @type {Org | null} */
  org: null,
  /** @type {import("../src/data/types.ts").PanelInfo | null} */
  panel: null,
  generatedAt: "",
  lastChangeAt: 0,
  lastCheckAt: 0,
  /** @type {"connecting" | "live" | "reconnecting" | "down"} */
  conn: "connecting",
  /** @type {string | null} */
  selected: null,
  /** Elemento que tenía el foco al abrir el detalle (se le devuelve al cerrarlo). @type {HTMLElement | null} */
  returnFocus: null,
  /** @type {string | null} */
  hover: null,
  view: "mapa",
  rendered: false,
};

const PREF_DEFAULTS = {
  text: "",
  project: "",
  provider: "",
  kind: "",
  active: false,
  archived: false,
  theme: "auto",
  scale: 1,
  v: PREFS_VERSION,
  view: "mapa",
  /** Avisos de configuración desplegados (plegados por defecto). */
  infoOpen: false,
  /** Filtro por contador en escritorio y tableta (vacío = todos). @type {string[]} */
  cols: /** @type {string[]} */ ([]),
  /** Contador visible en el kanban en móvil. */
  tab: "trabajando",
  /** Familias plegadas o desplegadas a mano. @type {Record<string, boolean>} */
  folded: /** @type {Record<string, boolean>} */ ({}),
  /** Minutos sin actividad nueva para dar a un agente en marcha por atascado. */
  stuckMin: 15,
  /** Filtro de la vista «Hoy» por tipo de suceso (vacío = todos). @type {string[]} */
  todayKinds: /** @type {string[]} */ ([]),
};

const prefs = loadPrefs();

function loadPrefs() {
  try {
    return normalizePrefs(JSON.parse(localStorage.getItem("panel-agentes") ?? "{}"), PREF_DEFAULTS);
  } catch {
    return normalizePrefs({}, PREF_DEFAULTS);
  }
}

function savePrefs() {
  try {
    const { text: _text, ...rest } = prefs;
    // Solo con todos los agentes a la vista (sin archivados, faltarían los suyos).
    if (store.agents.size && prefs.archived) {
      rest.folded = Object.fromEntries(Object.entries(rest.folded).filter(([id]) => store.agents.has(id)));
    }
    localStorage.setItem("panel-agentes", JSON.stringify(rest));
  } catch {
    // sin almacenamiento: no pasa nada
  }
}

const mqMobile = matchMedia("(max-width: 639px)");
const mqDesktop = matchMedia("(min-width: 1100px)");
const mqHover = matchMedia("(hover: hover)");
const mqReduce = matchMedia("(prefers-reduced-motion: reduce)");

// ---------- utilidades DOM ----------

/**
 * @param {string} sel
 * @returns {HTMLElement}
 */
function $(sel) {
  const el = document.querySelector(sel);
  if (!(el instanceof HTMLElement)) throw new Error(`Falta ${sel}`);
  return el;
}

/** @typedef {Node | string | null | undefined | false} Child */

/**
 * Crea un elemento. Todo el texto va por textContent: nada de HTML del servidor.
 * @param {string} tag
 * @param {Record<string, any>} [attrs]
 * @param {(Child | Child[])[]} [children]
 * @returns {HTMLElement}
 */
function h(tag, attrs = {}, children = []) {
  const el = document.createElement(tag);
  for (const [key, value] of Object.entries(attrs)) {
    if (value === undefined || value === null || value === false) continue;
    if (key === "class") el.className = value;
    else if (key === "style") for (const [p, v] of Object.entries(value)) el.style.setProperty(p, String(v));
    else if (key.startsWith("on")) el.addEventListener(key.slice(2), value);
    else el.setAttribute(key, value === true ? "" : String(value));
  }
  for (const child of children.flat()) {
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

/** Texto solo para lectores de pantalla. @param {string} text */
function sr(text) {
  return h("span", { class: "sr" }, [text]);
}

/**
 * Deja dentro de `parent` exactamente `els`, en ese orden, moviendo solo lo necesario
 * (así no se pierde el foco ni saltan las tarjetas que no cambian).
 * @param {HTMLElement} parent @param {HTMLElement[]} els
 */
function placeChildren(parent, els) {
  /** @type {Element | null} */
  let prev = null;
  for (const el of els) {
    /** @type {Element | null} */
    const expected = prev ? prev.nextElementSibling : parent.firstElementChild;
    if (expected !== el) {
      if (prev) prev.after(el);
      else parent.prepend(el);
    }
    prev = el;
  }
  /** @type {Element | null} */
  let extra = prev ? prev.nextElementSibling : parent.firstElementChild;
  while (extra) {
    const next = extra.nextElementSibling;
    extra.remove();
    extra = next;
  }
}

// ---------- tiempo ----------

/** «45 s», «3 min», «2 h», «4 d». @param {number} ms */
function short(ms) {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 10) return "ahora";
  if (s < 60) return `${s} s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m} min`;
  const hrs = Math.floor(m / 60);
  if (hrs < 24) return `${hrs} h`;
  return `${Math.floor(hrs / 24)} d`;
}

/** @param {string | number | null | undefined} iso */
function ago(iso) {
  if (!iso) return "—";
  const t = typeof iso === "number" ? iso : Date.parse(iso);
  return Number.isFinite(t) ? short(Date.now() - t) : "—";
}

/** «hace 4 min» o «ahora». @param {string | number | null | undefined} iso */
function hace(iso) {
  const r = ago(iso);
  return r === "ahora" || r === "—" ? r : `hace ${r}`;
}

/**
 * Tiempo relativo que se refresca solo cada 5 s (sin repintar lo que lo contiene).
 * @param {string | null | undefined} iso @param {string} [prefix] @param {boolean} [withHace] si se escribe «hace 4 min» en vez de «4 min»
 */
function agoEl(iso, prefix = "", withHace = false) {
  return h("span", { "data-ago": iso ?? "", "data-prefix": prefix || undefined, "data-hace": withHace || undefined }, [`${prefix}${withHace ? hace(iso) : ago(iso)}`]);
}

/** @param {string | null | undefined} iso */
function clock(iso) {
  if (!iso) return "—";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "—";
  const sameDay = d.toDateString() === new Date().toDateString();
  const time = d.toLocaleTimeString("es-ES", { hour: "2-digit", minute: "2-digit" });
  return sameDay ? time : `${d.toLocaleDateString("es-ES", { day: "2-digit", month: "2-digit" })} ${time}`;
}

/** «datos de las 14:02» o «datos del 23/11, 14:02». @param {string} iso */
function asOfText(iso) {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  const time = d.toLocaleTimeString("es-ES", { hour: "2-digit", minute: "2-digit" });
  return d.toDateString() === new Date().toDateString() ? `datos de las ${time}` : `datos del ${d.toLocaleDateString("es-ES", { day: "2-digit", month: "2-digit" })}, ${time}`;
}

/** @param {string | null | undefined} iso */
function fullDate(iso) {
  if (!iso) return "—";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "—";
  return `${d.toLocaleString("es-ES")} (${hace(iso)})`;
}

/** Fecha completa con el «hace…» vivo (para el detalle: no obliga a rehacer la sección). @param {string | null | undefined} iso */
function fullDateEl(iso) {
  if (!iso) return "—";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "—";
  return h("span", {}, [`${d.toLocaleString("es-ES")} (`, agoEl(iso, "", true), ")"]);
}

// ---------- filtros y familias ----------

/** @param {Agent} a */
function isActive(a) {
  return LIVE.has(a.status) || a.waitingOnUser !== null;
}

/** Un agente por id: de los recibidos o de los archivados pedidos a demanda. @param {string | null | undefined} id */
function getAgent(id) {
  return id ? (store.agents.get(id) ?? store.extra.get(id)) : undefined;
}

/** Ids pedidos y aún sin respuesta. @type {Set<string>} */
const pendingIds = new Set();

/**
 * Pide al servidor los agentes que falten (archivados que no llegan por SSE) y repinta al tenerlos.
 * @param {(string | null | undefined)[]} ids
 */
async function ensureAgents(ids) {
  const missing = /** @type {string[]} */ ([...new Set(ids)].filter((id) => typeof id === "string" && id && !getAgent(id) && !pendingIds.has(id)));
  if (!missing.length) return;
  for (const id of missing) pendingIds.add(id);
  try {
    const res = await fetch(`/api/agents?ids=${missing.slice(0, 200).map(encodeURIComponent).join(",")}`);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const body = /** @type {{ agents: Agent[] }} */ (await res.json());
    for (const a of body.agents) if (!store.agents.has(a.id)) store.extra.set(a.id, a);
  } catch {
    // sin conexión: se reintentará al repintar
  } finally {
    for (const id of missing) pendingIds.delete(id);
    render();
  }
}

/** @param {Agent} a */
function matches(a) {
  if (!prefs.archived && a.archived) return false;
  if (prefs.project && a.projectId !== prefs.project) return false;
  if (prefs.provider && a.provider !== prefs.provider) return false;
  if (prefs.kind && a.kind !== prefs.kind) return false;
  if (prefs.active && !isActive(a)) return false;
  if (prefs.text) {
    const hay = [a.title, projectName(a.projectTitle), a.model, providerInfo(a.provider).label, a.id, a.now?.text, KIND_LABEL[a.kind], STATUS_LABEL[a.status]]
      .join(" \n ")
      .toLowerCase();
    for (const word of prefs.text.toLowerCase().split(/\s+/).filter(Boolean)) if (!hay.includes(word)) return false;
  }
  return true;
}

/** @param {Agent} a */
function rootOf(a) {
  let cur = a;
  const seen = new Set();
  while (cur.parentId && !seen.has(cur.id)) {
    seen.add(cur.id);
    const parent = getAgent(cur.parentId);
    if (!parent) break;
    cur = parent;
  }
  return cur;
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

/** @param {Agent} a @param {Column} col */
function isFolded(a, col) {
  const manual = prefs.folded[a.id];
  return typeof manual === "boolean" ? manual : FOLDED_BY_DEFAULT.has(col);
}

/** ¿Espera a Pablo (y no a su orquestador)? @param {Agent} a */
function waitsPablo(a) {
  return a.waitingOnUser?.for === "pablo";
}

/** ¿Espera a que su orquestador (o su padre) le conteste? @param {Agent} a */
function waitsOrq(a) {
  return a.waitingOnUser?.for === "orquestador";
}

/** «orquestador» si el padre lo es; si no, «padre». @param {Agent} a */
function parentWord(a) {
  const parent = getAgent(a.parentId);
  return parent && (parent.kind === "orquestador" || orgNode(parent.id)) ? "orquestador" : "padre";
}

/** @param {Agent} a */
function waitLabel(a) {
  if (!a.waitingOnUser) return "";
  return waitsPablo(a) ? `Te espera: ${a.waitingOnUser.kind}` : `Espera a su ${parentWord(a)}: ${a.waitingOnUser.kind}`;
}

// ---------- métricas (mismas reglas que src/data/metrics.ts) ----------

const WORKING = new Set(["preparing", "starting", "running"]);

/** Milisegundos sin actividad nueva (suya o de sus hijos vivos) si está atascado; 0 si no. @param {Agent} a */
function stuckFor(a) {
  if (!WORKING.has(a.status) || a.waitingOnUser) return 0;
  const idle = Date.now() - Date.parse(a.liveActivityAt ?? a.lastActivityAt);
  return Number.isFinite(idle) && idle >= prefs.stuckMin * 60000 ? idle : 0;
}

/** Duración: del primer run al final del último, o hasta ahora si sigue. @param {Agent} a */
function durationOf(a) {
  const start = Date.parse(a.metrics.firstStartedAt ?? "");
  if (!Number.isFinite(start)) return null;
  const end = LIVE.has(a.status) ? Date.now() : Date.parse(a.metrics.lastCompletedAt ?? "");
  return Number.isFinite(end) ? Math.max(0, end - start) : null;
}

/** Tiempo trabajando: runs terminados más el que está en marcha. @param {Agent} a */
function busyOf(a) {
  const live = LIVE.has(a.status) && a.status !== "queued" ? Date.now() - Date.parse(a.activityStartedAt ?? "") : 0;
  return Math.max(0, a.metrics.busyDoneMs) + (Number.isFinite(live) && live > 0 ? live : 0);
}

/** «45 s», «12 min», «2 h 5 min», «3 d 4 h». @param {number | null} ms */
function fmtDur(ms) {
  if (ms === null || !Number.isFinite(ms)) return "—";
  const s = Math.round(ms / 1000);
  if (s < 60) return `${s} s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m} min`;
  const hrs = Math.floor(m / 60);
  if (hrs < 24) return m % 60 ? `${hrs} h ${m % 60} min` : `${hrs} h`;
  const d = Math.floor(hrs / 24);
  return hrs % 24 ? `${d} d ${hrs % 24} h` : `${d} d`;
}

const pctNf = new Intl.NumberFormat("es-ES", { style: "percent", maximumFractionDigits: 0 });

/** @param {TokenTotals | null | undefined} t */
function tokenTotal(t) {
  return t ? t.input + t.output : 0;
}

/** @param {TokenTotals | null | undefined} t */
function fmtTokens(t) {
  return t ? `${fmtCount(tokenTotal(t))} tok` : "—";
}

/** Desglose para tooltips y el detalle. @param {TokenTotals} t */
function tokensText(t) {
  const cache = t.input ? ` (${pctNf.format(t.cached / t.input)} de caché)` : "";
  const gaps = t.turns - t.measured;
  return `Entrada ${fmtCount(t.input)}${cache} · salida ${fmtCount(t.output)} · ${plural(t.turns, "turno", "turnos")}${gaps ? ` (${gaps} sin datos de uso)` : ""}`;
}

/** Pistas de atasco o bucle de un agente. @param {Agent} a */
function troubleOf(a) {
  const stuck = stuckFor(a);
  const loop = a.metrics.loop;
  return {
    stuck,
    stuckText: stuck ? `sin actividad nueva desde hace ${fmtDur(stuck)}${a.now?.text ? ` (${a.now.text})` : ""}` : "",
    loop,
    loopText: loop ? `Posible bucle: ${loop.label} ${loop.count} veces en las últimas ${loop.window} llamadas` : "",
  };
}

/** Contador de un agente (Te espera, Problemas, Trabajando…). @param {Agent} a */
function statKey(a) {
  return statOf(a, { stuck: stuckFor(a) > 0, loop: Boolean(a.metrics.loop) });
}

/** ¿Pasa el filtro de contadores? (en el kanban en móvil, la pestaña). @param {Agent} a */
function statOk(a) {
  return statWanted(statKey(a), tabsMode() ? [prefs.tab] : prefs.cols);
}

// ---------- tarjetas ----------

/** @param {Agent} a */
function providerChip(a) {
  const info = providerInfo(a.provider);
  return h("span", { class: "chip", style: { "--prov": info.color }, title: `${info.label}${a.model ? ` · ${a.model}` : ""}` }, [shortModel(a.model) || info.label]);
}

/** «Error: …» sin repetirlo si el mensaje ya empieza por «Error». @param {string} msg */
function errorText(msg) {
  return /^error\b/i.test(msg) ? msg : `Error: ${msg}`;
}

/** Qué le pasa, en una frase (para aria-label). @param {Agent} a */
function stateText(a) {
  if (a.waitingOnUser) return waitLabel(a);
  if (a.column === "error") return a.lastError ? errorText(a.lastError) : (STATUS_LABEL[a.status] ?? a.status);
  const t = troubleOf(a);
  if (t.stuck) return `Atascado: ${t.stuckText}`;
  if (t.loop) return t.loopText;
  return STATUS_LABEL[a.status] ?? a.status;
}

/**
 * Líneas visibles (sin ratón) de lo que pide atención: espera, error, atasco y bucle.
 * @param {Agent} a @param {ReturnType<typeof troubleOf>} [t]
 */
function alertLines(a, t = troubleOf(a)) {
  /** @type {HTMLElement[]} */
  const out = [];
  if (a.waitingOnUser) {
    out.push(
      h("div", { class: `aline ${waitsPablo(a) ? "wait" : "wait-orq"}`, title: a.waitingOnUser.reason }, [
        icon("bell"),
        h("span", { class: "txt" }, [`${waitLabel(a)} · `, agoEl(a.waitingOnUser.since, "", true)]),
      ]),
    );
  }
  if (a.column === "error") {
    const msg = a.lastError ? errorText(a.lastError) : `${STATUS_LABEL[a.status] ?? "Error"} sin mensaje`;
    out.push(h("div", { class: "aline err", title: a.lastError ?? "" }, [icon("alert"), h("span", { class: "txt" }, [msg])]));
  }
  if (t.stuck) {
    out.push(
      h("div", { class: "aline stuck", title: `Atascado: ${t.stuckText}` }, [
        icon("hourglass"),
        h("span", { class: "txt" }, [agoEl(a.liveActivityAt ?? a.lastActivityAt, "Sin actividad "), a.now?.text ? h("span", { class: "sub" }, [` · ${a.now.text}`]) : null]),
      ]),
    );
  }
  if (t.loop) out.push(h("div", { class: "aline loop", title: t.loopText }, [icon("loop"), h("span", { class: "txt" }, [`Posible bucle: ${t.loop.label} ×${t.loop.count}`])]));
  return out;
}

/** Texto con puntos de corte tras cada «/» (rutas y ámbitos no se parten por la mitad de una palabra). @param {string} text */
function breakable(text) {
  return text.split("/").flatMap((part, i, all) => (i < all.length - 1 ? [`${part}/`, document.createElement("wbr")] : [part]));
}

/** Hijos que se cuentan en una tarjeta: sin los archivados (salvo con «Ver archivados»). @param {Agent} a */
function liveKidsCount(a) {
  return prefs.archived ? a.childIds.length : Math.max(0, a.childIds.length - (a.archivedKids ?? 0));
}

/**
 * Rellena una tarjeta compacta: tipo, título (a dos líneas), estado, una línea de iconos y, si
 * hace falta, las líneas de espera o problema. El elemento se conserva (y con él, el foco).
 * @param {HTMLElement} el @param {Agent} a @param {number} foldable hijos en la misma columna @param {boolean} folded
 * @param {string} [scope] ámbito de la ficha en la que está (se quita del título)
 */
function fillCard(el, a, foldable, folded, scope = "") {
  const keep = ["enter", "selected", "fam", "flash"].filter((c) => el.classList.contains(c));
  const trouble = troubleOf(a);
  const alerts = alertLines(a, trouble);
  el.className = ["card", `kind-${a.kind}`, waitsPablo(a) ? "waits-user" : "", waitsOrq(a) ? "waits-orq" : "", a.column === "error" ? "has-error" : "", a.archived ? "archived" : "", alerts.length ? "has-alerts" : "", ...keep]
    .filter(Boolean)
    .join(" ");
  el.dataset.col = a.column;
  el.setAttribute("aria-label", `${KIND_LABEL[a.kind]}: ${a.title}. ${stateText(a)}`);
  const parent = getAgent(a.parentId);
  const node = orgNode(a.id);
  const roleLabel = node?.role === "supervisor" ? "Supervisor" : node?.role === "general" ? "Orquestador general" : KIND_LABEL[a.kind];
  const kindTitle = `${roleLabel}${parent ? ` de «${parent.title}»` : ""}${a.orphan ? " (su padre ya no existe)" : ""}`;
  const shownTitle = stripScope(a.kind === "orquestador" ? a.title.replace(/^Orquestador\s*·\s*/u, "") : a.title, scope);

  const status = [];
  if (waitsPablo(a)) status.push(icon("bell", "ico wait-ico"));
  else if (waitsOrq(a)) status.push(icon("bell", "ico wait-orq-ico"));
  else if (a.column === "trabajando" && !trouble.stuck) status.push(h("span", { class: "live-dot", title: STATUS_LABEL[a.status] ?? a.status }));

  const meta = [providerChip(a), h("span", { class: "pdot", style: { "--proj": projectColor(a.projectId) }, title: `Proyecto: ${projectName(a.projectTitle)}` })];
  const n = Math.max(liveKidsCount(a), foldable);
  if (n) {
    const title = `${plural(n, "hijo", "hijos")}${a.activeChildren ? ` · ${plural(a.activeChildren, "activo", "activos")}` : ""}${foldable ? (folded ? " · clic para desplegar" : " · clic para plegar") : ""}`;
    const content = [foldable ? icon("chevron") : null, icon("branch"), String(n)];
    const cls = `m${a.activeChildren ? " kids-on" : ""}`;
    if (foldable) {
      meta.push(
        h(
          "button",
          {
            type: "button",
            class: `toggle ${cls}`,
            title,
            "aria-label": title,
            "aria-expanded": String(!folded),
            onclick: (/** @type {Event} */ e) => {
              e.stopPropagation();
              prefs.folded[a.id] = !folded;
              savePrefs();
              render();
            },
          },
          content,
        ),
      );
    } else {
      meta.push(h("span", { class: cls, title }, content));
    }
  }
  if (a.pullRequests.length) {
    meta.push(h("span", { class: "m pr", title: a.pullRequests.map((pr) => `${pr.repository}#${pr.number}${pr.state ? ` (${pr.state})` : ""}`).join("\n") }, [icon("pr"), String(a.pullRequests.length)]));
  }
  if ((a.kind === "hijo" || a.kind === "subagente") && a.metrics.firstStartedAt) {
    const live = LIVE.has(a.status);
    const dur = durationOf(a);
    meta.push(
      h(
        "span",
        {
          class: "m dur",
          title: `Duración: ${fmtDur(dur)}${live ? " (sigue)" : ""} · trabajando ${fmtDur(busyOf(a))} · ${plural(a.metrics.runs, "run", "runs")}`,
          "data-dur-from": live ? a.metrics.firstStartedAt : undefined,
        },
        [icon("clock"), fmtDur(dur)],
      ),
    );
  }
  meta.push(h("span", { class: "m time", title: `Última actividad: ${fullDate(a.lastActivityAt)}`, "data-ago": a.lastActivityAt }, [ago(a.lastActivityAt)]));

  el.replaceChildren(
    h("span", { class: `k kind-${a.kind}${node?.role === "supervisor" ? " role-supervisor" : ""}`, title: kindTitle }, [icon(node?.role === "supervisor" ? "shield" : a.orphan ? "alert" : a.kind)]),
    h("h3", { class: "t", title: a.title }, breakable(shownTitle)),
    h("span", { class: "st" }, status),
    h("div", { class: "meta" }, meta),
    alerts.length ? h("div", { class: "alerts" }, alerts) : "",
  );
}

/** Lo que hace cambiar una tarjeta (sin la selección: va por clase). @param {Agent} a @param {...unknown} extra */
function cardKey(a, ...extra) {
  return JSON.stringify([a, getAgent(a.parentId)?.title, orgNode(a.id)?.role, stuckFor(a) > 0, prefs.archived, ...extra]);
}

/** Tarjeta vacía con sus eventos (clic y teclado abren el detalle). @param {string} id */
function cardShell(id) {
  const el = h("article", { tabindex: "0", role: "button", "data-id": id });
  el.addEventListener("click", () => select(id));
  el.addEventListener("keydown", (e) => {
    if (e.target !== el) return;
    if (e.key === "Enter" || e.key === " ") {
      e.preventDefault();
      select(id);
    }
  });
  return el;
}

/**
 * Coloca en `container` las tarjetas de `agents` reutilizando las de `cache` por id.
 * @param {HTMLElement} container @param {Agent[]} agents @param {Map<string, { card: HTMLElement, key: string }>} cache
 */
function placeCards(container, agents, cache) {
  const keep = new Set(agents.map((a) => a.id));
  for (const id of [...cache.keys()]) if (!keep.has(id)) cache.delete(id);
  placeChildren(
    container,
    agents.map((a) => {
      let c = cache.get(a.id);
      if (!c) {
        c = { card: cardShell(a.id), key: "" };
        cache.set(a.id, c);
      }
      const key = cardKey(a);
      if (c.key !== key) {
        fillCard(c.card, a, 0, false);
        c.key = key;
      }
      return c.card;
    }),
  );
}

// ---------- kanban ----------

const board = $("#board");
const boardEmpty = $("#board-empty");
/** @type {Map<Column, { col: HTMLElement, list: HTMLElement, count: HTMLElement, empty: HTMLElement }>} */
const columnEls = new Map();
/** Un grupo por agente: su tarjeta y el contenedor de sus hijos de la misma columna. @type {Map<string, { el: HTMLElement, card: HTMLElement, kids: HTMLElement }>} */
const groupEls = new Map();
/** @type {Map<string, string>} */
const cardKeys = new Map();
/** Orden recordado de las familias de cada columna, para que nada salte en vivo. @type {Map<Column, string[]>} */
const orderMemo = new Map();

function buildColumns() {
  for (const col of COLUMNS) {
    const count = h("span", { class: "count" }, ["0"]);
    const list = h("div", { class: "cards" });
    const empty = h("div", { class: "empty" }, ["Nada por aquí"]);
    const el = h("section", { class: "column", "data-col": col.id, "aria-label": col.title }, [
      h("header", { class: "col-head", title: col.title }, [h("h2", {}, [col.title]), count]),
      list,
      empty,
    ]);
    board.append(el);
    columnEls.set(col.id, { col: el, list, count, empty });
  }
}

/** @param {string} id */
function ensureGroup(id) {
  let g = groupEls.get(id);
  if (!g) {
    const card = cardShell(id);
    card.addEventListener("mouseenter", () => setHover(id));
    card.addEventListener("mouseleave", () => setHover(null));
    if (store.rendered) {
      card.classList.add("enter");
      setTimeout(() => card.classList.remove("enter"), 450);
    }
    const kids = h("div", { class: "kids" });
    g = { el: h("div", { class: "group", "data-id": id }, [card, kids]), card, kids };
    groupEls.set(id, g);
  }
  return g;
}

/**
 * Lo que te espera, arriba; el resto, por actividad más reciente. Las familias que ya estaban
 * en la columna conservan su sitio: solo entran arriba las que llegan nuevas.
 * @param {Column} col @param {Agent[]} roots @param {(a: Agent) => { waiting: boolean, last: string }} info
 */
function orderRoots(col, roots, info) {
  const pos = new Map((orderMemo.get(col) ?? []).map((id, i) => [id, i]));
  /** @param {Agent[]} list */
  const section = (list) => {
    const kept = list.filter((a) => pos.has(a.id)).sort((x, y) => (pos.get(x.id) ?? 0) - (pos.get(y.id) ?? 0));
    const fresh = list.filter((a) => !pos.has(a.id)).sort((x, y) => info(y).last.localeCompare(info(x).last) || x.id.localeCompare(y.id));
    return [...fresh, ...kept];
  };
  const out = [...section(roots.filter((r) => info(r).waiting)), ...section(roots.filter((r) => !info(r).waiting))];
  orderMemo.set(col, out.map((a) => a.id));
  return out;
}

function renderKanban() {
  const tabs = tabsMode();
  const base = [...store.agents.values()].filter(matches);
  const visible = base.filter(statOk);
  const filtering = !tabs && prefs.cols.length > 0;
  /** @type {Map<Column, Agent[]>} */
  const byCol = new Map(COLUMNS.map((c) => [c.id, []]));
  for (const a of visible) byCol.get(a.column)?.push(a);

  // Vacío del todo: sin datos, BD ilegible o filtros (la pestaña de móvil no cuenta: es su columna la que dice «nada»).
  const barFiltered = Boolean(prefs.text || prefs.project || prefs.provider || prefs.kind || prefs.active);
  const kind = emptyKind({ shown: tabs ? base.length : visible.length, total: store.agents.size, filtered: tabs ? barFiltered : hasFilters(prefs), conn: store.conn, source: store.source });
  setEmpty(boardEmpty, kind);
  board.hidden = kind !== null && kind !== "nada";

  // FLIP: posiciones antes del cambio.
  /** @type {Map<string, DOMRect>} */
  const before = new Map();
  for (const [id, g] of groupEls) {
    if (!g.card.isConnected) continue;
    const r = g.card.getBoundingClientRect();
    if (r.width) before.set(id, r);
  }

  const keep = new Set(visible.map((a) => a.id));
  for (const [id, g] of groupEls) {
    if (!keep.has(id)) {
      g.el.remove();
      groupEls.delete(id);
      cardKeys.delete(id);
    }
  }

  // En móvil, las columnas de la pestaña (la de «Problemas» puede abarcar Error y Trabajando).
  const tabCols = new Set(COLUMNS.filter((c) => (byCol.get(c.id)?.length ?? 0) > 0).map((c) => c.id));
  if (tabs && !tabCols.size) tabCols.add(STAT_BY_ID.get(prefs.tab)?.col ?? "trabajando");
  board.classList.toggle("multi", tabs && tabCols.size > 1);

  /** @type {HTMLElement[]} */
  const changed = [];
  for (const col of COLUMNS) {
    const items = /** @type {Agent[]} */ (byCol.get(col.id));
    const parts = /** @type {NonNullable<ReturnType<typeof columnEls.get>>} */ (columnEls.get(col.id));
    const inCol = new Map(items.map((a) => [a.id, a]));
    /** @param {Agent} a */
    const kidsOf = (a) =>
      /** @type {Agent[]} */ (a.childIds.map((id) => inCol.get(id)).filter(Boolean)).sort((x, y) => x.createdAt.localeCompare(y.createdAt) || x.id.localeCompare(y.id));

    /** @type {Map<string, { waiting: boolean, last: string }>} */
    const infoMemo = new Map();
    /** @param {Agent} a @returns {{ waiting: boolean, last: string }} */
    const info = (a) => {
      const cached = infoMemo.get(a.id);
      if (cached) return cached;
      const out = { waiting: waitsPablo(a), last: a.lastActivityAt };
      infoMemo.set(a.id, out);
      for (const k of kidsOf(a)) {
        const ki = info(k);
        out.waiting ||= ki.waiting;
        if (ki.last > out.last) out.last = ki.last;
      }
      return out;
    };

    const placed = new Set();
    /** @param {Agent} a @returns {HTMLElement} */
    const placeTree = (a) => {
      placed.add(a.id);
      const g = ensureGroup(a.id);
      const kids = kidsOf(a).filter((k) => !placed.has(k.id));
      for (const k of kids) placed.add(k.id);
      const folded = kids.length > 0 && isFolded(a, col.id);
      g.el.classList.toggle("collapsed", folded);
      const key = cardKey(a, kids.length, folded);
      if (cardKeys.get(a.id) !== key) {
        const had = cardKeys.has(a.id);
        fillCard(g.card, a, kids.length, folded);
        cardKeys.set(a.id, key);
        if (had) changed.push(g.card);
      }
      placeChildren(g.kids, kids.map((k) => placeTree(k)));
      return g.el;
    };

    let roots = items.filter((a) => !a.parentId || !inCol.has(a.parentId));
    const rootEls = orderRoots(col.id, roots, info).map((r) => placeTree(r));
    // Ciclos o restos raros: lo que no se colocó entra como raíz.
    roots = items.filter((a) => !placed.has(a.id));
    for (const r of roots) if (!placed.has(r.id)) rootEls.push(placeTree(r));
    placeChildren(parts.list, rootEls);

    const n = items.length;
    parts.count.textContent = String(n);
    parts.empty.hidden = n > 0;
    parts.empty.textContent = tabs ? `Nada en «${STAT_BY_ID.get(prefs.tab)?.title ?? col.title}» ahora` : "Nada por aquí";
    parts.col.classList.toggle("has-items", n > 0);
    parts.col.classList.toggle("is-empty", n === 0 && !tabs);
    parts.col.classList.toggle("current", tabs && tabCols.has(col.id));
    parts.col.hidden = filtering && n === 0;
  }

  // FLIP: anima lo que cambió de sitio.
  if (!mqReduce.matches && !document.hidden) {
    for (const [id, g] of groupEls) {
      const old = before.get(id);
      if (!old) continue;
      const now = g.card.getBoundingClientRect();
      if (!now.width) continue;
      const dx = old.left - now.left;
      const dy = old.top - now.top;
      if (Math.abs(dx) > 1 || Math.abs(dy) > 1) {
        g.card.animate([{ transform: `translate(${dx}px, ${dy}px)` }, { transform: "none" }], {
          duration: Math.abs(dx) > 1 ? 550 : 320,
          easing: "cubic-bezier(0.2, 0.8, 0.2, 1)",
        });
      }
    }
  }
  for (const el of changed) {
    if (el.dataset.col === "trabajando") continue;
    el.classList.remove("flash");
    void el.offsetWidth;
    el.classList.add("flash");
  }
  applyFocus();
  updateBoardEdges();
}

/** Desvanece el borde del kanban por el lado en el que hay más columnas. */
function updateBoardEdges() {
  const max = board.scrollWidth - board.clientWidth;
  board.classList.toggle("edge-left", max > 2 && board.scrollLeft > 2);
  board.classList.toggle("edge-right", max > 2 && board.scrollLeft < max - 2);
}

// ---------- resaltado de familia y selección ----------

/** @param {string | null} id */
function setHover(id) {
  if (!mqHover.matches) id = null;
  if (store.hover === id) return;
  store.hover = id;
  applyFocus();
}

function applyFocus() {
  const fam = store.hover ? family(store.hover) : null;
  board.classList.toggle("focusing", fam !== null);
  for (const [id, g] of groupEls) g.card.classList.toggle("fam", fam?.has(id) ?? false);
}

/** La selección va por clase: no obliga a rehacer fichas ni tarjetas. */
function applySelected() {
  const id = store.selected;
  for (const [gid, g] of groupEls) g.card.classList.toggle("selected", gid === id);
  for (const el of orgEl.querySelectorAll(".lane[data-id], .qrow[data-id], .card[data-id]")) el.classList.toggle("selected", /** @type {HTMLElement} */ (el).dataset.id === id);
  for (const el of todayEl.querySelectorAll(".ev[data-id], .pend[data-id]")) el.classList.toggle("selected", /** @type {HTMLElement} */ (el).dataset.id === id);
}

/** Elemento de la vista actual que representa a un agente (para devolverle el foco o enseñarlo). @param {string} id @param {boolean} [container] */
function viewElement(id, container = false) {
  if (store.view === "kanban") return groupEls.get(id)?.card ?? null;
  if (store.view === "mapa") {
    const lane = lanes.get(id);
    if (lane) return container ? lane.el : lane.head;
    return qrows.get(id)?.el ?? mapCards.get(id)?.card ?? null;
  }
  const row = todayEl.querySelector(`[data-id="${CSS.escape(id)}"]`);
  return row instanceof HTMLElement ? (container ? row : (row.querySelector("button") ?? row)) : null;
}

// ---------- mapa de orquestadores ----------

const orgEl = $("#org");
/** Más de 48 h sin actividad en toda la familia y sin nada vivo: «parado». */
const STALE_MS = 48 * 3600 * 1000;
/** Hijos directos que se ven en cada ficha antes de «Ver más». */
const LANE_KIDS = 4;
/** Fichas con «Ver más» desplegado. @type {Set<string>} */
const lanesOpen = new Set();

/** @type {Record<string, string>} */
const ROLE_TEXT = {
  general: "Altas de proyectos y orquestadores",
  supervisor: "Audita a diario a los orquestadores",
  orquestador: "",
};

/** @type {Record<string, string>} */
const WARN_ICON = {
  map_unreadable: "alert",
  map_missing: "alert",
  map_archived: "archive",
  not_in_map: "map",
  scope_mismatch: "edit",
  duplicate_scope: "alert",
  no_state_file: "info",
  orphan: "branch",
};

/** @param {string} id */
function orgNode(id) {
  return store.org?.nodes.find((n) => n.threadId === id);
}

/** @param {string} id */
function warningsFor(id) {
  return (store.org?.warnings ?? []).filter((w) => w.threadId === id);
}

/** @param {string} id */
function scheduledFor(id) {
  // Las de «una vez» ya ejecutadas no se enseñan en la ficha (sí en el detalle).
  return (store.org?.scheduled ?? []).filter((t) => t.threadId === id && t.enabled && (t.nextRunAt || t.schedule !== "una vez"));
}

/** Descendientes de un thread sin entrar en otros orquestadores. @param {Agent} a @param {Set<string>} stop */
function descendants(a, stop) {
  /** @type {Agent[]} */
  const out = [];
  const seen = new Set([a.id]);
  const stack = [...a.childIds];
  while (stack.length) {
    const id = /** @type {string} */ (stack.pop());
    if (seen.has(id) || stop.has(id)) continue;
    seen.add(id);
    const k = store.agents.get(id);
    if (!k) continue;
    out.push(k);
    stack.push(...k.childIds);
  }
  return out;
}

/** Orden dentro de una ficha: te espera, problemas, espera a su orquestador, vivo y lo más nuevo (por creación: no salta). @param {Agent} x @param {Agent} y */
function laneOrder(x, y) {
  return kidRank(statKey(x), isActive(x)) - kidRank(statKey(y), isActive(y)) || y.createdAt.localeCompare(x.createdAt) || x.id.localeCompare(y.id);
}

/**
 * Resumen de los hijos al estilo de los orquestadores: «2 trabajando · 1 hecho».
 * @param {Agent[]} kids hijos no archivados
 */
function kidsSummary(kids) {
  const n = { espera: 0, esperaOrq: 0, error: 0, atasco: 0, bucle: 0, trabajando: 0, cola: 0, pausa: 0, hecho: 0 };
  for (const k of kids) {
    const s = statKey(k);
    if (s === "esperandote") n.espera += 1;
    else if (s === "esperaorq") n.esperaOrq += 1;
    else if (s === "problemas") {
      if (k.column === "error") n.error += 1;
      else if (stuckFor(k)) n.atasco += 1;
      else n.bucle += 1;
    } else if (s === "trabajando") n.trabajando += 1;
    else if (s === "cola") n.cola += 1;
    else if (s === "pausa") n.pausa += 1;
    else n.hecho += 1;
  }
  const parts = [];
  if (n.espera) parts.push(n.espera === 1 ? "1 te espera" : `${n.espera} te esperan`);
  if (n.error) parts.push(`${n.error} con error`);
  if (n.atasco) parts.push(plural(n.atasco, "atascado", "atascados"));
  if (n.bucle) parts.push(`${n.bucle} en posible bucle`);
  if (n.esperaOrq) parts.push(n.esperaOrq === 1 ? "1 espera al orquestador" : `${n.esperaOrq} esperan al orquestador`);
  if (n.trabajando) parts.push(`${n.trabajando} trabajando`);
  if (n.cola) parts.push(`${n.cola} en cola`);
  if (n.pausa) parts.push(`${n.pausa} en pausa`);
  if (n.hecho) parts.push(plural(n.hecho, "hecho", "hechos"));
  const bar = /** @type {[string, number][]} */ ([
    ["esperandote", n.espera],
    ["error", n.error + n.atasco + n.bucle],
    ["esperaorq", n.esperaOrq],
    ["trabajando", n.trabajando],
    ["cola", n.cola],
    ["pausa", n.pausa],
    ["hecho", n.hecho],
  ]).filter(([, v]) => v > 0);
  return { text: parts.join(" · "), bar, total: kids.length };
}

/** Ámbito con el tramo padre atenuado: «marca/» + «web». @param {string} scope */
function scopeName(scope) {
  const i = scope.lastIndexOf("/");
  return i > 0 ? [h("span", { class: "pre" }, [scope.slice(0, i + 1)]), h("b", {}, [scope.slice(i + 1)])] : [h("b", {}, [scope])];
}

/** Tarjetas del mapa, una por agente, reutilizadas entre refrescos. @type {Map<string, { el: HTMLElement, card: HTMLElement, kids: HTMLElement, key: string }>} */
const mapCards = new Map();

/**
 * Árbol de hijos de una ficha (tarjetas compactas anidadas), con nodos reutilizados por id.
 * @param {Agent} a @param {(k: Agent) => boolean} show @param {Set<string>} stop @param {number} depth @param {string} scope
 * @param {Set<string>} used ids colocados en este repintado
 * @returns {HTMLElement}
 */
function mapTree(a, show, stop, depth, scope, used) {
  used.add(a.id);
  let g = mapCards.get(a.id);
  if (!g) {
    const card = cardShell(a.id);
    const kids = h("div", { class: "kids" });
    g = { el: h("div", { class: "group" }, [card, kids]), card, kids, key: "" };
    mapCards.set(a.id, g);
  }
  const key = cardKey(a, scope);
  if (g.key !== key) {
    fillCard(g.card, a, 0, false, scope);
    g.key = key;
  }
  const kids = depth < 6 ? /** @type {Agent[]} */ (a.childIds.map((id) => store.agents.get(id)).filter((k) => k && !stop.has(k.id) && !used.has(k.id) && show(k))).sort(laneOrder) : [];
  placeChildren(
    g.kids,
    kids.map((k) => mapTree(k, show, stop, depth + 1, scope, used)),
  );
  return g.el;
}

/**
 * @typedef {{ el: HTMLElement, head: HTMLElement, alerts: HTMLElement, sub: HTMLElement, sum: HTMLElement, kids: HTMLElement, more: HTMLElement, sig: Record<string, string> }} Lane
 */

/** Fichas completas, persistentes por id. @type {Map<string, Lane>} */
const lanes = new Map();

/** @param {string} id @param {boolean} [loose] para «Sin orquestador» (cabecera sin detalle) */
function ensureLane(id, loose = false) {
  let l = lanes.get(id);
  if (l) return l;
  const head = loose ? h("div", { class: "lane-head static" }) : h("button", { type: "button", class: "lane-head", onclick: () => select(id) });
  const alerts = h("div", { class: "lane-alerts" });
  const sub = h("div", { class: "lane-sub" });
  const sum = h("div", { class: "lane-sum" });
  const kids = h("div", { class: "lane-kids" });
  const more = h("button", {
    type: "button",
    class: "lane-more",
    hidden: true,
    onclick: () => {
      if (lanesOpen.has(id)) lanesOpen.delete(id);
      else lanesOpen.add(id);
      render();
    },
  });
  const el = h("section", { class: "lane", "data-id": loose ? undefined : id }, [head, alerts, sub, sum, kids, more]);
  l = { el, head, alerts, sub, sum, kids, more, sig: {} };
  lanes.set(id, l);
  return l;
}

/** Rellena una parte de una ficha solo si cambió lo que pinta. @param {Lane} l @param {string} key @param {string} sig @param {() => void} fill */
function fillPart(l, key, sig, fill) {
  if (l.sig[key] === sig) return;
  l.sig[key] = sig;
  fill();
}

/** Última actividad de un conjunto de agentes. @param {Agent[]} list */
function lastOf(list) {
  return dataAsOf(list) ?? "";
}

/**
 * Datos de una ficha: lo que cuenta para su grupo, sus insignias y su resumen.
 * @param {Agent} a @param {Agent[]} all descendientes
 */
function laneFacts(a, all) {
  const live = all.filter((k) => !k.archived);
  // Los archivados los cuenta el servidor: el navegador solo los tiene con «Ver archivados».
  const archivedN = a.archivedBelow ?? all.length - live.length;
  const fam = [a, ...live];
  const stats = fam.map(statKey);
  const active = fam.some(isActive);
  const last = lastOf([a, ...all]);
  return {
    live,
    archivedN,
    fam,
    stats,
    active,
    last,
    stale: !active && Date.now() - Date.parse(last) > STALE_MS,
    group: laneGroup(stats, active),
  };
}

/**
 * Pinta (o actualiza) una ficha completa: cabecera con insignias, líneas de lo que pide atención,
 * proyecto y modelo, resumen de hijos y sus tarjetas.
 * @param {Lane} l @param {Agent} a @param {OrgNode} node @param {Agent[]} roots hijos directos a enseñar
 * @param {ReturnType<typeof laneFacts>} f @param {(k: Agent) => boolean} show @param {Set<string>} stop @param {Set<string>} used
 */
function updateLane(l, a, node, roots, f, show, stop, used) {
  const role = node.role;
  const scope = role === "supervisor" ? "" : node.scope;
  const waiting = f.stats.filter((s) => s === "esperandote").length;
  const waitingOrq = f.stats.filter((s) => s === "esperaorq").length;
  const errors = f.fam.filter((k) => k.column === "error").length;
  const troubled = f.fam.map((k) => ({ k, t: troubleOf(k) })).filter((x) => x.t.stuck || x.t.loop);
  const warns = warningsFor(a.id);
  const tasks = scheduledFor(a.id);
  const open = lanesOpen.has(a.id);
  const shownRoots = roots.slice(0, open ? roots.length : LANE_KIDS);
  const hidden = roots.length - shownRoots.length;

  l.el.className = ["lane", `role-${role}`, waiting ? "is-waiting" : "", errors || troubled.length ? "has-problem" : "", f.active ? "is-live" : "", f.stale ? "is-stale" : "", a.archived ? "archived" : ""].filter(Boolean).join(" ");
  l.el.dataset.col = a.column;
  l.el.setAttribute("aria-label", a.title);

  fillPart(l, "head", JSON.stringify([a.title, a.kind, role, node.scope, waiting, waitingOrq, errors, troubled.map((x) => [x.k.id, x.k.title, x.t.stuck > 0, x.t.loop?.label]), warns, a.column, f.stale, f.last, f.active]), () => {
    l.head.title = `${a.title} · abrir detalle`;
    const st = [];
    if (waiting) st.push(h("span", { class: "badge wait", title: `${waiting} ${waiting === 1 ? "cosa te espera" : "cosas te esperan"}` }, [icon("bell"), String(waiting), sr(waiting === 1 ? " te espera" : " te esperan")]));
    if (errors) st.push(h("span", { class: "badge err", title: `${plural(errors, "thread con error", "threads con error")} en la familia` }, [icon("alert"), String(errors), sr(" con error")]));
    if (troubled.length) {
      const lines = troubled.map(({ k, t }) => `«${k.title}»: ${[t.stuck ? `atascado, ${t.stuckText}` : "", t.loopText].filter(Boolean).join(" · ")}`);
      st.push(h("span", { class: "badge trouble", title: lines.join("\n") }, [icon(troubled.some((x) => x.t.loop) ? "loop" : "hourglass"), String(troubled.length), sr(" atascados o en bucle")]));
    }
    if (waitingOrq) st.push(h("span", { class: "badge wait-orq", title: `${waitingOrq === 1 ? "1 hijo espera" : `${waitingOrq} hijos esperan`} a que el orquestador les conteste` }, [icon("bell"), String(waitingOrq), sr(" esperan al orquestador")]));
    if (!waiting && !errors && !troubled.length && (a.column === "trabajando" || a.column === "cola")) st.push(h("span", { class: "live-dot", title: STATUS_LABEL[a.status] ?? a.status }));
    if (warns.length) st.push(h("span", { class: "badge info", title: warns.map((w) => w.text).join("\n") }, [icon("info"), sr(" avisos de configuración")]));
    const timeTitle = `Última actividad de la familia: ${fullDate(f.last)}`;
    l.head.replaceChildren(
      h("span", { class: `k kind-${a.kind}${role === "supervisor" ? " role-supervisor" : ""}` }, [icon(role === "supervisor" ? "shield" : a.kind)]),
      h("span", { class: "lane-name" }, scopeName(role === "supervisor" ? "Supervisor" : node.scope)),
      h("span", { class: "st" }, st),
      f.stale ? h("span", { class: "m stale", title: timeTitle, "data-ago": f.last, "data-prefix": "parado " }, [`parado ${ago(f.last)}`]) : h("span", { class: "m time", title: timeTitle, "data-ago": f.last }, [ago(f.last)]),
    );
  });

  // Lo que le pasa al propio orquestador (te espera, falló, atascado), visible sin ratón.
  const own = troubleOf(a);
  fillPart(l, "alerts", JSON.stringify([a.waitingOnUser, a.column, a.lastError, a.status, own.stuck > 0, own.loop, own.stuck ? a.now?.text : "", a.liveActivityAt]), () => {
    l.alerts.replaceChildren(...alertLines(a, own));
  });

  const famTokens = a.metrics.familyTokens ?? a.metrics.tokens;
  fillPart(l, "sub", JSON.stringify([role, a.projectId, a.projectTitle, node.scope, a.workspaceRoot, a.provider, a.model, famTokens, tasks, f.live.length + f.archivedN]), () => {
    const sub = [];
    if (ROLE_TEXT[role]) sub.push(h("span", { class: "role" }, [ROLE_TEXT[role]]));
    if (!projectRedundant(a.projectTitle, scope)) sub.push(h("span", { class: "proj", title: a.workspaceRoot ?? a.projectTitle }, [h("span", { class: "pdot", style: { "--proj": projectColor(a.projectId) } }), projectName(a.projectTitle)]));
    sub.push(providerChip(a));
    if (famTokens && tokenTotal(famTokens)) {
      const what = a.metrics.familyTokens ? `Tokens de la familia (${plural(f.live.length + f.archivedN + 1, "thread", "threads")})` : "Tokens";
      sub.push(h("span", { class: "tok", title: `${what}: ${tokensText(famTokens)}` }, [icon("coins"), fmtTokens(famTokens)]));
    }
    for (const t of tasks) sub.push(h("span", { class: "chip plain", title: `Tarea programada «${t.title}»${t.nextRunAt ? ` · próxima ${fullDate(t.nextRunAt)}` : ""}` }, [icon("calendar"), t.schedule || "programada"]));
    l.sub.replaceChildren(...sub);
  });

  const sum = kidsSummary(f.live);
  fillPart(l, "sum", JSON.stringify([sum, f.archivedN, Boolean(a.waitingOnUser)]), () => {
    l.sum.className = sum.total ? "lane-sum" : "lane-sum empty-sum";
    l.sum.title = sum.text;
    if (sum.total) {
      l.sum.replaceChildren(
        h(
          "div",
          { class: "sumbar", "aria-hidden": "true" },
          sum.bar.map(([col, v]) => h("span", { "data-col": col, style: { flex: String(v) } })),
        ),
        h("span", { class: "txt" }, [sum.text]),
        f.archivedN ? h("span", { class: "arch", title: "Hijos archivados (ocultos)" }, [icon("archive"), String(f.archivedN), sr(" archivados")]) : "",
      );
    } else {
      l.sum.replaceChildren(f.archivedN ? `Sin hijos vivos · ${plural(f.archivedN, "archivado", "archivados")}` : "Sin hijos");
    }
  });

  placeChildren(
    l.kids,
    shownRoots.map((k) => mapTree(k, show, stop, 0, scope, used)),
  );
  const moreShown = hidden > 0 || (open && roots.length > LANE_KIDS);
  l.more.hidden = !moreShown;
  const moreText = open ? "Ver menos" : `Ver ${hidden} más`;
  if (moreShown && l.more.textContent !== moreText) l.more.textContent = moreText;
}

/** Filas compactas de los quietos, persistentes por id. @type {Map<string, { el: HTMLElement, sig: string }>} */
const qrows = new Map();

/** Una línea: nombre · última actividad · archivados. Clic abre el detalle. @param {Agent} a @param {OrgNode} node @param {ReturnType<typeof laneFacts>} f */
function updateQrow(a, node, f) {
  let q = qrows.get(a.id);
  if (!q) {
    const id = a.id;
    q = { el: h("button", { type: "button", class: "qrow", "data-id": id, onclick: () => select(id) }), sig: "" };
    qrows.set(a.id, q);
  }
  const warns = warningsFor(a.id);
  const sig = JSON.stringify([a.title, a.kind, node.role, node.scope, f.last, f.stale, f.archivedN, warns.length, a.archived]);
  if (q.sig === sig) return q.el;
  q.sig = sig;
  const role = node.role;
  q.el.className = `qrow role-${role}${a.archived ? " archived" : ""}`;
  q.el.title = `${a.title}${ROLE_TEXT[role] ? ` (${ROLE_TEXT[role].toLowerCase()})` : ""} · última actividad ${fullDate(f.last)} · abrir detalle`;
  q.el.replaceChildren(
    h("span", { class: `k kind-${a.kind}${role === "supervisor" ? " role-supervisor" : ""}` }, [icon(role === "supervisor" ? "shield" : a.kind)]),
    h("span", { class: "q-name" }, scopeName(role === "supervisor" ? "Supervisor" : node.scope)),
    h("span", { class: "q-time", "data-ago": f.last, "data-prefix": f.stale ? "parado " : undefined }, [`${f.stale ? "parado " : ""}${ago(f.last)}`]),
    f.archivedN ? h("span", { class: "q-sep", "aria-hidden": "true" }, ["·"]) : "",
    f.archivedN ? h("span", { class: "q-arch", title: "Hijos archivados" }, [icon("archive"), String(f.archivedN), sr(" archivados")]) : "",
    warns.length ? h("span", { class: "badge info", title: warns.map((w) => w.text).join("\n") }, [icon("info"), sr(" avisos de configuración")]) : "",
  );
  return q.el;
}

/** @type {Record<string, string>} */
const ENV_STATE = { ok: "Enlazado", error: "Con error", caducado: "Caducado", aislado: "Aislado", "sin-contacto": "Sin contacto reciente" };

/**
 * Entornos enlazados de T3 (VPS u otros Mac). Solo lo que guarda la BD local: sus threads viven
 * en ese entorno y el panel no se conecta a él.
 * @param {import("../src/data/types.ts").LinkedEnvironment[]} envs
 */
function envSection(envs) {
  return h("section", { class: "envs" }, [
    h("h2", { class: "org-title" }, [
      `Entornos enlazados · ${envs.length}`,
      h("span", { class: "org-meta" }, [h("span", { class: "off", title: "El panel solo lee la BD de este Mac y no se conecta a otros entornos (haría falta el secreto del enlace)." }, ["sus threads no se ven desde este Mac"])]),
    ]),
    h(
      "div",
      { class: "env-grid" },
      envs.map((e) =>
        h("div", { class: `env state-${e.state}` }, [
          h("div", { class: "env-head" }, [icon("globe"), h("b", {}, [e.label]), h("span", { class: "chip plain env-state" }, [ENV_STATE[e.state] ?? e.state])]),
          h("div", { class: "env-sub" }, [
            [e.access ? `Acceso: ${e.access}` : "", e.lastReachedAt ? `Último contacto: ${hace(e.lastReachedAt)}` : "Nunca contactado", e.expiresAt ? `Caduca: ${clock(e.expiresAt)}` : ""].filter(Boolean).join(" · "),
          ]),
          e.lastError ? h("div", { class: "env-err" }, [e.lastError]) : null,
        ]),
      ),
    ),
  ]);
}

/** Un grupo del mapa: título con su cuenta y su rejilla. @param {string} id @param {string} title @param {string} gridClass */
function makeGroup(id, title, gridClass) {
  const count = h("span", { class: "org-count" });
  const grid = h("div", { class: gridClass });
  const extra = h("div", { class: "org-grid org-extra" });
  const el = h("section", { class: `org-group g-${id}`, "aria-label": title }, [h("h2", { class: "org-title" }, [h("span", {}, [title]), count]), grid, extra]);
  return { el, count, grid, extra };
}

/** «Te esperan» y «Trabajando» comparten fila si caben (a 2560 px no quedan huecos a la derecha). */
const orgLive = h("div", { class: "org-live" });

/** Contenedores del mapa: se crean una vez y se reutilizan. */
const orgParts = {
  atencion: makeGroup("atencion", "Te esperan o tienen problemas", "org-grid"),
  trabajando: makeGroup("trabajando", "Trabajando", "org-grid"),
  quietos: makeGroup("quietos", "Quietos", "org-quiet"),
  empty: h("div", { class: "org-empty" }),
  info: /** @type {HTMLDetailsElement} */ (h("details", { class: "org-info" })),
  infoSig: "",
  envs: /** @type {{ el: HTMLElement, sig: string } | null} */ (null),
  foot: h("p", { class: "org-foot" }),
  footSig: "",
};
orgParts.info.open = prefs.infoOpen;
orgParts.info.addEventListener("toggle", () => {
  if (prefs.infoOpen === orgParts.info.open) return;
  prefs.infoOpen = orgParts.info.open;
  savePrefs();
});

function renderOrg() {
  const org = store.org;
  const nodes = (org?.nodes ?? []).filter((n) => store.agents.has(n.threadId)).sort((x, y) => x.order - y.order);
  const stop = new Set(nodes.map((n) => n.threadId));
  const show = (/** @type {Agent} */ k) => (prefs.archived || !k.archived) && matches(k) && statOk(k);
  const textOk = (/** @type {Agent} */ a) => {
    if (!prefs.text) return true;
    const hay = [a.title, projectName(a.projectTitle), a.model].join(" ").toLowerCase();
    return prefs.text.toLowerCase().split(/\s+/).every((/** @type {string} */ w) => hay.includes(w));
  };
  /** @type {Set<string>} */
  const used = new Set();
  /** @type {Set<string>} */
  const usedLanes = new Set();
  /** @type {Set<string>} */
  const usedRows = new Set();
  /** @type {Record<"atencion" | "trabajando" | "quietos", HTMLElement[]>} */
  const groups = { atencion: [], trabajando: [], quietos: [] };
  /** @type {Record<"atencion" | "trabajando" | "quietos", HTMLElement[]>} */
  const extras = { atencion: [], trabajando: [], quietos: [] };

  // Una pasada por orden del mapa: cada ficha va al grupo de su urgencia y, dentro, en ese orden.
  for (const node of nodes) {
    const a = /** @type {Agent} */ (store.agents.get(node.threadId));
    if (a.archived && !prefs.archived) continue;
    const all = descendants(a, stop);
    const roots = /** @type {Agent[]} */ (a.childIds.map((id) => store.agents.get(id)).filter((k) => k && !stop.has(k.id)))
      .filter((k) => show(k) || descendants(k, stop).some(show))
      .sort(laneOrder);
    const anyKid = roots.length > 0;
    if (prefs.project && a.projectId !== prefs.project && !anyKid) continue;
    if (prefs.text && !textOk(a) && !anyKid) continue;
    if (prefs.active && !isActive(a) && !anyKid) continue;
    // Filtro de contadores: fuera si ni el orquestador ni ninguno de sus hijos lo cumple.
    if (prefs.cols.length && !statOk(a) && !anyKid) continue;
    const f = laneFacts(a, all);
    if (f.group === "quietos") {
      usedRows.add(a.id);
      groups.quietos.push(updateQrow(a, node, f));
    } else {
      const l = ensureLane(a.id);
      usedLanes.add(a.id);
      updateLane(l, a, node, roots, f, show, stop, used);
      groups[f.group].push(l.el);
    }
  }

  // Threads de nivel superior que no cuelgan de ningún orquestador.
  const loose = /** @type {Agent[]} */ ([...store.agents.values()].filter((a) => !a.parentId && !stop.has(a.id) && (show(a) || descendants(a, stop).some(show)))).sort(laneOrder);
  if (loose.length) {
    const fam = loose.flatMap((a) => [a, ...descendants(a, stop).filter((k) => !k.archived)]);
    const stats = fam.map(statKey);
    const g = laneGroup(stats, fam.some(isActive));
    const l = ensureLane("__sueltos", true);
    usedLanes.add("__sueltos");
    l.el.className = `lane role-sueltos${stats.includes("esperandote") ? " is-waiting" : ""}${stats.includes("problemas") ? " has-problem" : ""}`;
    fillPart(l, "head", String(loose.length), () =>
      l.head.replaceChildren(h("span", { class: "k kind-principal" }, [icon("principal")]), h("span", { class: "lane-name" }, [h("b", {}, ["Sin orquestador"])]), h("span", { class: "m time" }, [String(loose.length)])),
    );
    placeChildren(
      l.kids,
      loose.map((k) => mapTree(k, show, stop, 0, "", used)),
    );
    (g === "quietos" ? extras.quietos : groups[g]).push(l.el);
  }

  /** @type {HTMLElement[]} */
  const parts = [];
  /** @type {HTMLElement[]} */
  const liveGroups = [];
  let shown = 0;
  for (const key of /** @type {const} */ (["atencion", "trabajando", "quietos"])) {
    const g = orgParts[key];
    const n = groups[key].length + extras[key].length;
    shown += n;
    placeChildren(g.grid, groups[key]);
    placeChildren(g.extra, extras[key]);
    const countText = String(groups[key].length);
    if (g.count.textContent !== countText) g.count.textContent = countText;
    // Peso del grupo en la fila compartida: cuántas fichas lleva.
    if (g.el.style.getPropertyValue("--n") !== String(n)) g.el.style.setProperty("--n", String(Math.max(1, n)));
    if (!n) continue;
    if (key === "quietos") parts.push(g.el);
    else liveGroups.push(g.el);
  }
  placeChildren(orgLive, liveGroups);
  if (liveGroups.length) parts.unshift(orgLive);

  const kind = emptyKind({ shown, total: store.agents.size, filtered: hasFilters(prefs), conn: store.conn, source: store.source });
  setEmpty(orgParts.empty, kind, "Ningún orquestador con estos filtros");
  if (kind) parts.push(orgParts.empty);

  // Avisos de configuración: informativos, plegados por defecto y debajo de las fichas.
  const warns = org?.warnings ?? [];
  if (warns.length) {
    const sig = JSON.stringify(warns);
    if (orgParts.infoSig !== sig) {
      orgParts.infoSig = sig;
      orgParts.info.replaceChildren(
        h("summary", {}, [icon("info"), `${warns.length} ${warns.length === 1 ? "aviso" : "avisos"} de configuración`, icon("chevron", "ico chev")]),
        h(
          "ul",
          {},
          warns.map((w) =>
            h("li", {}, [
              w.threadId
                ? h("button", { type: "button", onclick: () => select(/** @type {string} */ (w.threadId)) }, [icon(WARN_ICON[w.kind] ?? "info"), w.text])
                : h("span", {}, [icon(WARN_ICON[w.kind] ?? "info"), w.text]),
            ]),
          ),
        ),
      );
    }
    parts.push(orgParts.info);
  }

  const envs = org?.environments ?? [];
  if (envs.length) {
    const sig = JSON.stringify([envs, Math.floor(Date.now() / 60000)]);
    if (orgParts.envs?.sig !== sig) orgParts.envs = { el: envSection(envs), sig };
    parts.push(orgParts.envs.el);
  }

  if (store.archivedTotal && !prefs.archived) {
    const sig = String(store.archivedTotal);
    if (orgParts.footSig !== sig) {
      orgParts.footSig = sig;
      orgParts.foot.replaceChildren(
        h(
          "button",
          {
            type: "button",
            class: "btn",
            onclick: () => {
              prefs.archived = true;
              savePrefs();
              syncControls();
              reconnect();
              render();
            },
          },
          [icon("archive"), `${store.archivedTotal} archivados ocultos · mostrar`],
        ),
      );
    }
    parts.push(orgParts.foot);
  }
  placeChildren(orgEl, parts);

  for (const id of [...lanes.keys()]) if (!usedLanes.has(id)) lanes.delete(id);
  for (const id of [...qrows.keys()]) if (!usedRows.has(id)) qrows.delete(id);
  for (const id of [...mapCards.keys()]) if (!used.has(id)) mapCards.delete(id);
}

// ---------- vacíos ----------

/**
 * Rellena un bloque de vacío según el motivo (o lo oculta). Con filtros, botón «Quitar filtros».
 * @param {HTMLElement} el @param {ReturnType<typeof emptyKind>} kind @param {string} [filteredText]
 */
function setEmpty(el, kind, filteredText = "Nada con estos filtros") {
  const sig = JSON.stringify([kind, filteredText, kind === "bd" ? store.source?.error : ""]);
  el.hidden = kind === null || (el === boardEmpty && kind === "nada");
  if (el.dataset.sig === sig) return;
  el.dataset.sig = sig;
  if (!kind) {
    el.replaceChildren();
    return;
  }
  /** @type {Record<string, [string, string]>} */
  const texts = {
    conectando: ["Conectando con el panel…", ""],
    bd: ["No se puede leer la base de datos de T3", `${store.source?.error ?? "Error desconocido"}. Se reintenta solo.`],
    "sin-datos": ["Sin datos todavía", "T3 no tiene threads sin archivar."],
    filtros: [filteredText, "Los filtros de arriba lo ocultan todo."],
    nada: ["Nada que enseñar", "Todo lo que hay está archivado."],
  };
  const [title, sub] = texts[kind];
  el.replaceChildren(
    h("div", { class: `empty-state k-${kind}`, role: "status" }, [
      h("p", { class: "es-t" }, [title]),
      sub ? h("p", { class: "es-s" }, [sub]) : "",
      kind === "filtros" ? h("button", { type: "button", class: "btn", onclick: clearFilters }, [icon("close"), "Quitar filtros"]) : "",
    ]),
  );
}

/** Quita búsqueda, proyecto, proveedor, tipo, «solo activos», contadores y filtros de «Hoy». */
function clearFilters() {
  prefs.text = "";
  /** @type {HTMLInputElement} */ ($("#f-text")).value = "";
  prefs.project = "";
  prefs.provider = "";
  prefs.kind = "";
  prefs.active = false;
  prefs.cols = [];
  prefs.todayKinds = [];
  orderMemo.clear();
  savePrefs();
  syncControls();
  render();
  $("#main").focus({ preventScroll: true });
}

// ---------- hoy ----------

const todayEl = $("#today");
const todayState = {
  /** @type {Today | null} */
  data: null,
  loading: false,
  error: "",
  timer: 0,
  sig: "",
};

async function loadToday() {
  if (todayState.loading) return;
  todayState.loading = true;
  try {
    const res = await fetch("/api/today");
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    todayState.data = /** @type {Today} */ (await res.json());
    for (const a of todayState.data.extra ?? []) if (!store.agents.has(a.id)) store.extra.set(a.id, a);
    todayState.error = "";
  } catch (error) {
    todayState.error = `No se pudo cargar «Hoy» (${error instanceof Error ? error.message : String(error)}). Se reintentará.`;
  } finally {
    todayState.loading = false;
    render();
  }
}

/** Refresco agrupado: como mucho uno cada 3 s mientras llegan cambios. */
function scheduleToday() {
  if (todayState.timer) return;
  todayState.timer = window.setTimeout(() => {
    todayState.timer = 0;
    void loadToday();
  }, 3000);
}

/** @type {{ id: string, label: string, icon: string, col: string }[]} */
const TODAY_KINDS = [
  { id: "start", label: "arrancaron", icon: "play", col: "trabajando" },
  { id: "done", label: "terminaron", icon: "check", col: "hecho" },
  { id: "fail", label: "fallaron", icon: "alert", col: "error" },
  { id: "waitPablo", label: "te esperaron", icon: "bell", col: "esperandote" },
  { id: "waitOrq", label: "esperaron a su orquestador", icon: "bell", col: "pausa" },
];

/** ¿Thread de nivel superior? (sus finales son «terminó un turno»). @param {string} id */
function isTurnThread(id) {
  const a = getAgent(id);
  return Boolean(a && a.kind !== "hijo" && a.kind !== "subagente");
}

/** Texto de un suceso (o de varios turnos seguidos del mismo thread). @param {TodayEvent} e @param {Agent | undefined} a @param {number} n */
function todayText(e, a, n) {
  const child = a && (a.kind === "hijo" || a.kind === "subagente");
  switch (e.kind) {
    case "start":
      return a?.parentId ? `Arrancó (${KIND_LABEL[a.kind].toLowerCase()} de «${getAgent(a.parentId)?.title ?? "?"}»)` : "Arrancó";
    case "done":
      if (n > 1) return `Terminó ${n} turnos seguidos${e.durationMs != null ? ` (el último en ${fmtDur(e.durationMs)})` : ""}`;
      return `${child ? "Terminó" : "Terminó un turno"}${e.durationMs != null ? ` en ${fmtDur(e.durationMs)}` : ""}`;
    case "fail":
      return `Falló${e.durationMs != null ? ` tras ${fmtDur(e.durationMs)}` : ""}`;
    default:
      return todayWaitText(e, fmtDur);
  }
}

/** Filtros de la barra (proyecto, proveedor, tipo, texto) aplicados a un suceso. @param {Agent | undefined} a */
function todayMatches(a) {
  if (!a) return !prefs.project && !prefs.provider && !prefs.kind && !prefs.text;
  if (prefs.project && a.projectId !== prefs.project) return false;
  if (prefs.provider && a.provider !== prefs.provider) return false;
  if (prefs.kind && a.kind !== prefs.kind) return false;
  if (prefs.text) {
    const hay = [a.title, projectName(a.projectTitle), a.model, a.id].join(" ").toLowerCase();
    if (!prefs.text.toLowerCase().split(/\s+/).every((/** @type {string} */ w) => hay.includes(w))) return false;
  }
  return true;
}

/** Botón con el título de un thread (abre su detalle). @param {Agent} a */
function threadButton(a) {
  return h("button", { type: "button", class: "ev-title", title: `${a.title} · abrir detalle`, onclick: () => select(a.id) }, [
    h("span", { class: "pdot", style: { "--proj": projectColor(a.projectId) } }),
    h("span", { class: "k-mini" }, [icon(orgNode(a.id)?.role === "supervisor" ? "shield" : a.kind)]),
    h("span", {}, [a.title]),
  ]);
}

function renderToday() {
  const data = todayState.data;
  // Lo que sigue pendiente ahora mismo, arriba (de lo que T3 tiene vivo, aunque empezara ayer).
  const pending = [...store.agents.values()]
    .filter((a) => a.waitingOnUser && !a.archived && todayMatches(a))
    .sort((x, y) => Number(waitsOrq(x)) - Number(waitsOrq(y)) || (x.waitingOnUser?.since ?? "").localeCompare(y.waitingOnUser?.since ?? ""));
  const sig = JSON.stringify([data?.generatedAt, todayState.error, todayState.loading && !data, prefs.todayKinds, prefs.project, prefs.provider, prefs.kind, prefs.text, store.agents.size, pending.map((a) => [a.id, a.title, a.waitingOnUser])]);
  if (sig === todayState.sig) return;
  todayState.sig = sig;
  if (!data) {
    todayEl.replaceChildren(h("p", { class: "empty" }, [todayState.error || "Cargando…"]));
    return;
  }
  const events = data.events.filter((e) => todayMatches(getAgent(e.threadId)));
  // Sin filtros de la barra, los totales del servidor (cuentan todo el día aunque la lista llegue
  // cortada a 600). Con filtros, se cuentan los sucesos recibidos que pasan el filtro.
  const counts = todayCounts(data, events, Boolean(prefs.project || prefs.provider || prefs.kind || prefs.text));
  // Las esperas que siguen vivas ya salen arriba: no se repiten en la lista.
  const waitingNow = new Set(pending.map((a) => a.id));
  const shown = (prefs.todayKinds.length ? events.filter((e) => prefs.todayKinds.includes(todayKind(e))) : events).filter((e) => !(e.kind === "wait" && (e.waitState ?? "pending") === "pending" && waitingNow.has(e.threadId)));
  const day = new Date(data.since).toLocaleDateString("es-ES", { weekday: "long", day: "numeric", month: "long" });

  const chips = TODAY_KINDS.map((k) =>
    h(
      "button",
      {
        type: "button",
        class: `tchip${counts[k.id] ? "" : " zero"}`,
        "data-col": k.col,
        "data-kind": k.id,
        "aria-pressed": String(prefs.todayKinds.includes(k.id)),
        title: prefs.todayKinds.includes(k.id) ? "Quitar filtro" : "Ver solo estos (suma más de uno)",
        onclick: () => {
          prefs.todayKinds = prefs.todayKinds.includes(k.id) ? prefs.todayKinds.filter((/** @type {string} */ x) => x !== k.id) : [...prefs.todayKinds, k.id];
          savePrefs();
          render();
        },
      },
      [icon(k.icon), h("b", {}, [String(counts[k.id])]), k.label],
    ),
  );
  if (data.tokens) chips.push(h("span", { class: "tchip static", title: `Tokens de hoy (todos los threads): ${tokensText(data.tokens)}` }, [icon("coins"), h("b", {}, [fmtTokens(data.tokens)])]));

  const pendingBlock = pending.length
    ? h("section", { class: "today-pending", "aria-label": "Siguen pendientes" }, [
        h("h2", { class: "org-title" }, [h("span", {}, ["Siguen pendientes"]), h("span", { class: "org-count" }, [String(pending.length)])]),
        h(
          "ul",
          { class: "pend-list" },
          pending.map((a) =>
            h("li", { class: `pend${waitsOrq(a) ? " orq" : ""}`, "data-id": a.id }, [
              icon("bell"),
              threadButton(a),
              h("span", { class: "ev-what" }, [`${waitLabel(a)} · desde las ${clock(a.waitingOnUser?.since)} (`, agoEl(a.waitingOnUser?.since, "", true), ")"]),
            ]),
          ),
        ),
      ])
    : null;

  const rows = groupTurns(shown, isTurnThread);
  const hours = sections(rows, (r) => new Date(r.e.at).getHours());
  const list = hours.map((s) =>
    h("section", { class: "ev-section", "aria-label": `${String(s.key).padStart(2, "0")}:00` }, [
      h("h3", { class: "ev-hour" }, [`${String(s.key).padStart(2, "0")}:00`]),
      h(
        "ol",
        { class: "today-list" },
        s.rows.map(({ e, events: group }) => {
          const a = getAgent(e.threadId);
          const k = /** @type {{ id: string, label: string, icon: string, col: string }} */ (TODAY_KINDS.find((x) => x.id === todayKind(e)));
          const oldest = group[group.length - 1];
          return h("li", { class: "ev", "data-col": k.col, "data-kind": k.id, "data-id": e.threadId }, [
            h("span", { class: "ev-time", title: group.length > 1 ? `De ${clock(oldest.at)} a ${clock(e.at)}` : fullDate(e.at) }, [clock(e.at)]),
            h("span", { class: "ev-ico" }, [icon(k.icon)]),
            a ? threadButton(a) : h("span", { class: "ev-title gone" }, [`Thread que ya no existe (${e.threadId.slice(0, 24)}…)`]),
            h("div", { class: "ev-info" }, [h("span", { class: "ev-what" }, [todayText(e, a, group.length)]), e.kind === "fail" && e.detail ? h("span", { class: "ev-detail", title: e.detail }, [e.detail]) : null]),
          ]);
        }),
      ),
    ]),
  );

  const filtered = Boolean(prefs.todayKinds.length || prefs.project || prefs.provider || prefs.kind || prefs.text);
  /** @type {HTMLElement | null} */
  let empty = null;
  if (!list.length) {
    if (filtered && data.events.length) {
      empty = h("div", {});
      setEmpty(empty, "filtros", "Nada de este tipo con estos filtros");
    } else {
      empty = h("p", { class: "empty" }, [data.events.length ? "Nada más hoy" : "Hoy no ha pasado nada todavía"]);
    }
  }

  todayEl.replaceChildren(
    h("div", { class: "today-head" }, [
      h("h2", { class: "org-title" }, [`Hoy · ${day}`, h("span", { class: "org-meta" }, [h("span", { class: "off" }, [`actualizado ${clock(data.generatedAt)}`])])]),
      h("div", { class: "tchips" }, chips),
      data.missing.length ? h("p", { class: "d-note" }, [`Sin datos de ${data.missing.join(", ")}: el esquema de T3 no los tiene.`]) : null,
      todayState.error ? h("div", { class: "banner error", role: "alert" }, [todayState.error]) : null,
    ]),
    ...(pendingBlock ? [pendingBlock] : []),
    ...(empty ? [empty] : list),
    ...(data.truncated ? [h("p", { class: "d-note" }, ["Se muestran los 600 sucesos más recientes."])] : []),
  );
  applySelected();
}

// ---------- cajón de detalle ----------

const detail = $("#detail");
const detailInner = $("#detail-inner");
const scrim = $("#scrim");
const timelineState = newTimelineState();

/** En pantallas sin hueco para acoplarlo, el detalle es un diálogo modal (tapa el resto). */
function syncDetailMode() {
  const overlay = !mqDesktop.matches;
  if (overlay) {
    detail.setAttribute("role", "dialog");
    detail.setAttribute("aria-modal", "true");
  } else {
    detail.removeAttribute("role");
    detail.removeAttribute("aria-modal");
  }
  scrim.hidden = !store.selected || !overlay;
}

/** @param {string | null} id */
function select(id) {
  const prev = store.selected;
  if (id && !prev) {
    const ae = document.activeElement;
    store.returnFocus = ae instanceof HTMLElement && ae !== document.body && !detail.contains(ae) ? ae : null;
  }
  store.selected = id;
  const open = id !== null;
  detail.classList.toggle("open", open);
  detail.setAttribute("aria-hidden", String(!open));
  document.body.classList.toggle("detail-open", open);
  syncDetailMode();
  if (id) {
    if (!getAgent(id)) void ensureAgents([id]);
    if (timelineState.id !== id) {
      timelineState.id = id;
      timelineState.items = [];
      timelineState.hasMore = false;
      timelineState.error = "";
      timelineState.lastUpdated = "";
      timelineState.again = false;
      void loadTimeline(false);
    }
    if (prev !== id) detail.scrollTop = 0;
  } else {
    timelineState.id = null;
  }
  renderDetail();
  applySelected();
  if (id && prev !== id) {
    document.getElementById("detail-title")?.focus({ preventScroll: true });
    // Con el detalle acoplado, la ficha o tarjeta elegida se lleva a la vista (tras recolocarse).
    if (!mqMobile.matches) {
      nextFrame(() => {
        if (store.view === "kanban") updateBoardEdges();
        viewElement(id, true)?.scrollIntoView({ block: "nearest", inline: "nearest", behavior: mqReduce.matches ? "auto" : "smooth" });
      });
    }
  }
  if (!id && prev) {
    const back = store.returnFocus;
    store.returnFocus = null;
    const target = back?.isConnected ? back : (viewElement(prev) ?? $("#main"));
    target.focus({ preventScroll: true });
    if (store.view === "kanban") nextFrame(updateBoardEdges);
  }
}

/** @param {boolean} older true para la página anterior; false para refrescar la más nueva */
function loadTimeline(older) {
  return loadTimelineInto(
    timelineState,
    older,
    async (id, before) => {
      const res = await fetch(`/api/timeline?thread=${encodeURIComponent(id)}&limit=${TIMELINE_PAGE}${before !== null ? `&before=${before}` : ""}`);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return /** @type {{ items: TimelineItem[], hasMore: boolean }} */ (await res.json());
    },
    renderDetail,
  );
}

/** @param {string} label @param {Node | string | null | undefined} value */
function kv(label, value) {
  return [h("dt", {}, [label]), h("dd", {}, [value ?? "—"])];
}

/** Secciones plegables del detalle que se mantienen abiertas entre repintados. */
const detailOpen = { more: false, archived: false };

/**
 * Secciones del detalle del agente abierto: cada una se rehace solo si cambia lo que pinta, y
 * las listas (padre, hijos, cronología) reutilizan sus nodos. Así el foco no se pierde.
 * @type {Map<string, { el: HTMLElement | null, sig: string }>}
 */
const dParts = new Map();
/** Listas persistentes del detalle. */
const dLists = {
  /** @type {Map<string, { card: HTMLElement, key: string }>} */ rel: new Map(),
  /** @type {Map<string, { card: HTMLElement, key: string }>} */ kids: new Map(),
  /** @type {Map<string, { card: HTMLElement, key: string }>} */ arch: new Map(),
  /** @type {Map<string, { el: HTMLElement, key: string }>} */ tl: new Map(),
};
/** Id del agente al que pertenecen dParts y dLists. @type {string | null} */
let dFor = null;

/** @param {string} key @param {string} sig @param {() => HTMLElement | null} build */
function dPart(key, sig, build) {
  const old = dParts.get(key);
  if (old && old.sig === sig) return old.el;
  const el = build();
  dParts.set(key, { el, sig });
  return el;
}

/** Sección persistente (se crea una vez por agente). @param {string} key @param {() => HTMLElement} build */
function dSection(key, build) {
  const old = dParts.get(key);
  if (old?.el) return old.el;
  const el = build();
  dParts.set(key, { el, sig: "" });
  return el;
}

/** Papel en la organización, avisos y tareas programadas de un thread. @param {Agent} a */
function orgBox(a) {
  const node = orgNode(a.id);
  const warns = warningsFor(a.id);
  const tasks = (store.org?.scheduled ?? []).filter((t) => t.threadId === a.id);
  if (!node && !warns.length && !tasks.length) return null;
  return h("div", { class: "d-org" }, [
    node
      ? h("div", { class: "d-row" }, [
          h("span", { class: "chip plain", title: "Mapa de orquestadores (general.md)" }, [icon(node.inMap ? "map" : "alert"), node.inMap ? "En el mapa" : "Fuera del mapa"]),
          h("span", { class: "chip plain", title: node.stateUpdatedAt ? `Fichero de estado actualizado: ${fullDate(node.stateUpdatedAt)}` : "Sin fichero de estado" }, [
            icon("edit"),
            node.stateUpdatedAt ? h("span", {}, ["Fichero de estado: ", agoEl(node.stateUpdatedAt, "", true)]) : "Sin fichero de estado",
          ]),
        ])
      : null,
    warns.length ? h("ul", { class: "d-warn" }, warns.map((w) => h("li", {}, [icon(WARN_ICON[w.kind] ?? "info"), w.text]))) : null,
    ...tasks.map((t) =>
      h("div", { class: "d-task", title: t.lastRunAt ? `Última: ${fullDate(t.lastRunAt)}${t.lastRunStatus ? ` (${t.lastRunStatus})` : ""}` : "" }, [
        icon("calendar"),
        h("span", { class: "d-task-t" }, [t.title]),
        h("span", { class: "d-task-s" }, [`${t.enabled ? "" : "desactivada · "}${t.schedule}${t.nextRunAt ? ` · ${clock(t.nextRunAt)}` : ""}`]),
      ]),
    ),
  ]);
}

/** Duración, tokens y pistas de atasco o bucle. @param {Agent} a */
function metricsBox(a) {
  const m = a.metrics;
  const trouble = troubleOf(a);
  const items = [];
  if (m.firstStartedAt) {
    items.push(...kv("Duración", `${fmtDur(durationOf(a))}${LIVE.has(a.status) ? " y sigue" : ""}`));
    items.push(...kv("Trabajando", `${fmtDur(busyOf(a))} en ${plural(m.runs, "run", "runs")}`));
  }
  if (m.tokens) items.push(...kv("Tokens", h("span", { title: tokensText(m.tokens) }, [`${fmtTokens(m.tokens)} · ${tokensText(m.tokens)}`])));
  if (m.familyTokens) items.push(...kv("Familia", `${fmtTokens(m.familyTokens)} · ${tokensText(m.familyTokens)}`));
  if (!items.length && !trouble.stuck && !trouble.loop) return null;
  return h("div", { class: "d-section d-metrics" }, [
    h("h3", {}, [icon("clock"), "Métricas"]),
    trouble.stuck ? h("p", { class: "trouble-line" }, [icon("hourglass"), `Atascado: ${trouble.stuckText}. Umbral: ${prefs.stuckMin} min (Ajustes).`]) : null,
    trouble.loop ? h("p", { class: "trouble-line" }, [icon("loop"), `${trouble.loopText}. Es una pista: un sondeo legítimo también la da.`]) : null,
    items.length ? h("dl", { class: "kv" }, items) : null,
  ]);
}

function closeButton() {
  return h("button", { type: "button", class: "icon-btn d-close", "aria-label": "Cerrar detalle", title: "Cerrar (Esc)", onclick: () => select(null) }, [icon("close")]);
}

/** @param {string | null} link */
function openInT3(link) {
  return link ? h("a", { class: "btn", href: link, title: "Abre este thread en T3 Code", "aria-label": "Abrir en T3" }, [icon("external"), h("span", { class: "lbl" }, ["Abrir en T3"])]) : null;
}

function renderDetail() {
  const id = store.selected;
  if (!id) return;
  if (dFor !== id) {
    dParts.clear();
    for (const m of Object.values(dLists)) m.clear();
    dFor = id;
  }
  const a = getAgent(id);
  if (!a) {
    const loading = pendingIds.has(id);
    placeChildren(detailInner, [
      /** @type {HTMLElement} */ (dPart("missing", String(loading), () => h("div", { class: "d-head" }, [h("h2", { id: "detail-title", tabindex: "-1" }, [loading ? "Cargando…" : "Este agente ya no está en T3"]), closeButton()]))),
    ]);
    return;
  }
  dParts.delete("missing");
  const info = providerInfo(a.provider);
  const parent = getAgent(a.parentId);
  // Un padre archivado no llega por SSE: se pide (y luego el suyo, al repintar).
  if (a.parentId && !parent) void ensureAgents([a.parentId]);
  const root = rootOf(a);
  const env = store.source?.environmentId;
  const t3Link = env ? `t3-thread://v2/${encodeURIComponent(env)}/${a.id}` : null;
  const node = orgNode(a.id);
  const allKids = /** @type {Agent[]} */ (a.childIds.map((cid) => getAgent(cid)).filter(Boolean));
  const kids = allKids.filter((k) => !k.archived).sort(laneOrder);
  const archivedKids = allKids.filter((k) => k.archived).sort(laneOrder);
  // Los hijos archivados se piden al abrir su sección (sin «Ver archivados» no llegan por SSE).
  const archivedKidsN = Math.max(a.archivedKids ?? 0, archivedKids.length);
  const loadArchivedKids = () => void ensureAgents(a.childIds.filter((cid) => !getAgent(cid)));
  if (detailOpen.archived && archivedKids.length < archivedKidsN) loadArchivedKids();
  const live = LIVE.has(a.status);

  const head = dPart("head", JSON.stringify([a.title, a.kind, node?.role, t3Link]), () =>
    h("div", { class: "d-head" }, [
      h("span", { class: `k kind-${a.kind}${node?.role === "supervisor" ? " role-supervisor" : ""}`, title: KIND_LABEL[a.kind] }, [icon(node?.role === "supervisor" ? "shield" : a.kind)]),
      h("h2", { id: "detail-title", tabindex: "-1" }, [a.title]),
      openInT3(t3Link),
      closeButton(),
    ]),
  );

  // Arriba, lo que pide algo: la espera (ámbar, con «Abrir en T3») o el error (rojo).
  const alerts = dPart("alerts", JSON.stringify([a.waitingOnUser, a.column, a.status, a.lastError, t3Link, parentWord(a)]), () => {
    const els = [];
    if (a.waitingOnUser) {
      els.push(
        h("div", { class: `wait-alert${waitsOrq(a) ? " orq" : ""}`, role: "status" }, [
          icon("bell"),
          h("span", {}, [`${waitLabel(a)} · `, agoEl(a.waitingOnUser.since, "", true), h("small", {}, [a.waitingOnUser.reason])]),
          waitsPablo(a) ? openInT3(t3Link) : null,
        ]),
      );
    }
    if (a.column === "error") {
      els.push(
        h("div", { class: "err-alert", role: "status" }, [
          icon("alert"),
          h("span", {}, [`${STATUS_LABEL[a.status] ?? "Error"} · `, agoEl(a.statusSince, "", true), h("small", {}, [a.lastError ?? "T3 no guardó ningún mensaje de error."])]),
        ]),
      );
    }
    return els.length ? h("div", { class: "d-alerts" }, els) : null;
  });

  const row = dPart("row", JSON.stringify([a.column, a.status, a.waitingOnUser?.for, a.statusSince, a.provider, a.model, a.projectId, a.projectTitle, a.workspaceRoot, a.kind, Boolean(node), a.pinned, a.pullRequests, parentWord(a)]), () =>
    h("div", { class: "d-row" }, [
      h("span", { class: "chip state-chip", "data-col": a.column, title: `Columna: ${COLUMNS.find((c) => c.id === a.column)?.title}` }, [
        waitsPablo(a) ? "Te espera" : waitsOrq(a) ? `Espera a su ${parentWord(a)}` : (STATUS_LABEL[a.status] ?? a.status),
      ]),
      h("span", { class: "chip plain", title: `En este estado desde ${fullDate(a.statusSince)}` }, [icon("clock"), agoEl(a.statusSince)]),
      providerChip(a),
      h("span", { class: "chip", style: { "--prov": projectColor(a.projectId) }, title: a.workspaceRoot ?? a.projectTitle }, [projectName(a.projectTitle)]),
      node ? null : h("span", { class: "chip plain" }, [icon(a.kind), KIND_LABEL[a.kind]]),
      a.pinned ? h("span", { class: "chip plain", title: "Fijado en la barra lateral de T3" }, [icon("pin"), "Fijado en T3"]) : null,
      ...a.pullRequests.map((pr) => h("a", { class: "chip plain", href: safeHref(pr.url), target: "_blank", rel: "noopener noreferrer", title: `${pr.repository}#${pr.number}${pr.state ? ` (${pr.state})` : ""}` }, [icon("pr"), `#${pr.number}`])),
    ]),
  );

  const orgPart = dPart("org", JSON.stringify([node, warningsFor(a.id), (store.org?.scheduled ?? []).filter((t) => t.threadId === a.id)]), () => orgBox(a));

  const nowPart = dPart("now", JSON.stringify([a.now, a.status, a.pendingChildren, live]), () => {
    const nowText = a.status === "waiting" && a.pendingChildren ? `Esperando a ${plural(a.pendingChildren, "hijo", "hijos")}${a.now?.text ? ` · ${a.now.text}` : ""}` : (a.now?.text ?? "Sin actividad");
    return h("div", { class: `now${live ? " live" : ""}` }, [icon(a.now?.icon ?? "dot"), h("span", {}, [nowText])]);
  });

  const metrics = dPart("metrics", JSON.stringify([a.metrics, a.status, a.activityStartedAt, stuckFor(a) > 0, prefs.stuckMin, live ? Math.floor(Date.now() / 60000) : 0, a.now?.text]), () => metricsBox(a));

  // Padre (y la raíz si está más arriba): tarjetas reutilizadas.
  const relAgents = /** @type {Agent[]} */ ([root.id !== a.id && root.id !== a.parentId ? root : null, parent ?? null].filter(Boolean));
  const relSec = dSection("rel", () => h("div", { class: "d-section" }, [h("h3", {}, [icon("branch"), "Padre"]), h("div", { class: "rel-list" }), h("p", { class: "d-note" }, ["Padre no disponible"])]));
  placeCards(/** @type {HTMLElement} */ (relSec.children[1]), relAgents, dLists.rel);
  /** @type {HTMLElement} */ (relSec.children[2]).hidden = Boolean(parent) || !a.parentId;
  const showRel = relAgents.length > 0 || Boolean(a.parentId);

  const kidsSec = dSection("kids", () => h("div", { class: "d-section" }, [h("h3", {}, [icon("branch"), h("span", {})]), h("div", { class: "rel-list" })]));
  const kidsTitle = `Hijos · ${kids.length}`;
  const kidsTitleEl = /** @type {HTMLElement} */ (kidsSec.children[0].lastChild);
  if (kidsTitleEl.textContent !== kidsTitle) kidsTitleEl.textContent = kidsTitle;
  placeCards(/** @type {HTMLElement} */ (kidsSec.children[1]), kids, dLists.kids);

  const archSec = archivedKidsN
    ? dSection("arch", () => {
        const d = /** @type {HTMLDetailsElement} */ (h("details", { class: "d-section" }, [h("summary", {}, [icon("chevron"), icon("archive"), h("span", {})]), h("div", { class: "rel-list", style: { "margin-top": "8px" } }), h("p", { class: "d-note" }, ["Cargando…"])]));
        d.open = detailOpen.archived;
        d.addEventListener("toggle", () => {
          detailOpen.archived = d.open;
          if (d.open) {
            const cur = getAgent(store.selected);
            if (cur) void ensureAgents(cur.childIds.filter((cid) => !getAgent(cid)));
          }
        });
        return d;
      })
    : null;
  if (archSec) {
    const t = `Hijos archivados · ${archivedKidsN}`;
    const tEl = /** @type {HTMLElement} */ (archSec.children[0].lastChild);
    if (tEl.textContent !== t) tEl.textContent = t;
    placeCards(/** @type {HTMLElement} */ (archSec.children[1]), archivedKids, dLists.arch);
    /** @type {HTMLElement} */ (archSec.children[2]).hidden = archivedKids.length > 0;
  }

  const tl = timelineSection(a);

  const marks = [a.archived ? "archivado" : "", a.settled ? "asentado" : "", a.snoozed ? "pospuesto" : ""].filter(Boolean).join(", ");
  const more = dPart("more", JSON.stringify([a, info.label, node?.role]), () =>
    h("details", { class: "d-section", ...(detailOpen.more ? { open: true } : {}), ontoggle: (/** @type {Event} */ e) => { detailOpen.more = /** @type {HTMLDetailsElement} */ (e.currentTarget).open; } }, [
      h("summary", {}, [icon("chevron"), "Más datos"]),
      h("dl", { class: "kv" }, [
        ...kv("Estado", `${STATUS_LABEL[a.status] ?? a.status} (${a.status})`),
        ...kv("Desde", fullDateEl(a.statusSince)),
        ...kv("Actividad", fullDateEl(a.lastActivityAt)),
        ...kv("Proveedor", `${info.label} (${a.providerInstanceId})`),
        ...kv("Modelo", a.model),
        ...kv("Carpeta", a.workspaceRoot ? h("code", {}, [a.workspaceRoot]) : null),
        ...(a.branch ? kv("Rama", h("code", {}, [a.branch])) : []),
        ...(a.worktreePath ? kv("Worktree", h("code", {}, [a.worktreePath])) : []),
        ...kv("Modo", a.runtimeMode),
        ...kv("Creado", h("span", {}, [fullDateEl(a.createdAt), `${a.createdBy ? ` · ${a.createdBy}` : ""}${a.creationSource ? ` · ${a.creationSource}` : ""}`])),
        ...kv("Ítems", String(a.itemCount)),
        ...(marks ? kv("Marcas", marks) : []),
        // El error del estado actual ya sale arriba, en rojo; aquí solo uno anterior.
        ...(a.lastError && a.column !== "error" ? kv("Último error", a.lastError) : []),
        ...kv("Id", h("code", {}, [a.id])),
      ]),
    ]),
  );

  placeChildren(
    detailInner,
    /** @type {HTMLElement[]} */ ([head, alerts, row, orgPart, nowPart, metrics, showRel ? relSec : null, kids.length ? kidsSec : null, archSec, tl, more].filter(Boolean)),
  );
}

/** Cronología del detalle: lista persistente con un nodo por ítem (los nuevos destellan). @param {Agent} a */
function timelineSection(a) {
  const sec = dSection("tl", () =>
    h("div", { class: "d-section" }, [
      h("h3", {}, [icon("clock"), "Cronología"]),
      h("div", { class: "banner error", role: "alert", hidden: true }),
      h("ol", { class: "timeline" }),
      h("p", { class: "d-note", hidden: true }),
      h("button", {
        type: "button",
        class: "btn more",
        hidden: true,
        onclick: () => {
          if (!timelineState.loading) void loadTimeline(true);
        },
      }),
    ]),
  );
  const [, err, ol, note, moreBtn] = /** @type {HTMLElement[]} */ ([...sec.children]);
  const tl = timelineState.id === a.id ? timelineState : null;
  err.hidden = !tl?.error;
  if (err.textContent !== (tl?.error ?? "")) err.textContent = tl?.error ?? "";
  const items = tl?.items ?? [];
  const keep = new Set(items.map((i) => i.id));
  for (const id of [...dLists.tl.keys()]) if (!keep.has(id)) dLists.tl.delete(id);
  placeChildren(
    ol,
    items.map((item) => {
      const key = JSON.stringify([item.status, item.updatedAt, item.label, item.summary, item.icon, item.startedAt]);
      let c = dLists.tl.get(item.id);
      if (!c) {
        c = { el: h("li", {}), key: "" };
        dLists.tl.set(item.id, c);
        if (/** @type {any} */ (item).isNew) c.el.classList.add("new");
      }
      if (c.key !== key) {
        c.key = key;
        c.el.className = `tl-item ${item.status}${c.el.classList.contains("new") ? " new" : ""}`;
        c.el.replaceChildren(
          icon(item.icon),
          h("span", { class: "tl-label" }, [
            item.label,
            item.status === "running" || item.status === "pending" || item.status === "waiting" ? h("span", { class: "tl-dot running", title: "Trabajando" }) : null,
            item.status === "failed" ? h("span", { class: "tl-dot failed", title: "Falló" }) : null,
          ]),
          h("span", { class: "tl-time", title: fullDate(item.updatedAt) }, [clock(item.startedAt ?? item.updatedAt)]),
          item.summary ? h("div", { class: "tl-summary", title: item.summary.length > 300 ? "Recortado: el texto completo está en T3" : undefined }, [item.summary]) : "",
        );
      }
      delete (/** @type {any} */ (item).isNew);
      return c.el;
    }),
  );
  const noteText = tl && !items.length && !tl.loading && !tl.error ? "Sin ítems" : tl?.loading && !items.length ? "Cargando…" : "";
  note.hidden = !noteText;
  if (note.textContent !== noteText) note.textContent = noteText;
  moreBtn.hidden = !tl?.hasMore;
  const moreText = tl?.loading ? "Cargando…" : "Cargar más";
  if (moreBtn.textContent !== moreText) moreBtn.textContent = moreText;
  // aria-disabled y no disabled: un botón deshabilitado pierde el foco.
  moreBtn.setAttribute("aria-disabled", String(Boolean(tl?.loading)));
  return sec;
}

// ---------- cabecera: contadores, proyectos, estado ----------

const connEl = $("#conn");
const connText = $("#conn-text");
const connLabel = $("#conn-label");
const updatedEl = $("#updated");
const schemaEl = $("#schema-info");
const notifyEl = $("#notify-info");
const envEl = $("#env-info");
const banner = $("#banner");
const statsEl = $("#stats");
const projectsEl = $("#projects");
const faviconEl = /** @type {HTMLLinkElement} */ ($("#favicon"));
/** @type {Map<string, { btn: HTMLElement, n: HTMLElement, plus: HTMLElement }>} */
const statEls = new Map();

function buildStats() {
  for (const st of STATS) {
    const n = h("span", { class: "n" }, ["0"]);
    const plus = h("span", { class: "plus", hidden: true });
    const btn = h("button", { type: "button", class: "stat", "data-stat": st.id, "data-col": st.col, title: st.title, "aria-pressed": "false" }, [h("span", { class: "nn" }, [n, plus]), h("span", { class: "l" }, [st.title])]);
    btn.addEventListener("click", () => {
      if (tabsMode()) {
        prefs.tab = st.id;
        window.scrollTo({ top: 0 });
      } else {
        prefs.cols = prefs.cols.includes(st.id) ? prefs.cols.filter((/** @type {string} */ c) => c !== st.id) : [...prefs.cols, st.id];
      }
      savePrefs();
      render();
    });
    statsEl.append(btn);
    statEls.set(st.id, { btn, n, plus });
  }
}

/** En móvil y en el kanban, los contadores son pestañas (una cosa cada vez). */
function tabsMode() {
  return mqMobile.matches && store.view === "kanban";
}

/** @type {Record<string, string>} */
const STAT_HELP = {
  esperandote: "Peticiones que solo puedes resolver tú",
  problemas: "Con error, atascados o en posible bucle",
  trabajando: "En marcha (incluye a quien espera a sus hijos)",
  cola: "Esperando a arrancar",
  pausa: "Parados o pospuestos",
  hecho: "Terminados",
};

function renderStats() {
  const tabs = tabsMode();
  /** @type {Map<string, number>} */
  const counts = new Map();
  let orqWaits = 0;
  // Pestaña y favicon: todo lo no archivado, sin filtros (que un filtro no esconda lo que te espera).
  let allWaiting = 0;
  let allProblems = 0;
  for (const a of store.agents.values()) {
    if (a.archived) continue;
    const s = statKey(a);
    if (s === "esperandote") allWaiting += 1;
    if (s === "problemas") allProblems += 1;
    if (!matches(a)) continue;
    if (s === "esperaorq") orqWaits += 1;
    else counts.set(s, (counts.get(s) ?? 0) + 1);
  }
  for (const st of STATS) {
    const parts = /** @type {{ btn: HTMLElement, n: HTMLElement, plus: HTMLElement }} */ (statEls.get(st.id));
    const n = counts.get(st.id) ?? 0;
    const extra = st.id === "esperandote" ? orqWaits : 0;
    parts.n.textContent = String(n);
    parts.plus.textContent = extra ? `+${extra}` : "";
    parts.plus.hidden = !extra;
    parts.plus.title = extra ? `${extra === 1 ? "1 hijo espera" : `${extra} hijos esperan`} a su orquestador` : "";
    parts.btn.classList.toggle("zero", n === 0 && !extra);
    parts.btn.classList.toggle("hot", (st.id === "esperandote" || st.id === "problemas") && n > 0);
    parts.btn.setAttribute("aria-pressed", String(!tabs && prefs.cols.includes(st.id)));
    parts.btn.setAttribute("aria-current", String(tabs && prefs.tab === st.id));
    const what = st.id === "esperandote" ? `Te esperan a ti: ${n}${extra ? ` · esperan a su orquestador: ${extra}` : ""}. ` : `${st.title}: ${n} (${STAT_HELP[st.id]}). `;
    parts.btn.title = `${what}${tabs ? `Ver «${st.title}»` : prefs.cols.includes(st.id) ? `Quitar filtro «${st.title}»` : `Mostrar solo «${st.title}» (suma más de uno)`}`;
  }
  statsEl.classList.toggle("filtering", !tabs && prefs.cols.length > 0);
  const working = counts.get("trabajando") ?? 0;
  document.title = allWaiting ? `(${allWaiting}) Panel de agentes` : allProblems ? `Problemas: ${allProblems} · Panel de agentes` : working ? `▶ ${working} · Panel de agentes` : "Panel de agentes";
  const fav = faviconFor(allWaiting, allProblems);
  if (faviconEl.getAttribute("href") !== fav) faviconEl.setAttribute("href", fav);
}

function renderProjects() {
  /** @type {Map<string, { title: string, n: number }>} */
  const projects = new Map();
  let total = 0;
  for (const a of store.agents.values()) {
    if (a.archived && !prefs.archived) continue;
    total += 1;
    const p = projects.get(a.projectId) ?? { title: projectName(a.projectTitle), n: 0 };
    p.n += 1;
    projects.set(a.projectId, p);
  }
  if (store.agents.size && prefs.project && !projects.has(prefs.project)) prefs.project = "";
  const list = [...projects].sort((x, y) => y[1].n - x[1].n || x[1].title.localeCompare(y[1].title, "es"));
  const sig = JSON.stringify([prefs.project, total, list]);
  if (projectsEl.dataset.sig === sig) return;
  projectsEl.dataset.sig = sig;
  /** @param {string} id */
  const pick = (id) => {
    prefs.project = prefs.project === id ? "" : id;
    orderMemo.clear();
    savePrefs();
    render();
  };
  projectsEl.replaceChildren(
    h("button", { type: "button", class: "pchip", "aria-pressed": String(!prefs.project), onclick: () => pick("") }, ["Todos", h("span", { class: "c" }, [String(total)])]),
    ...list.map(([id, p]) =>
      h("button", { type: "button", class: "pchip", "aria-pressed": String(prefs.project === id), title: p.title, onclick: () => pick(id) }, [
        h("span", { class: "sw", style: { "--proj": projectColor(id) } }),
        p.title,
        h("span", { class: "c" }, [String(p.n)]),
      ]),
    ),
  );
}

function renderStatus() {
  const src = store.source;
  const stale = staleInfo(store.conn, src);
  const asOf = dataAsOf(store.agents.values());
  const asOfLabel = asOf ? asOfText(asOf) : "";
  /** @type {string} */
  let state = store.conn;
  let text = "Conectando…";
  if (stale) {
    state = stale.kind === "fuente" ? "down" : stale.kind === "panel" ? "reconnecting" : "stale";
    text = `${stale.label}${asOfLabel ? ` · ${asOfLabel}` : ""}`;
  } else if (store.conn === "live") {
    text = "En vivo";
  }
  const changedText = store.lastChangeAt ? `Último cambio: ${hace(store.lastChangeAt)}` : "Sin datos aún";
  connEl.dataset.state = state;
  connEl.title = `${text} · ${changedText}`;
  if (connText.textContent !== text) connText.textContent = text;
  connLabel.hidden = !stale;
  if (connLabel.textContent !== (stale ? text : "")) connLabel.textContent = stale ? text : "";
  // Datos que pueden estar viejos: contenido y contadores desaturados y sin latidos.
  document.body.classList.toggle("stale", Boolean(stale));
  updatedEl.textContent = `${text} · ${changedText}`;

  const envN = store.org?.environments?.length ?? 0;
  envEl.textContent = `Entornos enlazados: ${envN}${envN ? " (sus threads no se ven desde este Mac)" : ""}`;
  envEl.hidden = !store.org;
  const notify = store.panel?.notify;
  notifyEl.textContent = notify ? `Notificaciones de macOS: ${notify.reason}` : "";
  notifyEl.hidden = !notify;
  const schema = src?.schema ?? null;
  schemaEl.textContent = schema ? schema.summary : "";
  schemaEl.hidden = !schema || schema.ok;

  let msg = "";
  let kind = "";
  const since = asOfLabel ? ` (${asOfLabel})` : "";
  if (store.conn === "reconnecting") {
    msg = `Sin conexión con el servidor del panel. Reintentando; lo que ves puede estar desfasado${since}. Comprueba que el servicio sigue en marcha («npm run service:status»).`;
    kind = "error";
  } else if (src && !src.ok && schema && !schema.compatible) {
    msg = `${schema.summary} Se muestra el último estado conocido${since}.`;
    kind = "error";
  } else if (src && !src.ok) {
    msg = `No se puede leer la base de datos de T3 (${src.error ?? "error desconocido"}). Se muestra el último estado conocido${since}.`;
    kind = "error";
  } else if (schema?.missing.length) {
    msg = schema.summary;
    kind = "info";
  } else if (src && src.t3Running === false) {
    msg = `T3 Code está cerrado: lo que ves son los últimos datos guardados${since}. Se actualiza solo al abrirlo.`;
    kind = "info";
  }
  // Solo se toca si cambia: con role="alert", cada cambio se anuncia.
  const sig = `${kind}|${msg}`;
  if (banner.dataset.sig !== sig) {
    banner.dataset.sig = sig;
    banner.hidden = !msg;
    banner.className = `banner ${kind}`;
    banner.replaceChildren(...(msg ? [icon(kind === "error" ? "alert" : "info"), h("span", {}, [msg])] : []));
  }
}

/** @param {HTMLSelectElement} select @param {[string, string][]} options */
function fillSelect(select, options) {
  const sig = JSON.stringify(options);
  if (select.dataset.sig === sig) return;
  select.dataset.sig = sig;
  select.replaceChildren(h("option", { value: "" }, ["Todos"]), ...options.map(([v, l]) => h("option", { value: v }, [l])));
}

function renderMenu() {
  const providers = new Set([...store.agents.values()].map((a) => a.provider));
  const sel = /** @type {HTMLSelectElement} */ ($("#f-provider"));
  fillSelect(sel, [...providers].map((p) => /** @type {[string, string]} */ ([p, providerInfo(p).label])).sort((x, y) => x[1].localeCompare(y[1], "es")));
  sel.value = prefs.provider;
  $("#menu-dot").hidden = !(prefs.provider || prefs.kind || prefs.active || prefs.archived);
}

/**
 * requestAnimationFrame se congela en pestañas ocultas; ahí se usa setTimeout para que el
 * panel siga al día y esté listo al volver.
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
    renderMenu();
    renderProjects();
    renderStats();
    renderStatus();
    if (store.view === "kanban") renderKanban();
    else if (store.view === "hoy") renderToday();
    else renderOrg();
    renderDetail();
    applySelected();
    if (store.agents.size) store.rendered = true;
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

/** @type {EventSource | null} */
let events = null;
/** Con qué valor de «Ver archivados» se abrió la conexión. */
let eventsArchived = false;

/** Reabre la conexión si cambió «Ver archivados» (el servidor solo manda los archivados si se piden). */
function reconnect() {
  if (events && eventsArchived === prefs.archived) return;
  events?.close();
  connect();
}

function connect() {
  eventsArchived = prefs.archived;
  const es = new EventSource(prefs.archived ? "/api/events?archived=1" : "/api/events");
  events = es;
  es.addEventListener("open", () => {
    store.conn = "live";
    renderStatus();
  });
  es.addEventListener("error", () => {
    if (events !== es) return;
    store.conn = "reconnecting";
    renderStatus();
    if (es.readyState === EventSource.CLOSED) setTimeout(() => events === es && connect(), 2000);
  });
  es.addEventListener("snapshot", (ev) => {
    const snap = /** @type {Snapshot} */ (JSON.parse(/** @type {MessageEvent} */ (ev).data));
    store.conn = "live";
    store.agents = new Map(snap.agents.map((a) => [a.id, a]));
    store.extra.clear();
    store.archivedTotal = snap.archivedTotal ?? snap.agents.filter((a) => a.archived).length;
    store.source = snap.source;
    store.org = snap.org ?? null;
    store.panel = snap.panel ?? null;
    store.generatedAt = snap.generatedAt;
    store.lastChangeAt = Date.now();
    store.lastCheckAt = Date.now();
    render();
    if (timelineState.id) void loadTimeline(false);
  });
  es.addEventListener("patch", (ev) => {
    const patch = /** @type {{ generatedAt: string, source: SourceState, upserts: Agent[], removes: string[], org?: Org, archivedTotal?: number }} */ (JSON.parse(/** @type {MessageEvent} */ (ev).data));
    for (const a of patch.upserts) {
      store.agents.set(a.id, a);
      store.extra.delete(a.id);
    }
    for (const id of patch.removes) store.agents.delete(id);
    if (patch.org) store.org = patch.org;
    if (patch.archivedTotal !== undefined) store.archivedTotal = patch.archivedTotal;
    store.source = mergeSource(store.source, patch.source);
    store.generatedAt = patch.generatedAt;
    if (patch.upserts.length || patch.removes.length) store.lastChangeAt = Date.now();
    store.lastCheckAt = Date.now();
    render();
    refreshTimelineIfNeeded(patch.upserts);
    if (store.view === "hoy" && (patch.upserts.length || patch.removes.length)) scheduleToday();
  });
  es.addEventListener("tick", (ev) => {
    const tick = /** @type {{ generatedAt: string, source: SourceState }} */ (JSON.parse(/** @type {MessageEvent} */ (ev).data));
    const before = staleInfo(store.conn, store.source)?.kind;
    store.source = mergeSource(store.source, tick.source);
    store.lastCheckAt = Date.now();
    // Si cambia si los datos están caducados (T3 se abre o se cierra), se repinta todo (vacíos incluidos).
    if (staleInfo(store.conn, store.source)?.kind !== before) render();
    else renderStatus();
  });
}

// ---------- controles ----------

function applyTheme() {
  document.documentElement.dataset.theme = prefs.theme;
  document.documentElement.style.setProperty("--scale", String(prefs.scale));
  $("#font-pct").textContent = scalePct(prefs.scale);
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
  board.hidden = store.view !== "kanban";
  boardEmpty.hidden = true;
  orgEl.hidden = store.view !== "mapa";
  todayEl.hidden = store.view !== "hoy";
  document.body.dataset.view = store.view;
  if (store.view === "hoy") void loadToday();
  render();
}

/** @param {string} view */
function setView(view) {
  if (!VIEWS.includes(view) || prefs.view === view) return;
  prefs.view = view;
  savePrefs();
  applyView();
}

/** Lleva los controles del menú al estado de las preferencias. */
function syncControls() {
  /** @type {HTMLInputElement} */ ($("#f-active")).checked = prefs.active;
  /** @type {HTMLInputElement} */ ($("#f-archived")).checked = prefs.archived;
  /** @type {HTMLSelectElement} */ ($("#f-kind")).value = prefs.kind;
  /** @type {HTMLSelectElement} */ ($("#f-provider")).value = prefs.provider;
}

/** @param {boolean} open */
function setMenu(open) {
  $("#menu").hidden = !open;
  $("#menu-btn").setAttribute("aria-expanded", String(open));
}

/** @param {EventTarget | null} t */
function isTyping(t) {
  return t instanceof HTMLInputElement || t instanceof HTMLSelectElement || t instanceof HTMLTextAreaElement || (t instanceof HTMLElement && t.isContentEditable);
}

function bindControls() {
  const text = /** @type {HTMLInputElement} */ ($("#f-text"));
  let debounce = 0;
  text.addEventListener("input", () => {
    clearTimeout(debounce);
    debounce = window.setTimeout(() => {
      prefs.text = text.value.trim();
      orderMemo.clear();
      render();
    }, 120);
  });
  /** @type {[string, "provider" | "kind"][]} */
  const selects = [
    ["#f-provider", "provider"],
    ["#f-kind", "kind"],
  ];
  for (const [sel, key] of selects) {
    const el = /** @type {HTMLSelectElement} */ ($(sel));
    el.value = prefs[key];
    el.addEventListener("change", () => {
      prefs[key] = el.value;
      orderMemo.clear();
      savePrefs();
      render();
    });
  }
  /** @type {[string, "active" | "archived"][]} */
  const checks = [
    ["#f-active", "active"],
    ["#f-archived", "archived"],
  ];
  for (const [sel, key] of checks) {
    const el = /** @type {HTMLInputElement} */ ($(sel));
    el.checked = prefs[key];
    el.addEventListener("change", () => {
      prefs[key] = el.checked;
      orderMemo.clear();
      savePrefs();
      if (key === "archived") reconnect();
      render();
    });
  }
  const stuckInput = /** @type {HTMLInputElement} */ ($("#f-stuck"));
  stuckInput.value = String(prefs.stuckMin);
  stuckInput.addEventListener("change", () => {
    const v = Math.round(Number(stuckInput.value));
    prefs.stuckMin = Number.isFinite(v) ? Math.min(240, Math.max(2, v)) : 15;
    stuckInput.value = String(prefs.stuckMin);
    savePrefs();
    render();
  });
  $("#menu-btn").addEventListener("click", (e) => {
    e.stopPropagation();
    setMenu($("#menu").hidden);
  });
  document.addEventListener("click", (e) => {
    if (!$("#menu").hidden && !(e.target instanceof Node && $(".menu-wrap").contains(e.target))) setMenu(false);
  });
  scrim.addEventListener("click", () => select(null));
  $("#theme").addEventListener("click", () => {
    prefs.theme = prefs.theme === "auto" ? "light" : prefs.theme === "light" ? "dark" : "auto";
    savePrefs();
    applyTheme();
  });
  $("#font-up").addEventListener("click", () => {
    prefs.scale = Math.min(2, Math.round((prefs.scale + 0.1) * 10) / 10);
    savePrefs();
    applyTheme();
  });
  $("#font-down").addEventListener("click", () => {
    prefs.scale = Math.max(0.8, Math.round((prefs.scale - 0.1) * 10) / 10);
    savePrefs();
    applyTheme();
  });
  for (const btn of document.querySelectorAll(".seg")) {
    btn.addEventListener("click", () => setView(/** @type {HTMLElement} */ (btn).dataset.view ?? "mapa"));
  }
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape") {
      if (!$("#menu").hidden) {
        setMenu(false);
        $("#menu-btn").focus();
      } else if (store.selected) select(null);
      return;
    }
    // Atajos solo fuera del buscador y de los campos de Ajustes, y sin modificadores.
    if (isTyping(e.target) || e.metaKey || e.ctrlKey || e.altKey) return;
    if (e.key === "/") {
      e.preventDefault();
      text.focus();
      return;
    }
    const view = /** @type {Record<string, string>} */ ({ 1: "mapa", 2: "kanban", 3: "hoy" })[e.key];
    if (view) {
      e.preventDefault();
      setView(view);
    }
  });
  // Con el detalle como diálogo modal, el foco no se escapa a lo que tapa.
  document.addEventListener("focusin", (e) => {
    if (!store.selected || mqDesktop.matches) return;
    if (e.target instanceof Node && !detail.contains(e.target) && !$("#menu").contains(e.target)) document.getElementById("detail-title")?.focus({ preventScroll: true });
  });
  for (const mq of [mqMobile, mqDesktop]) {
    mq.addEventListener("change", () => {
      syncDetailMode();
      render();
    });
  }
  document.addEventListener("visibilitychange", () => {
    if (!document.hidden) render();
  });
  board.addEventListener("scroll", updateBoardEdges, { passive: true });
  window.addEventListener("resize", () => {
    if (store.view === "kanban") updateBoardEdges();
  });
  // Altura de la cabecera fija: el detalle acoplado empieza debajo.
  const top = $("#top");
  new ResizeObserver(() => document.documentElement.style.setProperty("--top-h", `${top.offsetHeight}px`)).observe(top);
}

// Refresca los tiempos relativos y las duraciones en marcha sin repintar las tarjetas.
setInterval(() => {
  for (const el of document.querySelectorAll("[data-ago]")) {
    const d = /** @type {HTMLElement} */ (el).dataset;
    const text = `${d.prefix ?? ""}${d.hace !== undefined ? hace(d.ago) : ago(d.ago)}`;
    if (el.textContent !== text) el.textContent = text;
  }
  for (const el of document.querySelectorAll("[data-dur-from]")) {
    const from = Date.parse(/** @type {HTMLElement} */ (el).dataset.durFrom ?? "");
    const last = el.lastChild;
    if (Number.isFinite(from) && last && last.nodeType === Node.TEXT_NODE) last.textContent = fmtDur(Date.now() - from);
  }
  renderStatus();
}, 5000);

// Atascos: dependen de la hora, así que se repinta cada 30 s (solo cambia lo que cruza el umbral).
setInterval(() => {
  if (!document.hidden) render();
}, 30000);

// «Hoy» se refresca solo cada minuto aunque no llegue nada (cambio de día, esperas resueltas).
setInterval(() => {
  if (store.view === "hoy" && !document.hidden) void loadToday();
}, 60000);

buildStats();
buildColumns();
applyTheme();
bindControls();
syncDetailMode();
applyView();
connect();
