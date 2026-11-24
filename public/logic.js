// @ts-check
/**
 * Piezas puras del cliente (sin DOM), para poder probarlas con node --test: la carga de la
 * cronología del detalle, los contadores y los grupos del mapa, los textos, los datos caducados y
 * los vacíos, las preferencias, «Hoy» y los enlaces seguros.
 *
 * @typedef {import("../src/data/types.ts").TimelineItem} TimelineItem
 * @typedef {import("../src/data/types.ts").Today} Today
 * @typedef {import("../src/data/types.ts").TodayEvent} TodayEvent
 * @typedef {import("../src/data/types.ts").SourceState} SourceState
 */

/**
 * Estado de la cronología del detalle.
 * @typedef {{ id: string | null, items: TimelineItem[], hasMore: boolean, loading: boolean, again: boolean, error: string, lastUpdated: string }} TimelineState
 */

/** @returns {TimelineState} */
export function newTimelineState() {
  return { id: null, items: [], hasMore: false, loading: false, again: false, error: "", lastUpdated: "" };
}

/**
 * Carga una página de la cronología del thread de `state.id`: la más nueva (`older` false, que se
 * funde con lo que ya había) o la anterior (`older` true). Si ya hay una carga en curso, no se pierde
 * la petición: al terminar se vuelve a pedir la más nueva. Si al terminar el thread es otro (se
 * cambió de detalle a media carga), se carga la del nuevo.
 *
 * @param {TimelineState} state
 * @param {boolean} older
 * @param {(id: string, before: number | null) => Promise<{ items: TimelineItem[], hasMore: boolean }>} fetchPage
 * @param {() => void} onChange se llama al terminar cada carga (para repintar)
 * @returns {Promise<void>}
 */
export async function loadTimelineInto(state, older, fetchPage, onChange) {
  const id = state.id;
  if (!id) return;
  if (state.loading) {
    if (!older) state.again = true;
    return;
  }
  state.loading = true;
  const before = older && state.items.length ? state.items[state.items.length - 1].ordinal : null;
  try {
    const body = await fetchPage(id, before);
    if (state.id !== id) return;
    if (older) {
      state.items.push(...body.items);
      state.hasMore = body.hasMore;
    } else {
      const known = new Set(state.items.map((i) => i.id));
      const fresh = new Map(body.items.map((i) => [i.id, i]));
      const minOrdinal = body.items.length ? body.items[body.items.length - 1].ordinal : Number.MAX_SAFE_INTEGER;
      const rest = state.items.filter((i) => !fresh.has(i.id) && i.ordinal < minOrdinal);
      for (const item of body.items) if (state.items.length && !known.has(item.id)) /** @type {any} */ (item).isNew = true;
      state.items = [...body.items, ...rest];
      if (!rest.length) state.hasMore = body.hasMore;
    }
    state.error = "";
  } catch (error) {
    if (state.id === id) state.error = `No se pudo cargar la cronología (${error instanceof Error ? error.message : String(error)}). Se reintentará.`;
  } finally {
    state.loading = false;
    const again = state.again || state.id !== id;
    state.again = false;
    onChange();
    if (again && state.id) await loadTimelineInto(state, false, fetchPage, onChange);
  }
}

/** @param {TodayEvent} e */
export function todayKind(e) {
  return e.kind === "wait" ? (e.waitFor === "orquestador" ? "waitOrq" : "waitPablo") : e.kind;
}

/**
 * Totales de «Hoy». Sin filtros de la barra, los del servidor: cuentan todo el día aunque la
 * lista llegue cortada. Con filtros, los sucesos recibidos que los pasan.
 * @param {Pick<Today, "counts">} data @param {TodayEvent[]} shownEvents sucesos que pasan los filtros @param {boolean} filtered
 * @returns {Record<string, number>}
 */
export function todayCounts(data, shownEvents, filtered) {
  if (!filtered) return { ...data.counts };
  /** @type {Record<string, number>} */
  const counts = { start: 0, done: 0, fail: 0, waitPablo: 0, waitOrq: 0 };
  for (const e of shownEvents) counts[todayKind(e)] += 1;
  return counts;
}

/**
 * Cómo acabó una espera, para el texto de «Hoy»: « · sigue pendiente», « · resuelta en 3 min»,
 * « · cancelada», « · caducó» o « · cerrada».
 * @param {TodayEvent} e @param {(ms: number | null) => string} fmtDur
 */
export function waitOutcome(e, fmtDur) {
  const state = e.waitState ?? (e.resolvedAt ? "resolved" : "pending");
  const took = e.resolvedAt ? fmtDur(e.durationMs ?? null) : "";
  switch (state) {
    case "pending":
      return " · sigue pendiente";
    case "resolved":
      return ` · resuelta${took ? ` en ${took}` : ""}`;
    case "cancelled":
      return ` · cancelada${took ? ` tras ${took}` : ""}`;
    case "expired":
      return " · caducó";
    default:
      return " · cerrada";
  }
}

/**
 * Estado de la fuente que llega en un patch o un tick. El servidor solo manda el informe del
 * esquema cuando cambia: si no viene, se conserva el anterior.
 * @param {SourceState | null} prev @param {Omit<SourceState, "schema"> & { schema?: SourceState["schema"] }} next
 * @returns {SourceState}
 */
export function mergeSource(prev, next) {
  return "schema" in next && next.schema !== undefined ? /** @type {SourceState} */ (next) : { ...next, schema: prev?.schema ?? null };
}

/** Solo enlaces http(s): un javascript: o data: de la BD no llega a un href. @param {string} url */
export function safeHref(url) {
  try {
    const u = new URL(url);
    return u.protocol === "https:" || u.protocol === "http:" ? u.href : undefined;
  } catch {
    return undefined;
  }
}

// ---------- contadores y grupos ----------

/**
 * Contadores de arriba, en el orden de las preguntas: qué te espera, qué falla, qué trabaja y qué
 * queda. `col` es la columna del kanban que da el color (y la que se enseña en móvil si no hay nada).
 * @type {{ id: string, title: string, col: import("../src/data/types.ts").Column }[]}
 */
export const STATS = [
  { id: "esperandote", title: "Te espera", col: "esperandote" },
  { id: "problemas", title: "Problemas", col: "error" },
  { id: "trabajando", title: "Trabajando", col: "trabajando" },
  { id: "cola", title: "En cola", col: "cola" },
  { id: "pausa", title: "En pausa", col: "pausa" },
  { id: "hecho", title: "Hecho", col: "hecho" },
];

/**
 * Contador de un agente. «esperaorq» (espera a su orquestador) no es un contador: es el «+N» de
 * «Te espera». Problemas = error, atascado o posible bucle (un atascado sigue en la columna
 * Trabajando del kanban, pero cuenta aquí y no en Trabajando).
 * @param {Pick<import("../src/data/types.ts").Agent, "column" | "waitingOnUser">} a
 * @param {{ stuck: boolean, loop: boolean }} trouble
 * @returns {string}
 */
export function statOf(a, trouble) {
  if (a.waitingOnUser) return a.waitingOnUser.for === "orquestador" ? "esperaorq" : "esperandote";
  if (a.column === "error" || trouble.stuck || trouble.loop) return "problemas";
  return a.column;
}

/** ¿Pasa el filtro de contadores? Vacío = todos; «Te espera» incluye lo que espera a su orquestador. @param {string} stat @param {string[]} wanted */
export function statWanted(stat, wanted) {
  return !wanted.length || wanted.includes(stat) || (stat === "esperaorq" && wanted.includes("esperandote"));
}

/**
 * Grupo de una ficha del mapa: «atencion» si algo de la familia te espera o tiene problemas,
 * «trabajando» si algo está vivo y «quietos» si no.
 * @param {string[]} stats contadores del orquestador y sus hijos vivos @param {boolean} active
 * @returns {"atencion" | "trabajando" | "quietos"}
 */
export function laneGroup(stats, active) {
  if (stats.some((s) => s === "esperandote" || s === "problemas")) return "atencion";
  return active ? "trabajando" : "quietos";
}

/** Orden dentro de una ficha: te espera, problemas, espera a su orquestador, vivo y el resto. @param {string} stat @param {boolean} active */
export function kidRank(stat, active) {
  if (stat === "esperandote") return 0;
  if (stat === "problemas") return 1;
  if (stat === "esperaorq") return 2;
  return active ? 3 : 4;
}

// ---------- textos ----------

/** @param {string} s */
const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * Quita el ámbito del principio de un título de hijo dentro de su ficha: con ámbito
 * «marca/web», «marca/web · Portada» y «web: Portada» pasan a «Portada».
 * Solo si detrás hay un separador y algo más.
 * @param {string} title @param {string} scope
 */
export function stripScope(title, scope) {
  if (!scope) return title;
  const last = scope.slice(scope.lastIndexOf("/") + 1);
  for (const p of new Set([scope, last])) {
    if (!p) continue;
    const m = title.match(new RegExp(`^${escapeRe(p)}\\s*[·:—–|-]\\s+`, "iu"));
    if (m && title.length > m[0].length) return title.slice(m[0].length);
  }
  return title;
}

/** ¿El proyecto repite el ámbito (entero, su primer tramo o el último)? Entonces sobra en la ficha. @param {string} project @param {string} scope */
export function projectRedundant(project, scope) {
  if (!scope) return false;
  const p = project.trim().toLowerCase();
  const s = scope.trim().toLowerCase();
  return p === s || p === s.split("/")[0] || p === s.slice(s.lastIndexOf("/") + 1);
}

/** T3 llama «No project» a los threads sin proyecto. @param {string} title */
export function projectName(title) {
  return title === "No project" ? "Sin proyecto" : title;
}

const compactNf = new Intl.NumberFormat("es-ES", { notation: "compact", maximumFractionDigits: 1 });
const millionsNf = new Intl.NumberFormat("es-ES", { maximumFractionDigits: 0, useGrouping: "always" });

/** «850», «12 mil», «3,2 M», «1.700 M» (no «1,7 mil M»), con espacio duro como Intl. @param {number} n */
export function fmtCount(n) {
  return n >= 999_950_000 ? `${millionsNf.format(n / 1e6)}\u00a0M` : compactNf.format(n);
}

/** Porcentaje del tamaño de letra para Ajustes: 1.2 → «120 %». @param {number} scale */
export function scalePct(scale) {
  return `${Math.round(scale * 100)} %`;
}

// ---------- datos caducados y vacíos ----------

/**
 * ¿Los datos pueden estar caducados? null si están en vivo.
 * @param {"connecting" | "live" | "reconnecting" | "down"} conn @param {SourceState | null} source
 * @returns {{ kind: "panel" | "fuente" | "t3", label: string } | null}
 */
export function staleInfo(conn, source) {
  if (conn === "reconnecting") return { kind: "panel", label: "Sin conexión con el panel" };
  if (source && !source.ok) return { kind: "fuente", label: "Fuente de T3 no disponible" };
  if (source && source.t3Running === false) return { kind: "t3", label: "T3 cerrado" };
  return null;
}

/** Momento de los datos: la última actividad de cualquier agente (ISO), o null. @param {Iterable<{ lastActivityAt: string }>} agents */
export function dataAsOf(agents) {
  let max = "";
  for (const a of agents) if (a.lastActivityAt > max) max = a.lastActivityAt;
  return max || null;
}

/**
 * Por qué una vista está vacía: aún sin conexión, BD ilegible, T3 sin threads, filtros o nada.
 * @param {{ shown: number, total: number, filtered: boolean, conn: string, source: SourceState | null }} s
 * @returns {"conectando" | "bd" | "sin-datos" | "filtros" | "nada" | null}
 */
export function emptyKind(s) {
  if (s.shown > 0) return null;
  if (s.total === 0) {
    if (s.source && !s.source.ok) return "bd";
    if (!s.source) return "conectando";
    return "sin-datos";
  }
  return s.filtered ? "filtros" : "nada";
}

/** ¿Hay filtros de la barra o de contadores puestos? @param {{ text?: string, project?: string, provider?: string, kind?: string, active?: boolean, cols?: string[] }} p */
export function hasFilters(p) {
  return Boolean(p.text || p.project || p.provider || p.kind || p.active || p.cols?.length);
}

// ---------- preferencias ----------

export const PREFS_VERSION = 3;

/**
 * Preferencias guardadas, validadas y migradas. v2: el mapa es la vista por defecto. v3: los
 * contadores responden a preguntas («Error» pasa a «Problemas») y los avisos de configuración
 * salen plegados.
 * @template {Record<string, any>} T
 * @param {unknown} saved @param {T} defaults @returns {T}
 */
export function normalizePrefs(saved, defaults) {
  const s = /** @type {Record<string, any>} */ (saved && typeof saved === "object" ? saved : {});
  /** @type {Record<string, any>} */
  const out = { ...defaults, ...s, text: "" };
  if (s.v !== PREFS_VERSION) {
    if (typeof s.v !== "number" || s.v < 2) out.view = "mapa";
    if (Array.isArray(s.cols)) out.cols = s.cols.map((/** @type {unknown} */ c) => (c === "error" ? "problemas" : c));
    if (out.tab === "error") out.tab = "problemas";
    out.infoOpen = false;
    out.v = PREFS_VERSION;
  }
  delete out.warnOpen;
  const ids = new Set(STATS.map((x) => x.id));
  out.cols = Array.isArray(out.cols) ? [...new Set(out.cols.filter((/** @type {unknown} */ c) => typeof c === "string" && ids.has(c)))] : [];
  if (!ids.has(out.tab)) out.tab = "trabajando";
  if (!["mapa", "kanban", "hoy"].includes(out.view)) out.view = "mapa";
  if (!Number.isFinite(out.stuckMin) || out.stuckMin < 2 || out.stuckMin > 240) out.stuckMin = 15;
  if (!Number.isFinite(out.scale) || out.scale < 0.8 || out.scale > 2) out.scale = 1;
  if (!out.folded || typeof out.folded !== "object") out.folded = {};
  if (!Array.isArray(out.todayKinds)) out.todayKinds = [];
  if (typeof out.infoOpen !== "boolean") out.infoOpen = false;
  return /** @type {T} */ (out);
}

// ---------- «Hoy» ----------

/**
 * Texto de una espera de «Hoy», en presente si sigue pendiente: «Te espera: pregunta · sigue
 * pendiente», «Te esperó: aprobación · resuelta en 3 min».
 * @param {TodayEvent} e @param {(ms: number | null) => string} fmtDur
 */
export function todayWaitText(e, fmtDur) {
  const pending = (e.waitState ?? (e.resolvedAt ? "resolved" : "pending")) === "pending";
  const orq = e.waitFor === "orquestador";
  const who = pending ? (orq ? "Espera a su orquestador" : "Te espera") : orq ? "Esperó a su orquestador" : "Te esperó";
  return `${who}: ${e.detail ?? "petición"}${waitOutcome(e, fmtDur)}`;
}

/**
 * Agrupa los «terminó un turno» seguidos del mismo thread (un orquestador recibe uno por cada
 * hijo que acaba). `events` va de lo más nuevo a lo más viejo; `isTurn` dice si el thread es de
 * nivel superior.
 * @param {TodayEvent[]} events @param {(threadId: string) => boolean} isTurn
 * @returns {{ e: TodayEvent, events: TodayEvent[] }[]} `e` es el más reciente del grupo
 */
export function groupTurns(events, isTurn) {
  /** @type {{ e: TodayEvent, events: TodayEvent[] }[]} */
  const out = [];
  for (const e of events) {
    const prev = out[out.length - 1];
    if (prev && e.kind === "done" && prev.e.kind === "done" && prev.e.threadId === e.threadId && isTurn(e.threadId)) prev.events.push(e);
    else out.push({ e, events: [e] });
  }
  return out;
}

/**
 * Parte una lista ordenada en tramos seguidos con la misma clave (la hora, para los separadores).
 * @template R @param {R[]} rows @param {(r: R) => string | number} keyOf
 * @returns {{ key: string | number, rows: R[] }[]}
 */
export function sections(rows, keyOf) {
  /** @type {{ key: string | number, rows: R[] }[]} */
  const out = [];
  for (const r of rows) {
    const k = keyOf(r);
    const last = out[out.length - 1];
    if (last && last.key === k) last.rows.push(r);
    else out.push({ key: k, rows: [r] });
  }
  return out;
}

/** Favicon según lo que te espera y los problemas (variantes SVG estáticas: la CSP no admite data:). @param {number} waiting @param {number} problems */
export function faviconFor(waiting, problems) {
  if (waiting && problems) return "favicon-espera-error.svg";
  if (waiting) return "favicon-espera.svg";
  if (problems) return "favicon-error.svg";
  return "favicon.svg";
}
