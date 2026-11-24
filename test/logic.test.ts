import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { loadTimelineInto, mergeSource, newTimelineState, safeHref, todayCounts, waitOutcome } from "../public/logic.js";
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

describe("enlaces (logic.js)", () => {
  it("solo http y https llegan a un href", () => {
    assert.equal(safeHref("https://github.com/o/r/pull/1"), "https://github.com/o/r/pull/1");
    assert.equal(safeHref("http://example.com/x"), "http://example.com/x");
    assert.equal(safeHref("javascript:alert(1)"), undefined);
    assert.equal(safeHref("data:text/html,hola"), undefined);
    assert.equal(safeHref("no es una url"), undefined);
  });
});
