import assert from "node:assert/strict";
import { describe, it } from "node:test";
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
  projectName,
  projectRedundant,
  safeHref,
  scalePct,
  sections,
  staleInfo,
  statOf,
  statWanted,
  stripScope,
  todayCounts,
  todayWaitText,
  waitOutcome,
} from "../public/logic.js";
import type { SourceState, TimelineItem, TodayEvent } from "../src/data/types.ts";

const item = (id: string, ordinal: number): TimelineItem => ({ id, ordinal, type: "x", status: "completed", icon: "dot", label: id, summary: "", startedAt: null, updatedAt: "2030-01-01T00:00:00.000Z" });

/** Respuestas que el test resuelve a mano, en el orden que quiera. */
function controlledFetch() {
  const calls: { id: string; before: number | null; resolve: (v: { items: TimelineItem[]; hasMore: boolean }) => void }[] = [];
  const fetchPage = (id: string, before: number | null) => new Promise<{ items: TimelineItem[]; hasMore: boolean }>((resolve) => calls.push({ id, before, resolve }));
  return { calls, fetchPage };
}

const flush = () => new Promise((r) => setImmediate(r));

describe("cronología del detalle (logic.js)", () => {
  it("si se cambia de thread a media carga, al terminar carga la del nuevo", async () => {
    const state = newTimelineState();
    const { calls, fetchPage } = controlledFetch();
    state.id = "A";
    const done = loadTimelineInto(state, false, fetchPage, () => {});
    // Cambio de detalle mientras carga A (lo que hace select()).
    state.id = "B";
    state.items = [];
    void loadTimelineInto(state, false, fetchPage, () => {});
    assert.equal(calls.length, 1, "la segunda petición espera a la primera");
    calls[0].resolve({ items: [item("a1", 1)], hasMore: false });
    await flush();
    assert.equal(calls.length, 2, "al terminar la de A, pide la de B");
    assert.equal(calls[1].id, "B");
    calls[1].resolve({ items: [item("b1", 1), item("b0", 0)], hasMore: false });
    await done;
    assert.deepEqual(state.items.map((i) => i.id), ["b1", "b0"], "la de B no se queda vacía ni con lo de A");
  });

  it("un refresco que llega a media carga no se pierde", async () => {
    const state = newTimelineState();
    const { calls, fetchPage } = controlledFetch();
    state.id = "A";
    const done = loadTimelineInto(state, false, fetchPage, () => {});
    void loadTimelineInto(state, false, fetchPage, () => {}); // llega un patch con cambios
    calls[0].resolve({ items: [item("a1", 1)], hasMore: false });
    await flush();
    assert.equal(calls.length, 2, "se vuelve a pedir al terminar");
    calls[1].resolve({ items: [item("a2", 2), item("a1", 1)], hasMore: false });
    await done;
    assert.deepEqual(state.items.map((i) => i.id), ["a2", "a1"]);
    assert.equal(state.loading, false);
  });

  it("pagina hacia atrás desde el último ordinal", async () => {
    const state = newTimelineState();
    state.id = "A";
    state.items = [item("a5", 5), item("a4", 4)];
    let asked: number | null = -1;
    await loadTimelineInto(state, true, async (_id, before) => {
      asked = before;
      return { items: [item("a3", 3)], hasMore: false };
    }, () => {});
    assert.equal(asked, 4);
    assert.deepEqual(state.items.map((i) => i.id), ["a5", "a4", "a3"]);
  });
});

describe("«Hoy» (logic.js)", () => {
  const ev = (extra: Partial<TodayEvent>): TodayEvent => ({ at: "2030-01-01T10:00:00.000Z", kind: "wait", threadId: "t", detail: "pregunta", ...extra });
  const fmt = (ms: number | null) => `${Math.round((ms ?? 0) / 60_000)} min`;

  it("sin filtros usa los totales del servidor, no los de la lista cortada", () => {
    const data = { counts: { start: 700, done: 5, fail: 1, waitPablo: 2, waitOrq: 0 } };
    const cut = [ev({ kind: "start" })];
    assert.equal(todayCounts(data, cut, false).start, 700);
    assert.equal(todayCounts(data, cut, true).start, 1, "con filtros, lo que pasa el filtro");
  });

  it("una petición cancelada o caducada no «sigue pendiente»", () => {
    assert.equal(waitOutcome(ev({ waitState: "pending", resolvedAt: null }), fmt), " · sigue pendiente");
    assert.equal(waitOutcome(ev({ waitState: "resolved", resolvedAt: "2030-01-01T10:03:00.000Z", durationMs: 180_000 }), fmt), " · resuelta en 3 min");
    assert.equal(waitOutcome(ev({ waitState: "cancelled", resolvedAt: null }), fmt), " · cancelada");
    assert.equal(waitOutcome(ev({ waitState: "expired", resolvedAt: null }), fmt), " · caducó");
    assert.equal(waitOutcome(ev({ waitState: "closed", resolvedAt: null }), fmt), " · cerrada");
  });
});

describe("estado de la fuente (logic.js)", () => {
  it("si el tick no trae el informe del esquema, se conserva el anterior", () => {
    const src = (extra: Record<string, unknown>) => ({ ok: true, error: null, dbPath: "/x", t3Running: true, environmentId: null, checkedAt: "", ...extra }) as unknown as SourceState;
    const prev = src({ schema: { summary: "conforme" } });
    const { schema: _s, ...lite } = src({ ok: false });
    assert.deepEqual(mergeSource(prev, lite).schema, { summary: "conforme" });
    assert.equal(mergeSource(prev, lite).ok, false);
    assert.deepEqual(mergeSource(prev, src({ schema: { summary: "distinto" } })).schema, { summary: "distinto" });
    assert.equal(mergeSource(null, lite).schema, null);
  });
});

describe("contadores y grupos del mapa (logic.js)", () => {
  const wait = (forWho: "pablo" | "orquestador") => ({ kind: "pregunta", rawKind: "user_input", since: "", requestId: null, for: forWho, reason: "" });
  const calm = { stuck: false, loop: false };

  it("cada agente cae en un solo contador, con las esperas y los problemas primero", () => {
    assert.equal(statOf({ column: "esperandote", waitingOnUser: wait("pablo") }, calm), "esperandote");
    assert.equal(statOf({ column: "esperandote", waitingOnUser: wait("orquestador") }, calm), "esperaorq");
    assert.equal(statOf({ column: "error", waitingOnUser: null }, calm), "problemas");
    assert.equal(statOf({ column: "trabajando", waitingOnUser: null }, { stuck: true, loop: false }), "problemas", "un atascado no cuenta como trabajando");
    assert.equal(statOf({ column: "trabajando", waitingOnUser: null }, { stuck: false, loop: true }), "problemas");
    assert.equal(statOf({ column: "trabajando", waitingOnUser: null }, calm), "trabajando");
    assert.equal(statOf({ column: "hecho", waitingOnUser: null }, calm), "hecho");
  });

  it("el filtro «Te espera» incluye lo que espera a su orquestador", () => {
    assert.equal(statWanted("esperaorq", ["esperandote"]), true);
    assert.equal(statWanted("esperaorq", ["problemas"]), false);
    assert.equal(statWanted("hecho", []), true, "sin filtro, todo");
    assert.equal(statWanted("trabajando", ["problemas", "trabajando"]), true);
  });

  it("las fichas se agrupan por urgencia", () => {
    assert.equal(laneGroup(["hecho", "esperandote"], true), "atencion");
    assert.equal(laneGroup(["trabajando", "problemas"], true), "atencion");
    assert.equal(laneGroup(["hecho", "esperaorq"], true), "trabajando", "lo que espera a su orquestador no te espera a ti");
    assert.equal(laneGroup(["hecho", "pausa"], false), "quietos");
    assert.deepEqual(
      [
        ["hecho", false],
        ["trabajando", true],
        ["esperaorq", true],
        ["problemas", false],
        ["esperandote", true],
      ].map(([s, active]) => kidRank(s as string, active as boolean)),
      [4, 3, 2, 1, 0],
    );
  });
});

describe("textos (logic.js)", () => {
  it("quita el ámbito del título de los hijos solo si va seguido de un separador", () => {
    assert.equal(stripScope("marca/web · Revisar la portada", "marca/web"), "Revisar la portada");
    assert.equal(stripScope("web · Migrar el formulario", "marca/web"), "Migrar el formulario");
    assert.equal(stripScope("Panel-Agentes: mejoras", "panel-agentes"), "mejoras");
    assert.equal(stripScope("lab-t3code-telemetria", "lab"), "lab-t3code-telemetria", "sin separador, se deja");
    assert.equal(stripScope("Otra cosa · web", "marca/web"), "Otra cosa · web");
    assert.equal(stripScope("web · ", "web"), "web · ", "no deja un título vacío");
    assert.equal(stripScope("a.b (x) · y", "a.b (x)"), "y", "el ámbito no se lee como expresión regular");
  });

  it("el proyecto sobra si repite el ámbito", () => {
    assert.equal(projectRedundant("agencia", "agencia"), true);
    assert.equal(projectRedundant("marca", "marca/web"), true);
    assert.equal(projectRedundant("No project", "general"), false);
    assert.equal(projectRedundant("lab", ""), false);
  });

  it("traduce «No project» y formatea los tokens grandes sin «mil M»", () => {
    assert.equal(projectName("No project"), "Sin proyecto");
    assert.equal(projectName("lab"), "lab");
    assert.equal(fmtCount(850), "850");
    assert.equal(fmtCount(12_000), "12\u00a0mil");
    assert.equal(fmtCount(3_200_000), "3,2\u00a0M");
    assert.equal(fmtCount(1_700_000_000), "1.700\u00a0M");
    assert.equal(fmtCount(12_345_000_000), "12.345\u00a0M");
    assert.equal(scalePct(1.2), "120 %");
  });
});

describe("datos caducados y vacíos (logic.js)", () => {
  const src = (extra: Record<string, unknown>) => ({ ok: true, error: null, schema: null, dbPath: "/x", t3Running: true, environmentId: null, checkedAt: "", ...extra }) as SourceState;

  it("con T3 cerrado, la fuente caída o sin conexión, los datos están caducados", () => {
    assert.equal(staleInfo("live", src({})), null);
    assert.equal(staleInfo("live", src({ t3Running: false }))?.label, "T3 cerrado");
    assert.equal(staleInfo("live", src({ ok: false }))?.kind, "fuente");
    assert.equal(staleInfo("reconnecting", src({}))?.kind, "panel");
    assert.equal(staleInfo("connecting", null), null);
    assert.equal(dataAsOf([{ lastActivityAt: "2030-01-01T10:00:00Z" }, { lastActivityAt: "2030-01-01T12:00:00Z" }]), "2030-01-01T12:00:00Z");
    assert.equal(dataAsOf([]), null);
  });

  it("distingue sin datos, BD ilegible y filtros", () => {
    const base = { shown: 0, total: 0, filtered: false, conn: "live", source: src({}) };
    assert.equal(emptyKind({ ...base, shown: 3, total: 3 }), null);
    assert.equal(emptyKind({ ...base, source: null, conn: "connecting" }), "conectando");
    assert.equal(emptyKind({ ...base, source: src({ ok: false }) }), "bd");
    assert.equal(emptyKind(base), "sin-datos");
    assert.equal(emptyKind({ ...base, total: 5, filtered: true }), "filtros");
    assert.equal(emptyKind({ ...base, total: 5 }), "nada");
    assert.equal(hasFilters({ text: "", project: "", cols: [] }), false);
    assert.equal(hasFilters({ cols: ["problemas"] }), true);
    assert.equal(hasFilters({ active: true }), true);
  });
});

describe("preferencias (logic.js)", () => {
  const defaults = { text: "", v: 3, view: "mapa", cols: [] as string[], tab: "trabajando", scale: 1, stuckMin: 15, folded: {}, todayKinds: [] as string[], infoOpen: false };

  it("migra de la v2: Error pasa a Problemas y los avisos salen plegados", () => {
    const out = normalizePrefs({ v: 2, view: "kanban", cols: ["error", "hecho", "inventado"], tab: "error", warnOpen: true, text: "x" }, defaults);
    assert.deepEqual(out.cols, ["problemas", "hecho"]);
    assert.equal(out.tab, "problemas");
    assert.equal(out.view, "kanban");
    assert.equal(out.infoOpen, false);
    assert.equal("warnOpen" in out, false);
    assert.equal(out.text, "", "la búsqueda no se recuerda");
  });

  it("valida lo guardado y admite hasta el 200 % de letra", () => {
    assert.equal(normalizePrefs({ v: 3, scale: 2 }, defaults).scale, 2);
    assert.equal(normalizePrefs({ v: 3, scale: 2.5 }, defaults).scale, 1);
    assert.equal(normalizePrefs({ v: 3, view: "raro", tab: "nada", stuckMin: 1 }, defaults).view, "mapa");
    assert.equal(normalizePrefs({ v: 3, infoOpen: true }, defaults).infoOpen, true, "en la v3 se respeta");
    assert.deepEqual(normalizePrefs(null, defaults).cols, []);
    assert.equal(normalizePrefs({ v: 1, view: "kanban" }, defaults).view, "mapa");
  });
});

describe("«Hoy»: textos, turnos y horas (logic.js)", () => {
  const ev = (extra: Partial<TodayEvent>): TodayEvent => ({ at: "2030-01-01T10:00:00.000Z", kind: "done", threadId: "t", detail: null, ...extra });
  const fmt = (ms: number | null) => `${Math.round((ms ?? 0) / 60_000)} min`;

  it("una espera pendiente va en presente", () => {
    assert.equal(todayWaitText(ev({ kind: "wait", detail: "pregunta", waitFor: "pablo", waitState: "pending" }), fmt), "Te espera: pregunta · sigue pendiente");
    assert.equal(todayWaitText(ev({ kind: "wait", detail: "pregunta", waitFor: "orquestador", waitState: "pending" }), fmt), "Espera a su orquestador: pregunta · sigue pendiente");
    assert.equal(todayWaitText(ev({ kind: "wait", detail: "aprobación", waitFor: "pablo", waitState: "resolved", resolvedAt: "x", durationMs: 180_000 }), fmt), "Te esperó: aprobación · resuelta en 3 min");
  });

  it("agrupa los turnos seguidos del mismo thread de nivel superior", () => {
    const list = [ev({ threadId: "o" }), ev({ threadId: "o" }), ev({ threadId: "o" }), ev({ threadId: "h" }), ev({ threadId: "h" }), ev({ kind: "fail", threadId: "o" }), ev({ threadId: "o" })];
    const rows = groupTurns(list, (id) => id === "o");
    assert.deepEqual(
      rows.map((r) => [r.e.threadId, r.e.kind, r.events.length]),
      [
        ["o", "done", 3],
        ["h", "done", 1],
        ["h", "done", 1],
        ["o", "fail", 1],
        ["o", "done", 1],
      ],
      "los hijos no se agrupan y un fallo corta el grupo",
    );
  });

  it("parte la lista por horas sin reordenar", () => {
    assert.deepEqual(
      sections([14, 14, 13, 11, 11], (n) => n).map((s) => [s.key, s.rows.length]),
      [
        [14, 2],
        [13, 1],
        [11, 2],
      ],
    );
  });

  it("elige el favicon según lo que te espera y los problemas", () => {
    assert.equal(faviconFor(0, 0), "favicon.svg");
    assert.equal(faviconFor(2, 0), "favicon-espera.svg");
    assert.equal(faviconFor(0, 1), "favicon-error.svg");
    assert.equal(faviconFor(1, 1), "favicon-espera-error.svg");
  });
});

describe("enlaces (logic.js)", () => {
  it("solo http y https llegan a un href", () => {
    assert.equal(safeHref("https://github.com/o/r/pull/1"), "https://github.com/o/r/pull/1");
    assert.equal(safeHref("http://example.com/x"), "http://example.com/x");
    assert.equal(safeHref("javascript:alert(1)"), undefined);
    assert.equal(safeHref("data:text/html,hola"), undefined);
    assert.equal(safeHref("no es una url"), undefined);
  });
});
