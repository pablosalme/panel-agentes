// @ts-check
/**
 * Piezas puras del cliente (sin DOM), para poder probarlas con node --test: la carga de la
 * cronología del detalle, los contadores y el texto de las esperas de «Hoy» y los enlaces seguros.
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
