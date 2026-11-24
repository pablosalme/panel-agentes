// @ts-check
/**
 * Panel de agentes: cliente. Recibe el estado por SSE (/api/events) y pinta los contadores,
 * el kanban agrupado por familias, la vista de árbol y el cajón de detalle. Solo lectura.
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

// ---------- constantes ----------

/** @type {{ id: Column, title: string, short: string }[]} */
const COLUMNS = [
  { id: "cola", title: "En cola", short: "Cola" },
  { id: "trabajando", title: "Trabajando", short: "En curso" },
  { id: "esperandote", title: "Esperándote", short: "Para ti" },
  { id: "pausa", title: "En pausa", short: "Pausa" },
  { id: "hecho", title: "Hecho", short: "Hecho" },
  { id: "error", title: "Error", short: "Error" },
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
  /** @type {string | null} */
  hover: null,
  view: "mapa",
  rendered: false,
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
    theme: "auto",
    scale: 1,
    /** Versión de las preferencias: la 2 trae el mapa como vista por defecto. */
    v: 2,
    view: "mapa",
    /** Avisos de configuración desplegados. */
    warnOpen: true,
    /** Filtro por estado en escritorio y tableta (vacío = todos). @type {string[]} */
    cols: [],
    /** Columna visible en móvil. */
    tab: "trabajando",
    /** Familias plegadas o desplegadas a mano. @type {Record<string, boolean>} */
    folded: {},
    /** Minutos sin actividad nueva para dar a un agente en marcha por atascado. */
    stuckMin: 15,
    /** Filtro de la vista «Hoy» por tipo de suceso (vacío = todos). @type {string[]} */
    todayKinds: [],
  };
  try {
    const saved = JSON.parse(localStorage.getItem("panel-agentes") ?? "{}");
    const out = { ...defaults, ...saved, text: "" };
    if (saved.v !== 2) {
      out.view = "mapa";
      out.v = 2;
    }
    if (!Array.isArray(out.cols)) out.cols = [];
    if (!out.folded || typeof out.folded !== "object") out.folded = {};
    if (!COLUMNS.some((c) => c.id === out.tab)) out.tab = "trabajando";
    if (out.view !== "kanban" && out.view !== "mapa" && out.view !== "hoy") out.view = "mapa";
    if (!Number.isFinite(out.stuckMin) || out.stuckMin < 2 || out.stuckMin > 240) out.stuckMin = 15;
    if (!Array.isArray(out.todayKinds)) out.todayKinds = [];
    return out;
  } catch {
    return defaults;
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

/** @param {string | null | undefined} iso */
function clock(iso) {
  if (!iso) return "—";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "—";
  const sameDay = d.toDateString() === new Date().toDateString();
  const time = d.toLocaleTimeString("es-ES", { hour: "2-digit", minute: "2-digit" });
  return sameDay ? time : `${d.toLocaleDateString("es-ES", { day: "2-digit", month: "2-digit" })} ${time}`;
}

/** @param {string | null | undefined} iso */
function fullDate(iso) {
  if (!iso) return "—";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "—";
  const rel = ago(iso);
  return `${d.toLocaleString("es-ES")} (${rel === "ahora" ? "ahora" : `hace ${rel}`})`;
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
    const hay = [a.title, a.projectTitle, a.model, providerInfo(a.provider).label, a.id, a.now?.text, KIND_LABEL[a.kind], STATUS_LABEL[a.status]]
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

/** Milisegundos sin actividad nueva si está atascado; 0 si no. @param {Agent} a */
function stuckFor(a) {
  if (!WORKING.has(a.status) || a.waitingOnUser) return 0;
  const idle = Date.now() - Date.parse(a.lastActivityAt);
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

const compactNf = new Intl.NumberFormat("es-ES", { notation: "compact", maximumFractionDigits: 1 });
const pctNf = new Intl.NumberFormat("es-ES", { style: "percent", maximumFractionDigits: 0 });

/** @param {TokenTotals | null | undefined} t */
function tokenTotal(t) {
  return t ? t.input + t.output : 0;
}

/** «850», «12 mil», «3,2 M», «1,7 mil M». @param {number} n */
function fmtCount(n) {
  return n >= 1e9 ? `${new Intl.NumberFormat("es-ES", { maximumFractionDigits: 1 }).format(n / 1e9)} mil M` : compactNf.format(n);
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

/** Pistas de atasco o bucle de un agente, para iconos y tooltips. @param {Agent} a */
function troubleOf(a) {
  const stuck = stuckFor(a);
  const loop = a.metrics.loop;
  return {
    stuck,
    stuckText: stuck ? `Sin actividad nueva desde hace ${fmtDur(stuck)}${a.now?.text ? ` (${a.now.text})` : ""}` : "",
    loop,
    loopText: loop ? `Posible bucle: ${loop.label} ${loop.count} veces en las últimas ${loop.window} llamadas` : "",
  };
}

// ---------- tarjetas ----------

/** @param {Agent} a */
function providerChip(a) {
  const info = providerInfo(a.provider);
  return h("span", { class: "chip", style: { "--prov": info.color }, title: `${info.label}${a.model ? ` · ${a.model}` : ""}` }, [shortModel(a.model) || info.label]);
}

/**
 * Rellena una tarjeta compacta: tipo, título, estado y una línea de iconos.
 * @param {HTMLElement} el @param {Agent} a @param {number} foldable hijos en la misma columna @param {boolean} folded
 */
function fillCard(el, a, foldable, folded) {
  const keepEnter = el.classList.contains("enter");
  el.className = ["card", `kind-${a.kind}`, waitsPablo(a) ? "waits-user" : "", waitsOrq(a) ? "waits-orq" : "", a.archived ? "archived" : "", store.selected === a.id ? "selected" : "", keepEnter ? "enter" : ""]
    .filter(Boolean)
    .join(" ");
  el.dataset.col = a.column;
  el.setAttribute("aria-label", `${KIND_LABEL[a.kind]}: ${a.title}. ${a.waitingOnUser ? waitLabel(a) : STATUS_LABEL[a.status] ?? a.status}`);
  const parent = getAgent(a.parentId);
  const node = orgNode(a.id);
  const roleLabel = node?.role === "supervisor" ? "Supervisor" : node?.role === "general" ? "Orquestador general" : KIND_LABEL[a.kind];
  const kindTitle = `${roleLabel}${parent ? ` de «${parent.title}»` : ""}${a.orphan ? " (su padre ya no existe)" : ""}`;
  const shownTitle = a.kind === "orquestador" ? a.title.replace(/^Orquestador\s*·\s*/u, "") : a.title;

  const status = [];
  if (waitsPablo(a)) status.push(h("span", { title: `${waitLabel(a)} · ${a.waitingOnUser?.reason ?? ""}` }, [icon("bell", "ico wait-ico")]));
  else if (waitsOrq(a)) status.push(h("span", { title: `${waitLabel(a)} · ${a.waitingOnUser?.reason ?? ""}` }, [icon("bell", "ico wait-orq-ico")]));
  else if (a.column === "trabajando") status.push(h("span", { class: "live-dot", title: STATUS_LABEL[a.status] ?? a.status }));
  const trouble = troubleOf(a);
  if (trouble.stuck) status.push(h("span", { title: trouble.stuckText }, [icon("hourglass", "ico stuck-ico")]));
  if (trouble.loop) status.push(h("span", { title: trouble.loopText }, [icon("loop", "ico loop-ico")]));
  if (a.pinned) status.push(h("span", { title: "Fijado" }, [icon("pin", "ico pin-ico")]));

  const meta = [providerChip(a), h("span", { class: "pdot", style: { "--proj": projectColor(a.projectId) }, title: `Proyecto: ${a.projectTitle}` })];
  if (a.childIds.length) {
    const n = a.childIds.length;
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
    h("h3", { class: "t", title: a.title }, [shownTitle]),
    h("span", { class: "st" }, status),
    h("div", { class: "meta" }, meta),
  );
}

/** Tarjeta suelta (árbol y detalle), sin estado guardado. @param {Agent} a */
function buildCard(a) {
  const el = h("article", { tabindex: "0", role: "button", "data-id": a.id });
  fillCard(el, a, 0, false);
  el.addEventListener("click", () => select(a.id));
  el.addEventListener("keydown", (e) => {
    if (e.key === "Enter" || e.key === " ") {
      e.preventDefault();
      select(a.id);
    }
  });
  return el;
}

// ---------- kanban ----------

const board = $("#board");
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
    const card = h("article", { tabindex: "0", role: "button", "data-id": id });
    card.addEventListener("mouseenter", () => setHover(id));
    card.addEventListener("mouseleave", () => setHover(null));
    card.addEventListener("click", () => select(id));
    card.addEventListener("keydown", (e) => {
      if (e.target !== card) return;
      if (e.key === "Enter" || e.key === " ") {
        e.preventDefault();
        select(id);
      }
    });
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
  const mobile = mqMobile.matches;
  const visible = [...store.agents.values()].filter(matches);
  /** @type {Map<Column, Agent[]>} */
  const byCol = new Map(COLUMNS.map((c) => [c.id, []]));
  for (const a of visible) byCol.get(a.column)?.push(a);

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
      const parentTitle = a.parentId ? store.agents.get(a.parentId)?.title : "";
      const key = `${JSON.stringify(a)}|${kids.length}|${folded}|${parentTitle}|${store.selected === a.id}|${orgNode(a.id)?.role}|${stuckFor(a) > 0}|${prefs.stuckMin}`;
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
    const chosen = prefs.cols.includes(col.id);
    parts.count.textContent = String(n);
    parts.empty.hidden = n > 0;
    parts.col.classList.toggle("has-items", n > 0);
    parts.col.classList.toggle("is-empty", n === 0 && !chosen && !(mobile && prefs.tab === col.id));
    parts.col.classList.toggle("current", prefs.tab === col.id);
    parts.col.hidden = !mobile && prefs.cols.length > 0 && !chosen;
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
}

// ---------- resaltado de familia ----------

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
  for (const [id, g] of groupEls) {
    g.card.classList.toggle("fam", fam?.has(id) ?? false);
    g.card.classList.toggle("selected", id === store.selected);
  }
}

// ---------- mapa de orquestadores ----------

const orgEl = $("#org");
/** Más de 48 h sin actividad en toda la familia y sin nada vivo: «parado». */
const STALE_MS = 48 * 3600 * 1000;
/** Hijos directos que se ven en cada ficha antes de «Ver más». */
const LANE_KIDS = 4;
/** Fichas con «Ver más» desplegado. @type {Set<string>} */
const lanesOpen = new Set();
/** @type {Map<string, { el: HTMLElement, sig: string }>} */
const laneEls = new Map();

const ROLE_TEXT = {
  general: "Altas de proyectos y orquestadores",
  supervisor: "Audita a diario a los orquestadores",
  orquestador: "",
};

const WARN_ICON = {
  map_unreadable: "alert",
  map_missing: "alert",
  map_archived: "archive",
  not_in_map: "alert",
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

/** @param {Agent} a */
function colOk(a) {
  return !prefs.cols.length || prefs.cols.includes(a.column);
}

/** Orden dentro de una ficha: te espera, vivo, y lo más nuevo (por creación: no salta). @param {Agent} x @param {Agent} y */
function laneOrder(x, y) {
  return waitRank(x) - waitRank(y) || (isActive(x) ? 0 : 1) - (isActive(y) ? 0 : 1) || y.createdAt.localeCompare(x.createdAt) || x.id.localeCompare(y.id);
}

/** 0 si te espera, 1 si espera a su orquestador, 2 si nada. @param {Agent} a */
function waitRank(a) {
  return waitsPablo(a) ? 0 : waitsOrq(a) ? 1 : 2;
}

/**
 * Resumen de los hijos al estilo de los orquestadores: «2 en curso · 1 hecho».
 * @param {Agent[]} kids hijos no archivados
 */
function kidsSummary(kids) {
  const n = { espera: 0, esperaOrq: 0, curso: 0, pausa: 0, hecho: 0, error: 0 };
  for (const k of kids) {
    if (waitsPablo(k)) n.espera += 1;
    else if (waitsOrq(k)) n.esperaOrq += 1;
    else if (k.column === "cola" || k.column === "trabajando") n.curso += 1;
    else if (k.column === "pausa") n.pausa += 1;
    else if (k.column === "hecho") n.hecho += 1;
    else n.error += 1;
  }
  const parts = [];
  if (n.espera) parts.push(n.espera === 1 ? "1 te espera" : `${n.espera} te esperan`);
  if (n.esperaOrq) parts.push(n.esperaOrq === 1 ? "1 espera al orquestador" : `${n.esperaOrq} esperan al orquestador`);
  if (n.curso) parts.push(`${n.curso} en curso`);
  if (n.pausa) parts.push(`${n.pausa} en pausa`);
  if (n.hecho) parts.push(plural(n.hecho, "hecho", "hechos"));
  if (n.error) parts.push(`${n.error} con error`);
  const bar = /** @type {[Column, number][]} */ ([
    ["esperandote", n.espera],
    ["esperaorq", n.esperaOrq],
    ["trabajando", n.curso],
    ["pausa", n.pausa],
    ["hecho", n.hecho],
    ["error", n.error],
  ]).filter(([, v]) => v > 0);
  return { text: parts.join(" · "), bar, total: kids.length };
}

/** Ámbito con el tramo padre atenuado: «marca/» + «web». @param {string} scope */
function scopeName(scope) {
  const i = scope.lastIndexOf("/");
  return i > 0 ? [h("span", { class: "pre" }, [scope.slice(0, i + 1)]), h("b", {}, [scope.slice(i + 1)])] : [h("b", {}, [scope])];
}

/**
 * Árbol de hijos de una ficha (tarjetas compactas anidadas).
 * @param {Agent} a @param {(k: Agent) => boolean} show @param {Set<string>} stop @param {number} depth
 * @returns {HTMLElement}
 */
function laneTree(a, show, stop, depth) {
  const card = buildCard(a);
  const kids = depth < 6 ? /** @type {Agent[]} */ (a.childIds.map((id) => store.agents.get(id)).filter((k) => k && !stop.has(k.id) && show(k))).sort(laneOrder) : [];
  if (!kids.length) return card;
  return h("div", { class: "group" }, [card, h("div", { class: "kids" }, kids.map((k) => laneTree(k, show, stop, depth + 1)))]);
}

/**
 * Una ficha: un orquestador (o el General o el Supervisor) con su resumen y sus hijos.
 * @param {Agent} a @param {OrgNode | null} node null para «Sin orquestador» @param {Agent[]} roots hijos directos a enseñar
 * @param {Agent[]} all descendientes (para el resumen) @param {Set<string>} stop
 */
function laneEl(a, node, roots, all, stop) {
  const live = all.filter((k) => !k.archived);
  // Los archivados los cuenta el servidor: el navegador solo los tiene con «Ver archivados».
  const archivedN = a.archivedBelow ?? all.length - live.length;
  const sum = kidsSummary(live);
  const familyActive = isActive(a) || live.some(isActive);
  const last = [a, ...all].reduce((m, k) => (k.lastActivityAt > m ? k.lastActivityAt : m), "");
  const stale = !familyActive && Date.now() - Date.parse(last) > STALE_MS;
  const waiting = (waitsPablo(a) ? 1 : 0) + live.filter(waitsPablo).length;
  const waitingOrq = live.filter(waitsOrq).length;
  const warns = warningsFor(a.id);
  const tasks = scheduledFor(a.id);
  const role = node?.role ?? "orquestador";
  const open = lanesOpen.has(a.id);
  const show = (/** @type {Agent} */ k) => (prefs.archived || !k.archived) && matches(k) && colOk(k);
  const shownRoots = roots.slice(0, open ? roots.length : LANE_KIDS);
  const hidden = roots.length - shownRoots.length;

  const status = [];
  if (waitingOrq) status.push(h("span", { class: "badge wait-orq", title: `${waitingOrq === 1 ? "1 hijo espera" : `${waitingOrq} hijos esperan`} a que el orquestador les conteste` }, [icon("bell"), String(waitingOrq)]));
  if (waiting) status.push(h("span", { class: "badge wait", title: `${waiting} ${waiting === 1 ? "cosa te espera" : "cosas te esperan"}` }, [icon("bell"), String(waiting)]));
  else if (a.column === "trabajando" || a.column === "cola") status.push(h("span", { class: "live-dot", title: STATUS_LABEL[a.status] ?? a.status }));
  if (warns.length) status.push(h("span", { class: "badge warn", title: warns.map((w) => w.text).join("\n") }, [icon("alert")]));
  if (a.pinned) status.push(h("span", { class: "pin-mark", title: "Fijado en T3" }, [icon("pin", "ico pin-ico")]));
  const troubled = [a, ...live].map((k) => ({ k, t: troubleOf(k) })).filter((x) => x.t.stuck || x.t.loop);
  if (troubled.length) {
    const lines = troubled.map(({ k, t }) => `«${k.title}»: ${[t.stuckText, t.loopText].filter(Boolean).join(" · ")}`);
    status.unshift(h("span", { class: "badge trouble", title: lines.join("\n") }, [icon(troubled.some((x) => x.t.loop) ? "loop" : "hourglass"), String(troubled.length)]));
  }

  const sub = [];
  if (ROLE_TEXT[role]) sub.push(h("span", { class: "role" }, [ROLE_TEXT[role]]));
  sub.push(h("span", { class: "proj", title: a.workspaceRoot ?? a.projectTitle }, [h("span", { class: "pdot", style: { "--proj": projectColor(a.projectId) } }), a.projectTitle]));
  sub.push(providerChip(a));
  const famTokens = a.metrics.familyTokens ?? a.metrics.tokens;
  if (famTokens && tokenTotal(famTokens)) {
    const scope = a.metrics.familyTokens ? `Tokens de la familia (${plural(live.length + archivedN + 1, "thread", "threads")})` : "Tokens";
    sub.push(h("span", { class: "chip plain tok", title: `${scope}: ${tokensText(famTokens)}` }, [icon("coins"), fmtTokens(famTokens)]));
  }
  for (const t of tasks) {
    sub.push(h("span", { class: "chip plain", title: `Tarea programada «${t.title}»${t.nextRunAt ? ` · próxima ${fullDate(t.nextRunAt)}` : ""}` }, [icon("calendar"), t.schedule || "programada"]));
  }

  const timeTitle = `Última actividad de la familia: ${fullDate(last)}`;
  const head = h(
    "button",
    { type: "button", class: "lane-head", title: `${a.title} · abrir detalle`, onclick: () => select(a.id) },
    [
      h("span", { class: `k kind-${a.kind}${role === "supervisor" ? " role-supervisor" : ""}` }, [icon(role === "supervisor" ? "shield" : a.kind)]),
      h("span", { class: "lane-name" }, node ? scopeName(role === "supervisor" ? "Supervisor" : node.scope) : [h("b", {}, [a.title])]),
      h("span", { class: "st" }, status),
      stale
        ? h("span", { class: "m stale", title: timeTitle, "data-ago": last, "data-prefix": "parado " }, [`parado ${ago(last)}`])
        : h("span", { class: "m time", title: timeTitle, "data-ago": last }, [ago(last)]),
    ],
  );

  const summary = sum.total
    ? h("div", { class: "lane-sum", title: sum.text }, [
        h(
          "div",
          { class: "sumbar" },
          sum.bar.map(([col, v]) => h("span", { "data-col": col, style: { flex: String(v) } })),
        ),
        h("span", { class: "txt" }, [sum.text]),
        archivedN ? h("span", { class: "arch", title: "Hijos archivados (ocultos)" }, [icon("archive"), String(archivedN)]) : null,
      ])
    : h("div", { class: "lane-sum empty-sum" }, [archivedN ? `Sin hijos vivos · ${plural(archivedN, "archivado", "archivados")}` : "Sin hijos"]);

  const kidsEl = shownRoots.length ? h("div", { class: "lane-kids" }, shownRoots.map((k) => laneTree(k, show, stop, 0))) : null;
  const more =
    hidden > 0 || (open && roots.length > LANE_KIDS)
      ? h(
          "button",
          {
            type: "button",
            class: "lane-more",
            onclick: () => {
              if (open) lanesOpen.delete(a.id);
              else lanesOpen.add(a.id);
              render();
            },
          },
          [open ? "Ver menos" : `Ver ${hidden} más`],
        )
      : null;

  return h(
    "section",
    {
      class: ["lane", `role-${role}`, waiting ? "is-waiting" : "", familyActive ? "is-live" : "", stale ? "is-stale" : "", a.archived ? "archived" : "", store.selected === a.id ? "selected" : ""].filter(Boolean).join(" "),
      "data-col": a.column,
      "data-id": a.id,
    },
    [head, h("div", { class: "lane-sub" }, sub), summary, kidsEl, more],
  );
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
            [
              e.access ? `Acceso: ${e.access}` : "",
              e.lastReachedAt ? `Último contacto: hace ${ago(e.lastReachedAt)}` : "Nunca contactado",
              e.expiresAt ? `Caduca: ${clock(e.expiresAt)}` : "",
            ]
              .filter(Boolean)
              .join(" · "),
          ]),
          e.lastError ? h("div", { class: "env-err" }, [e.lastError]) : null,
        ]),
      ),
    ),
  ]);
}

function renderOrg() {
  const org = store.org;
  const nodes = (org?.nodes ?? []).filter((n) => store.agents.has(n.threadId));
  const stop = new Set(nodes.map((n) => n.threadId));
  const show = (/** @type {Agent} */ k) => (prefs.archived || !k.archived) && matches(k) && colOk(k);
  const textOk = (/** @type {Agent} */ a) => {
    if (!prefs.text) return true;
    const hay = [a.title, a.projectTitle, a.model].join(" ").toLowerCase();
    return prefs.text.toLowerCase().split(/\s+/).every((/** @type {string} */ w) => hay.includes(w));
  };

  /** @type {{ key: string, sig: string, make: () => HTMLElement }[]} */
  const system = [];
  /** @type {{ key: string, sig: string, make: () => HTMLElement }[]} */
  const lanes = [];
  let liveN = 0;
  let staleN = 0;
  for (const node of nodes) {
    const a = /** @type {Agent} */ (store.agents.get(node.threadId));
    const all = descendants(a, stop);
    const roots = /** @type {Agent[]} */ (a.childIds.map((id) => store.agents.get(id)).filter((k) => k && !stop.has(k.id)))
      .filter((k) => show(k) || descendants(k, stop).some(show))
      .sort(laneOrder);
    const anyKid = roots.length > 0;
    if (a.archived && !prefs.archived) continue;
    if (prefs.project && a.projectId !== prefs.project && !anyKid) continue;
    if (prefs.text && !textOk(a) && !anyKid) continue;
    if (prefs.active && !isActive(a) && !anyKid) continue;
    const sig = JSON.stringify([Math.floor(Date.now() / 600000), [a, ...all].map((k) => stuckFor(k) > 0), a, node, roots.map((k) => [k, k.childIds.map((c) => store.agents.get(c))]), all.length, all.filter((k) => !k.archived).map((k) => [k.column, k.waitingOnUser, k.lastActivityAt]), warningsFor(a.id), scheduledFor(a.id), lanesOpen.has(a.id), store.selected, prefs]);
    const entry = { key: a.id, sig, make: () => laneEl(a, node, roots, all, stop) };
    if (node.role === "orquestador") {
      lanes.push(entry);
      if (isActive(a) || all.some((k) => !k.archived && isActive(k))) liveN += 1;
    } else system.push(entry);
  }

  // Threads de nivel superior que no cuelgan de ningún orquestador.
  const loose = /** @type {Agent[]} */ ([...store.agents.values()].filter((a) => !a.parentId && !stop.has(a.id) && (show(a) || descendants(a, stop).some(show)))).sort(laneOrder);
  const archivedTotal = store.archivedTotal;

  /** @param {{ key: string, sig: string, make: () => HTMLElement }} e */
  const reuse = (e) => {
    const old = laneEls.get(e.key);
    if (old && old.sig === e.sig) return old.el;
    const el = e.make();
    laneEls.set(e.key, { el, sig: e.sig });
    return el;
  };
  const sysEls = system.map(reuse);
  const laneNodes = lanes.map(reuse);
  staleN = laneNodes.filter((el) => el.classList.contains("is-stale")).length;
  const looseSig = JSON.stringify([loose, prefs, store.selected]);
  const looseEntry = loose.length
    ? reuse({
        key: "__sueltos",
        sig: looseSig,
        make: () =>
          h("section", { class: "lane role-sueltos" }, [
            h("div", { class: "lane-head static" }, [h("span", { class: "k kind-principal" }, [icon("principal")]), h("span", { class: "lane-name" }, [h("b", {}, ["Sin orquestador"])]), h("span", { class: "m time" }, [String(loose.length)])]),
            h("div", { class: "lane-kids" }, loose.map((k) => laneTree(k, show, stop, 0))),
          ]),
      })
    : null;

  const warns = org?.warnings ?? [];
  const parts = [];
  if (sysEls.length) parts.push(h("div", { class: "org-system" }, sysEls));
  if (warns.length) {
    const sig = JSON.stringify([warns, prefs.warnOpen]);
    parts.push(
      reuse({
        key: "__avisos",
        sig,
        make: () =>
          h("details", { class: "org-warn", ...(prefs.warnOpen ? { open: true } : {}), ontoggle: (/** @type {Event} */ e) => { prefs.warnOpen = /** @type {HTMLDetailsElement} */ (e.currentTarget).open; savePrefs(); } }, [
            h("summary", {}, [icon("alert"), `${warns.length} ${warns.length === 1 ? "aviso" : "avisos"} de configuración`, icon("chevron", "ico chev")]),
            h(
              "ul",
              {},
              warns.map((w) =>
                h("li", {}, [
                  w.threadId
                    ? h("button", { type: "button", onclick: () => select(/** @type {string} */ (w.threadId)) }, [icon(WARN_ICON[w.kind] ?? "alert"), w.text])
                    : h("span", {}, [icon(WARN_ICON[w.kind] ?? "alert"), w.text]),
                ]),
              ),
            ),
          ]),
      }),
    );
  }
  parts.push(
    h("h2", { class: "org-title" }, [
      `Orquestadores · ${lanes.length}`,
      h("span", { class: "org-meta" }, [
        liveN ? h("span", { class: "on" }, [`${liveN} en marcha`]) : null,
        staleN ? h("span", { class: "off" }, [`${staleN} ${staleN === 1 ? "parado" : "parados"}`]) : null,
      ]),
    ]),
  );
  parts.push(laneNodes.length ? h("div", { class: "org-grid" }, laneNodes) : h("p", { class: "empty" }, ["Ningún orquestador con estos filtros"]));
  if (looseEntry) parts.push(h("div", { class: "org-grid loose" }, [looseEntry]));
  const envs = org?.environments ?? [];
  if (envs.length) parts.push(reuse({ key: "__entornos", sig: JSON.stringify([envs, Math.floor(Date.now() / 60000)]), make: () => envSection(envs) }));
  if (archivedTotal && !prefs.archived) {
    parts.push(
      h("p", { class: "org-foot" }, [
        h("button", { type: "button", class: "btn", onclick: () => { prefs.archived = true; savePrefs(); syncControls(); reconnect(); render(); } }, [icon("archive"), `${archivedTotal} archivados ocultos · mostrar`]),
      ]),
    );
  }
  orgEl.replaceChildren(...parts);
  for (const key of [...laneEls.keys()]) if (![...system, ...lanes].some((e) => e.key === key) && !key.startsWith("__")) laneEls.delete(key);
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

/** @param {TodayEvent} e */
function todayKind(e) {
  return e.kind === "wait" ? (e.waitFor === "orquestador" ? "waitOrq" : "waitPablo") : e.kind;
}

/** Texto de un suceso. @param {TodayEvent} e @param {Agent | undefined} a */
function todayText(e, a) {
  const child = a && (a.kind === "hijo" || a.kind === "subagente");
  switch (e.kind) {
    case "start":
      return a?.parentId ? `Arrancó (${KIND_LABEL[a.kind].toLowerCase()} de «${getAgent(a.parentId)?.title ?? "?"}»)` : "Arrancó";
    case "done":
      return `${child ? "Terminó" : "Terminó un turno"}${e.durationMs != null ? ` en ${fmtDur(e.durationMs)}` : ""}`;
    case "fail":
      return `Falló${e.durationMs != null ? ` tras ${fmtDur(e.durationMs)}` : ""}`;
    default: {
      const who = e.waitFor === "orquestador" ? "Esperó a su orquestador" : "Te esperó";
      const how = e.resolvedAt ? ` · resuelta en ${fmtDur(e.durationMs ?? null)}` : " · sigue pendiente";
      return `${who}: ${e.detail ?? "petición"}${how}`;
    }
  }
}

/** Filtros de la barra (proyecto, proveedor, tipo, texto) aplicados a un suceso. @param {Agent | undefined} a */
function todayMatches(a) {
  if (!a) return !prefs.project && !prefs.provider && !prefs.kind && !prefs.text;
  if (prefs.project && a.projectId !== prefs.project) return false;
  if (prefs.provider && a.provider !== prefs.provider) return false;
  if (prefs.kind && a.kind !== prefs.kind) return false;
  if (prefs.text) {
    const hay = [a.title, a.projectTitle, a.model, a.id].join(" ").toLowerCase();
    if (!prefs.text.toLowerCase().split(/\s+/).every((/** @type {string} */ w) => hay.includes(w))) return false;
  }
  return true;
}

function renderToday() {
  const data = todayState.data;
  const sig = JSON.stringify([data?.generatedAt, todayState.error, todayState.loading && !data, prefs.todayKinds, prefs.project, prefs.provider, prefs.kind, prefs.text, store.selected, store.agents.size]);
  if (sig === todayState.sig) return;
  todayState.sig = sig;
  if (!data) {
    todayEl.replaceChildren(h("p", { class: "empty" }, [todayState.error || "Cargando…"]));
    return;
  }
  const events = data.events.filter((e) => todayMatches(getAgent(e.threadId)));
  /** @type {Record<string, number>} */
  const counts = { start: 0, done: 0, fail: 0, waitPablo: 0, waitOrq: 0 };
  for (const e of events) counts[todayKind(e)] += 1;
  const shown = prefs.todayKinds.length ? events.filter((e) => prefs.todayKinds.includes(todayKind(e))) : events;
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

  const rows = shown.map((e) => {
    const a = getAgent(e.threadId);
    const k = /** @type {{ id: string, label: string, icon: string, col: string }} */ (TODAY_KINDS.find((x) => x.id === todayKind(e)));
    return h("li", { class: `ev${store.selected === e.threadId ? " selected" : ""}`, "data-col": k.col, "data-kind": k.id }, [
      h("span", { class: "ev-time", title: fullDate(e.at) }, [clock(e.at)]),
      h("span", { class: "ev-ico" }, [icon(k.icon)]),
      h("div", { class: "ev-body" }, [
        a
          ? h("button", { type: "button", class: "ev-title", title: `${a.title} · abrir detalle`, onclick: () => select(a.id) }, [
              h("span", { class: "pdot", style: { "--proj": projectColor(a.projectId) } }),
              h("span", { class: "k-mini" }, [icon(orgNode(a.id)?.role === "supervisor" ? "shield" : a.kind)]),
              h("span", {}, [a.title]),
            ])
          : h("span", { class: "ev-title gone" }, [`Thread que ya no existe (${e.threadId.slice(0, 24)}…)`]),
        h("span", { class: "ev-what" }, [todayText(e, a)]),
        e.kind === "fail" && e.detail ? h("span", { class: "ev-detail" }, [e.detail]) : null,
      ]),
    ]);
  });

  todayEl.replaceChildren(
    h("div", { class: "today-head" }, [
      h("h2", { class: "org-title" }, [`Hoy · ${day}`, h("span", { class: "org-meta" }, [h("span", {}, [`actualizado ${clock(data.generatedAt)}`])])]),
      h("div", { class: "tchips" }, chips),
      data.missing.length ? h("p", { class: "d-note" }, [`Sin datos de ${data.missing.join(", ")}: el esquema de T3 no los tiene.`]) : null,
      todayState.error ? h("div", { class: "banner error" }, [todayState.error]) : null,
    ]),
    rows.length ? h("ol", { class: "today-list" }, rows) : h("p", { class: "empty" }, [events.length ? "Nada de este tipo con estos filtros" : "Hoy no ha pasado nada todavía"]),
    ...(data.truncated ? [h("p", { class: "d-note" }, ["Se muestran los 600 sucesos más recientes."])] : []),
  );
}

// ---------- cajón de detalle ----------

const detail = $("#detail");
const detailInner = $("#detail-inner");
const scrim = $("#scrim");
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
  const prev = store.selected;
  store.selected = id;
  const open = id !== null;
  detail.classList.toggle("open", open);
  detail.setAttribute("aria-hidden", String(!open));
  scrim.hidden = !open || mqDesktop.matches;
  document.body.classList.toggle("detail-open", open);
  if (id) {
    if (!getAgent(id)) void ensureAgents([id]);
    if (timelineState.id !== id) {
      timelineState.id = id;
      timelineState.items = [];
      timelineState.hasMore = false;
      timelineState.error = "";
      timelineState.lastUpdated = "";
      void loadTimeline(false);
    }
    if (prev !== id) detail.scrollTop = 0;
  } else {
    timelineState.id = null;
    if (prev) groupEls.get(prev)?.card.focus({ preventScroll: true });
  }
  applyFocus();
  renderDetail();
  if (store.view === "mapa") render();
  if (id && !mqMobile.matches) groupEls.get(id)?.card.scrollIntoView({ block: "nearest", inline: "nearest", behavior: mqReduce.matches ? "auto" : "smooth" });
}

/** @param {boolean} older true para la página anterior; false para refrescar la más nueva */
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

/** Solo enlaces http(s): un javascript: o data: de la BD no llega a un href. @param {string} url */
function safeHref(url) {
  try {
    const u = new URL(url);
    return u.protocol === "https:" || u.protocol === "http:" ? u.href : undefined;
  } catch {
    return undefined;
  }
}

/** @param {string} label @param {Node | string | null | undefined} value */
function kv(label, value) {
  return [h("dt", {}, [label]), h("dd", {}, [value ?? "—"])];
}

/** Secciones plegables del detalle que se mantienen abiertas entre repintados. */
const detailOpen = { more: false, archived: false };

/** Papel en la organización, avisos y tareas programadas de un thread. @param {Agent} a */
function orgBox(a) {
  const node = orgNode(a.id);
  const warns = warningsFor(a.id);
  const tasks = (store.org?.scheduled ?? []).filter((t) => t.threadId === a.id);
  if (!node && !warns.length && !tasks.length) return null;
  const role = node?.role === "general" ? "Orquestador general" : node?.role === "supervisor" ? "Supervisor" : "Orquestador";
  return h("div", { class: "d-org" }, [
    node
      ? h("div", { class: "d-row" }, [
          h("span", { class: "chip plain" }, [icon(node.role === "supervisor" ? "shield" : "orquestador"), node.role === "supervisor" ? role : `${role} · ${node.scope}`]),
          h("span", { class: "chip plain", title: "Mapa de orquestadores (general.md)" }, [icon(node.inMap ? "map" : "alert"), node.inMap ? "En el mapa" : "Fuera del mapa"]),
          h("span", { class: "chip plain", title: node.stateUpdatedAt ? `Fichero de estado actualizado: ${fullDate(node.stateUpdatedAt)}` : "Sin fichero de estado" }, [
            icon("edit"),
            node.stateUpdatedAt ? `Estado: ${ago(node.stateUpdatedAt)}` : "Sin estado",
          ]),
        ])
      : null,
    warns.length ? h("ul", { class: "d-warn" }, warns.map((w) => h("li", {}, [icon(WARN_ICON[w.kind] ?? "alert"), w.text]))) : null,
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
    trouble.stuck ? h("p", { class: "trouble-line" }, [icon("hourglass"), `Atascado: ${trouble.stuckText.toLowerCase()}. Umbral: ${prefs.stuckMin} min (Ajustes).`]) : null,
    trouble.loop ? h("p", { class: "trouble-line" }, [icon("loop"), `${trouble.loopText}. Es una pista: un sondeo legítimo también la da.`]) : null,
    items.length ? h("dl", { class: "kv" }, items) : null,
  ]);
}

function closeButton() {
  return h("button", { type: "button", class: "icon-btn d-close", "aria-label": "Cerrar detalle", title: "Cerrar (Esc)", onclick: () => select(null) }, [icon("close")]);
}

function renderDetail() {
  const id = store.selected;
  const a = getAgent(id);
  if (!id) return;
  if (!a) {
    const loading = pendingIds.has(id);
    detailInner.replaceChildren(h("div", { class: "d-head" }, [h("h2", {}, [loading ? "Cargando…" : "Este agente ya no está en T3"]), closeButton()]));
    return;
  }
  const info = providerInfo(a.provider);
  const parent = getAgent(a.parentId);
  // Un padre archivado no llega por SSE: se pide (y luego el suyo, al repintar).
  if (a.parentId && !parent) void ensureAgents([a.parentId]);
  const root = rootOf(a);
  const env = store.source?.environmentId;
  const t3Link = env ? `t3-thread://v2/${encodeURIComponent(env)}/${a.id}` : null;
  const allKids = /** @type {Agent[]} */ (a.childIds.map((cid) => getAgent(cid)).filter(Boolean));
  const byRecent = (/** @type {Agent} */ x, /** @type {Agent} */ y) => waitRank(x) - waitRank(y) || (isActive(x) ? 0 : 1) - (isActive(y) ? 0 : 1) || y.lastActivityAt.localeCompare(x.lastActivityAt);
  const kids = allKids.filter((k) => !k.archived).sort(byRecent);
  const archivedKids = allKids.filter((k) => k.archived).sort(byRecent);
  // Los hijos archivados se piden al abrir su sección (sin «Ver archivados» no llegan por SSE).
  const archivedKidsN = Math.max(a.archivedKids ?? 0, archivedKids.length);
  const loadArchivedKids = () => void ensureAgents(a.childIds.filter((cid) => !getAgent(cid)));
  if (detailOpen.archived && archivedKids.length < archivedKidsN) loadArchivedKids();
  const live = LIVE.has(a.status);
  const nowText = a.status === "waiting" && a.pendingChildren ? `Esperando a ${plural(a.pendingChildren, "hijo", "hijos")}${a.now?.text ? ` · ${a.now.text}` : ""}` : a.now?.text ?? "Sin actividad";

  const tl = timelineState.id === a.id ? timelineState : null;
  const timeline = h(
    "ol",
    { class: "timeline" },
    (tl?.items ?? []).map((item) =>
      h("li", { class: `tl-item ${item.status}${/** @type {any} */ (item).isNew ? " new" : ""}` }, [
        icon(item.icon),
        h("span", { class: "tl-label" }, [
          item.label,
          item.status === "running" || item.status === "pending" || item.status === "waiting" ? h("span", { class: "tl-dot running", title: "En curso" }) : null,
          item.status === "failed" ? h("span", { class: "tl-dot failed", title: "Falló" }) : null,
        ]),
        h("span", { class: "tl-time", title: fullDate(item.updatedAt) }, [clock(item.startedAt ?? item.updatedAt)]),
        item.summary ? h("div", { class: "tl-summary" }, [item.summary]) : null,
      ]),
    ),
  );
  for (const item of tl?.items ?? []) delete (/** @type {any} */ (item).isNew);

  const marks = [a.pinned ? "fijado" : "", a.archived ? "archivado" : "", a.settled ? "asentado" : "", a.snoozed ? "pospuesto" : ""].filter(Boolean).join(", ");
  const more = h("details", { class: "d-section", ...(detailOpen.more ? { open: true } : {}), ontoggle: (/** @type {Event} */ e) => { detailOpen.more = /** @type {HTMLDetailsElement} */ (e.currentTarget).open; } }, [
    h("summary", {}, [icon("chevron"), "Más datos"]),
    h("dl", { class: "kv" }, [
      ...kv("Estado", `${STATUS_LABEL[a.status] ?? a.status} (${a.status})`),
      ...kv("Desde", fullDate(a.statusSince)),
      ...kv("Actividad", fullDate(a.lastActivityAt)),
      ...kv("Proveedor", `${info.label} (${a.providerInstanceId})`),
      ...kv("Modelo", a.model),
      ...kv("Carpeta", a.workspaceRoot ? h("code", {}, [a.workspaceRoot]) : null),
      ...(a.branch ? kv("Rama", h("code", {}, [a.branch])) : []),
      ...(a.worktreePath ? kv("Worktree", h("code", {}, [a.worktreePath])) : []),
      ...kv("Modo", a.runtimeMode),
      ...kv("Creado", `${fullDate(a.createdAt)}${a.createdBy ? ` · ${a.createdBy}` : ""}${a.creationSource ? ` · ${a.creationSource}` : ""}`),
      ...kv("Ítems", String(a.itemCount)),
      ...(marks ? kv("Marcas", marks) : []),
      ...(a.lastError ? kv("Último error", a.lastError) : []),
      ...kv("Id", h("code", {}, [a.id])),
    ]),
  ]);

  const relations = [];
  if (parent) relations.push(buildCard(parent));
  else if (a.parentId) relations.push(h("p", { class: "d-note" }, ["Padre no disponible"]));
  if (root.id !== a.id && root.id !== a.parentId) relations.unshift(buildCard(root));

  detailInner.replaceChildren(
    ...[
      h("div", { class: "d-head" }, [h("span", { class: `k kind-${a.kind}`, title: KIND_LABEL[a.kind] }, [icon(a.kind)]), h("h2", {}, [a.title]), closeButton()]),
      a.waitingOnUser
        ? h("div", { class: `wait-alert${waitsOrq(a) ? " orq" : ""}` }, [
            icon("bell"),
            h("span", {}, [`${waitLabel(a)} · ${clock(a.waitingOnUser.since)}`, h("small", {}, [a.waitingOnUser.reason])]),
          ])
        : null,
      h("div", { class: "d-row" }, [
        h("span", { class: "chip state-chip", "data-col": a.column, title: `Columna: ${COLUMNS.find((c) => c.id === a.column)?.title}` }, [
          waitsPablo(a) ? "Te espera" : waitsOrq(a) ? `Espera a su ${parentWord(a)}` : STATUS_LABEL[a.status] ?? a.status,
        ]),
        h("span", { class: "chip plain", title: `En este estado desde ${fullDate(a.statusSince)}` }, [icon("clock"), ago(a.statusSince)]),
        providerChip(a),
        h("span", { class: "chip", style: { "--prov": projectColor(a.projectId) }, title: a.workspaceRoot ?? a.projectTitle }, [a.projectTitle]),
        orgNode(a.id) ? null : h("span", { class: "chip plain" }, [icon(a.kind), KIND_LABEL[a.kind]]),
        ...a.pullRequests.map((pr) => h("a", { class: "chip plain", href: safeHref(pr.url), target: "_blank", rel: "noopener noreferrer", title: `${pr.repository}#${pr.number}${pr.state ? ` (${pr.state})` : ""}` }, [icon("pr"), `#${pr.number}`])),
      ]),
      orgBox(a),
      h("div", { class: `now${live ? " live" : ""}` }, [icon(a.now?.icon ?? "dot"), h("span", {}, [nowText])]),
      metricsBox(a),
      t3Link ? h("div", { class: "d-actions" }, [h("a", { class: "btn primary", href: t3Link, title: "Abre este thread en T3 Code" }, [icon("external"), "Abrir en T3"])]) : null,
      relations.length ? h("div", { class: "d-section" }, [h("h3", {}, [icon("branch"), "Padre"]), h("div", { class: "rel-list" }, relations)]) : null,
      kids.length ? h("div", { class: "d-section" }, [h("h3", {}, [icon("branch"), `Hijos · ${kids.length}`]), h("div", { class: "rel-list" }, kids.map((k) => buildCard(k)))]) : null,
      archivedKidsN
        ? h("details", { class: "d-section", ...(detailOpen.archived ? { open: true } : {}), ontoggle: (/** @type {Event} */ e) => { detailOpen.archived = /** @type {HTMLDetailsElement} */ (e.currentTarget).open; if (detailOpen.archived) loadArchivedKids(); } }, [
            h("summary", {}, [icon("chevron"), icon("archive"), `Hijos archivados · ${archivedKidsN}`]),
            h("div", { class: "rel-list", style: { "margin-top": "8px" } }, archivedKids.length ? archivedKids.map((k) => buildCard(k)) : [h("p", { class: "d-note" }, ["Cargando…"])]),
          ])
        : null,
      h("div", { class: "d-section" }, [
        h("h3", {}, [icon("clock"), "Cronología"]),
        tl?.error ? h("div", { class: "banner error" }, [tl.error]) : null,
        timeline,
        tl && !tl.items.length && !tl.loading && !tl.error ? h("p", { class: "d-note" }, ["Sin ítems"]) : null,
        tl?.loading && !tl.items.length ? h("p", { class: "d-note" }, ["Cargando…"]) : null,
        tl?.hasMore ? h("button", { type: "button", class: "btn more", disabled: tl.loading, onclick: () => void loadTimeline(true) }, [tl.loading ? "Cargando…" : "Cargar más"]) : null,
      ]),
      more,
    ].filter((x) => x !== null),
  );
}

// ---------- cabecera: contadores, proyectos, estado ----------

const connEl = $("#conn");
const connText = $("#conn-text");
const updatedEl = $("#updated");
const schemaEl = $("#schema-info");
const notifyEl = $("#notify-info");
const envEl = $("#env-info");
const banner = $("#banner");
const statsEl = $("#stats");
const projectsEl = $("#projects");
/** @type {Map<Column, { btn: HTMLElement, n: HTMLElement, plus: HTMLElement }>} */
const statEls = new Map();

function buildStats() {
  for (const col of COLUMNS) {
    const n = h("span", { class: "n" }, ["0"]);
    const plus = h("span", { class: "plus", hidden: true });
    const btn = h("button", { type: "button", class: "stat", "data-col": col.id, title: col.title, "aria-pressed": "false" }, [
      h("span", { class: "nn" }, [n, plus]),
      h("span", { class: "l" }, [h("span", { class: "l-long" }, [col.title]), h("span", { class: "l-short" }, [col.short])]),
    ]);
    btn.addEventListener("click", () => {
      if (tabsMode()) {
        prefs.tab = col.id;
        window.scrollTo({ top: 0 });
      } else {
        prefs.cols = prefs.cols.includes(col.id) ? prefs.cols.filter((/** @type {string} */ c) => c !== col.id) : [...prefs.cols, col.id];
      }
      savePrefs();
      render();
    });
    statsEl.append(btn);
    statEls.set(col.id, { btn, n, plus });
  }
}

/** En móvil y en el kanban, las píldoras son pestañas (una columna cada vez). */
function tabsMode() {
  return mqMobile.matches && store.view === "kanban";
}

function renderStats() {
  const mobile = tabsMode();
  /** @type {Map<string, number>} */
  const counts = new Map();
  let orqWaits = 0;
  for (const a of store.agents.values()) {
    if (!matches(a)) continue;
    if (waitsOrq(a)) orqWaits += 1;
    else counts.set(a.column, (counts.get(a.column) ?? 0) + 1);
  }
  for (const col of COLUMNS) {
    const parts = /** @type {{ btn: HTMLElement, n: HTMLElement, plus: HTMLElement }} */ (statEls.get(col.id));
    const n = counts.get(col.id) ?? 0;
    const extra = col.id === "esperandote" ? orqWaits : 0;
    parts.n.textContent = String(n);
    parts.plus.textContent = extra ? `+${extra}` : "";
    parts.plus.hidden = !extra;
    parts.plus.title = extra ? `${extra === 1 ? "1 hijo espera" : `${extra} hijos esperan`} a su orquestador` : "";
    parts.btn.classList.toggle("zero", n === 0 && !extra);
    parts.btn.classList.toggle("hot", col.id === "esperandote" && n > 0);
    parts.btn.setAttribute("aria-pressed", String(!mobile && prefs.cols.includes(col.id)));
    parts.btn.setAttribute("aria-current", String(mobile && prefs.tab === col.id));
    const what = col.id === "esperandote" ? `Te esperan a ti: ${n}${extra ? ` · esperan a su orquestador: ${extra}` : ""}. ` : "";
    parts.btn.title = `${what}${mobile ? `Ver «${col.title}»` : prefs.cols.includes(col.id) ? `Quitar filtro «${col.title}»` : `Mostrar solo «${col.title}» (suma más de una)`}`;
  }
  statsEl.classList.toggle("filtering", !mobile && prefs.cols.length > 0);
  const waiting = counts.get("esperandote") ?? 0;
  const working = counts.get("trabajando") ?? 0;
  document.title = waiting ? `(${waiting}) Panel de agentes` : working ? `▶ ${working} · Panel de agentes` : "Panel de agentes";
}

function renderProjects() {
  /** @type {Map<string, { title: string, n: number }>} */
  const projects = new Map();
  let total = 0;
  for (const a of store.agents.values()) {
    if (a.archived && !prefs.archived) continue;
    total += 1;
    const p = projects.get(a.projectId) ?? { title: a.projectTitle, n: 0 };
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
  const changedText = store.lastChangeAt ? `Último cambio: ${ago(store.lastChangeAt)}` : "Sin datos aún";
  connEl.dataset.state = state;
  connEl.title = `${text} · ${changedText}`;
  connText.textContent = text;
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
  if (store.conn === "reconnecting") {
    msg = "Sin conexión con el servidor del panel. Reintentando; comprueba que el servicio sigue en marcha («npm run service:status»).";
    kind = "error";
  } else if (src && !src.ok && schema && !schema.compatible) {
    msg = `${schema.summary} Se muestra el último estado conocido.`;
    kind = "error";
  } else if (src && !src.ok) {
    msg = `No se puede leer la base de datos de T3 (${src.error ?? "error desconocido"}). Se muestra el último estado conocido.`;
    kind = "error";
  } else if (schema?.missing.length) {
    msg = schema.summary;
    kind = "warn";
  } else if (src && src.t3Running === false) {
    msg = "T3 Code está cerrado: estos son los últimos datos guardados.";
    kind = "warn";
  }
  banner.hidden = !msg;
  banner.className = `banner ${kind}`;
  banner.replaceChildren(...(msg ? [icon("alert"), h("span", {}, [msg])] : []));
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
    store.source = patch.source;
    store.generatedAt = patch.generatedAt;
    if (patch.upserts.length || patch.removes.length) store.lastChangeAt = Date.now();
    store.lastCheckAt = Date.now();
    render();
    refreshTimelineIfNeeded(patch.upserts);
    if (store.view === "hoy" && (patch.upserts.length || patch.removes.length)) scheduleToday();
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
  board.hidden = store.view !== "kanban";
  orgEl.hidden = store.view !== "mapa";
  todayEl.hidden = store.view !== "hoy";
  document.body.dataset.view = store.view;
  if (store.view === "hoy") void loadToday();
  render();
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
    prefs.scale = Math.min(1.6, Math.round((prefs.scale + 0.1) * 10) / 10);
    savePrefs();
    applyTheme();
  });
  $("#font-down").addEventListener("click", () => {
    prefs.scale = Math.max(0.8, Math.round((prefs.scale - 0.1) * 10) / 10);
    savePrefs();
    applyTheme();
  });
  for (const btn of document.querySelectorAll(".seg")) {
    btn.addEventListener("click", () => {
      prefs.view = /** @type {HTMLElement} */ (btn).dataset.view ?? "mapa";
      savePrefs();
      applyView();
    });
  }
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape") {
      if (!$("#menu").hidden) setMenu(false);
      else select(null);
    }
    if (e.key === "/" && !(document.activeElement instanceof HTMLInputElement) && !(document.activeElement instanceof HTMLSelectElement)) {
      e.preventDefault();
      text.focus();
    }
  });
  for (const mq of [mqMobile, mqDesktop]) {
    mq.addEventListener("change", () => {
      scrim.hidden = !store.selected || mqDesktop.matches;
      render();
    });
  }
  document.addEventListener("visibilitychange", () => {
    if (!document.hidden) render();
  });
}

// Refresca los tiempos relativos y las duraciones en marcha sin repintar las tarjetas.
setInterval(() => {
  for (const el of document.querySelectorAll("[data-ago]")) {
    const d = /** @type {HTMLElement} */ (el).dataset;
    el.textContent = `${d.prefix ?? ""}${ago(d.ago)}`;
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
applyView();
connect();
