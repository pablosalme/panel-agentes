import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  addTokens,
  buildToday,
  busyMs,
  callSignature,
  detectLoop,
  durationMs,
  emptyTokens,
  familyTokens,
  startOfToday,
  stuckMs,
  type ToolCallRow,
  tokensFromRow,
  totalTokens,
  waitState,
} from "../src/data/metrics.ts";
import { buildTree, classifyWaits, rowToAgent } from "../src/data/model.ts";
import type { Agent, ThreadRow } from "../src/data/types.ts";

const NOW = Date.parse("2030-03-01T12:00:00.000Z");
const iso = (ms: number) => new Date(ms).toISOString();
const MIN = 60_000;

function agent(id: string, extra: Partial<ThreadRow> = {}): Agent {
  return rowToAgent(
    {
      thread_id: id,
      project_id: "p",
      title: `Thread ${id}`,
      default_provider: "claudeAgent",
      created_at: iso(NOW - 3600_000),
      updated_at: iso(NOW - 3600_000),
      archived_at: null,
      parent_thread_id: null,
      relationship: null,
      creation_source: "web",
      ...extra,
    } as unknown as ThreadRow,
    NOW,
  );
}

const tok = (input: number, cached: number, output: number, turns = 1, measured = turns) => ({ input, cached, output, turns, measured });

describe("tokens", () => {
  it("suma entrada y salida; la caché es parte de la entrada", () => {
    const t = tokensFromRow({ turns: 3, measured: 2, input: 1000, cached: 900, output: 40 });
    assert.deepEqual(t, tok(1000, 900, 40, 3, 2));
    assert.equal(totalTokens(t), 1040);
    assert.equal(totalTokens(null), 0);
    assert.deepEqual(addTokens(emptyTokens(), t), t);
    assert.deepEqual(addTokens(t, null), t);
  });

  it("familia: él y sus descendientes, sin cruzar a otro orquestador", () => {
    const agents = buildTree([
      agent("orq"),
      agent("h1", { parent_thread_id: "orq", relationship: "subagent", creation_source: "mcp" }),
      agent("n1", { parent_thread_id: "h1", relationship: "subagent", creation_source: "provider" }),
      agent("otro-orq", { parent_thread_id: "orq", relationship: "subagent", creation_source: "mcp" }),
      agent("h2", { parent_thread_id: "otro-orq", relationship: "subagent", creation_source: "mcp" }),
    ]);
    const byId = new Map(agents.map((a) => [a.id, a]));
    (byId.get("orq") as Agent).metrics.tokens = tok(100, 50, 10);
    (byId.get("h1") as Agent).metrics.tokens = tok(200, 100, 20, 2, 1);
    (byId.get("otro-orq") as Agent).metrics.tokens = tok(1000, 0, 0);
    (byId.get("h2") as Agent).metrics.tokens = tok(1000, 0, 0);
    const fam = familyTokens(byId, "orq", new Set(["otro-orq"]));
    assert.deepEqual(fam.tokens, tok(300, 150, 30, 3, 2));
    assert.equal(fam.members, 3, "orq, h1 y el subagente nativo n1 (sin turnos propios)");
    assert.equal(familyTokens(byId, "n1").tokens, null, "sin datos no inventa ceros");
  });
});

describe("duración y tiempo trabajando", () => {
  const m = { firstStartedAt: iso(NOW - 30 * MIN), lastCompletedAt: iso(NOW - 10 * MIN), busyDoneMs: 12 * MIN };

  it("terminado: del primer inicio al último final", () => {
    assert.equal(durationMs(m, "completed", NOW), 20 * MIN);
    assert.equal(busyMs(m, "completed", null, NOW), 12 * MIN);
  });

  it("en marcha: hasta ahora, y suma el run que está corriendo", () => {
    assert.equal(durationMs(m, "running", NOW), 30 * MIN);
    assert.equal(busyMs(m, "running", iso(NOW - 5 * MIN), NOW), 17 * MIN);
  });

  it("sin runs no hay duración", () => {
    assert.equal(durationMs({ firstStartedAt: null, lastCompletedAt: null }, "idle", NOW), null);
  });
});

describe("atascos", () => {
  const base = { status: "running" as const, waitingOnUser: null, lastActivityAt: iso(NOW - 20 * MIN) };

  it("en marcha y sin actividad nueva más del umbral: atascado", () => {
    assert.equal(stuckMs(base, NOW, 15), 20 * MIN);
    assert.equal(stuckMs(base, NOW, 30), null, "por debajo del umbral, no");
  });

  it("esperar a hijos, a Pablo o estar parado no es estar atascado", () => {
    assert.equal(stuckMs({ ...base, status: "waiting" }, NOW, 15), null);
    assert.equal(stuckMs({ ...base, status: "completed" }, NOW, 15), null);
    assert.equal(stuckMs({ ...base, waitingOnUser: { kind: "pregunta", rawKind: "user_input", since: iso(NOW), requestId: null, for: "pablo", reason: "" } }, NOW, 15), null);
  });

  it("un padre con un subagente vivo en primer plano no está atascado", () => {
    const agents = buildTree([
      agent("padre", { activity_status: "running", has_active_run: 1, last_item_updated_at: iso(NOW - 30 * MIN), updated_at: iso(NOW - 30 * MIN) }),
      agent("sub", { parent_thread_id: "padre", relationship: "subagent", creation_source: "provider", subagent_status: "running", subagent_started_at: iso(NOW - 25 * MIN), subagent_updated_at: iso(NOW - 2 * MIN), updated_at: iso(NOW - 25 * MIN) }),
      agent("solo", { activity_status: "running", has_active_run: 1, last_item_updated_at: iso(NOW - 30 * MIN), updated_at: iso(NOW - 30 * MIN) }),
      agent("hecho", { parent_thread_id: "solo", relationship: "subagent", creation_source: "mcp", presented_status: "completed", last_item_updated_at: iso(NOW - MIN) }),
    ]);
    const by = new Map(agents.map((a) => [a.id, a]));
    assert.equal(by.get("padre")?.liveActivityAt, iso(NOW - 2 * MIN));
    assert.equal(stuckMs(by.get("padre") as Agent, NOW, 15), null, "su subagente sigue haciendo cosas");
    assert.equal(stuckMs(by.get("solo") as Agent, NOW, 15), 30 * MIN, "un hijo ya terminado no cuenta");
  });
});

describe("bucles", () => {
  const call = (cmd: string): ToolCallRow => ({ type: "command_execution", tool: null, sig: JSON.stringify(cmd) });

  it("la misma llamada 8 veces entre las últimas 20 es un posible bucle", () => {
    const calls = [...Array(8).fill(call("gh run view 1")), ...Array(12).fill(0).map((_, i) => call(`ls ${i}`))];
    const loop = detectLoop(calls);
    assert.deepEqual(loop, { count: 8, window: 20, label: "Comando «gh run view 1»" });
  });

  it("7 veces no; y solo cuentan las 20 últimas", () => {
    assert.equal(detectLoop([...Array(7).fill(call("x")), call("y")]), null);
    assert.equal(detectLoop([...Array(20).fill(0).map((_, i) => call(`z${i}`)), ...Array(10).fill(call("x"))]), null);
  });

  it("ediciones: se firman con el fichero y el diff, no con el título", () => {
    const edit = (file: string, diff: string, title: string | null = null): ToolCallRow => ({ type: "file_change", tool: null, sig: title, file_name: file, diff_len: diff.length, diff_head: diff, diff_tail: diff });
    // Grok titula todas «Changed files»: antes eran 10 llamadas «iguales».
    const grok = Array(10).fill(0).map((_, i) => edit(`src/f${i}.ts`, `+linea ${i}`, "Changed files"));
    assert.equal(detectLoop(grok), null);
    assert.notEqual(callSignature(grok[0]), callSignature(grok[1]));
    // La misma edición sin título, 9 veces: antes no contaba (sin título no había firma).
    const same = Array(9).fill(edit("src/app.ts", "-a\n+b"));
    assert.deepEqual(detectLoop(same), { count: 9, window: 9, label: "Edita fichero «src/app.ts»" });
    // Mismo fichero, diffs distintos: no es un bucle.
    assert.equal(detectLoop(Array(9).fill(0).map((_, i) => edit("src/app.ts", `+${i}`))), null);
  });

  it("las llamadas sin argumentos no cuentan y el texto se enmascara", () => {
    assert.equal(detectLoop(Array(10).fill({ type: "web_search", tool: null, sig: null })), null);
    const tool = { type: "dynamic_tool", tool: "mcp__srv__leer", sig: JSON.stringify({ query: "token=abcdefghijklmn" }) };
    const loop = detectLoop(Array(9).fill(tool));
    assert.equal(loop?.label, "leer «token=•••»");
  });
});

describe("hoy", () => {
  const T = "2030-03-01T";
  const agents = classifyWaits(
    buildTree([
      agent("orq", { title: "Orquestador · x" }),
      agent("hijo", { parent_thread_id: "orq", relationship: "subagent", creation_source: "mcp" }),
      agent("raiz"),
    ]),
    new Set(["orq"]),
  );
  const byId = new Map(agents.map((a) => [a.id, a]));
  const today = buildToday(
    {
      since: `${T}00:00:00.000Z`,
      starts: [{ thread_id: "hijo", created_at: `${T}09:00:00.000Z` }],
      runs: [
        { thread_id: "hijo", run_id: "r1", status: "completed", started_at: `${T}09:00:00.000Z`, completed_at: `${T}09:10:00.000Z`, error: null },
        { thread_id: "hijo", run_id: "r2", status: "completed", started_at: `${T}10:00:00.000Z`, completed_at: `${T}10:30:00.000Z`, error: null },
        { thread_id: "raiz", run_id: "r3", status: "failed", started_at: `${T}11:00:00.000Z`, completed_at: `${T}11:01:00.000Z`, error: "Falló con sk-ant-abcdefghijklmnopqrst" },
      ],
      waits: [
        { id: "w1", thread_id: "hijo", kind: "user_input", created_at: `${T}09:05:00.000Z`, resolved_at: `${T}09:07:00.000Z`, status: "resolved" },
        { id: "w2", thread_id: "hijo", kind: "command", created_at: `${T}09:06:00.000Z`, resolved_at: null, status: "pending" },
        { id: "w3", thread_id: "borrado", kind: "user_input", created_at: `${T}09:08:00.000Z`, resolved_at: null, status: "pending" },
      ],
      tokens: tok(10, 5, 1),
      missing: [],
    },
    byId,
    new Set(["orq"]),
    new Date(`${T}12:00:00.000Z`),
  );

  it("cuenta y ordena del más nuevo al más viejo", () => {
    assert.deepEqual(today.counts, { start: 1, done: 1, fail: 1, waitPablo: 2, waitOrq: 1 });
    const ats = today.events.map((e) => e.at);
    assert.deepEqual(ats, [...ats].sort().reverse());
    assert.equal(today.truncated, false);
  });

  it("de cada thread, solo su última finalización; cada fallo, con el error enmascarado", () => {
    const done = today.events.filter((e) => e.kind === "done");
    assert.deepEqual(done.map((e) => [e.threadId, e.at, e.durationMs]), [["hijo", `${T}10:30:00.000Z`, 30 * MIN]]);
    const fail = today.events.find((e) => e.kind === "fail");
    assert.match(fail?.detail ?? "", /sk-•••/);
    assert.ok(!(fail?.detail ?? "").includes("abcdefghij"));
  });

  it("las esperas se clasifican como en el panel y dicen cuánto duraron", () => {
    const waits = today.events.filter((e) => e.kind === "wait");
    const by = new Map(waits.map((e) => [e.at, e]));
    assert.equal(by.get(`${T}09:05:00.000Z`)?.waitFor, "orquestador");
    assert.equal(by.get(`${T}09:05:00.000Z`)?.durationMs, 2 * MIN);
    assert.equal(by.get(`${T}09:06:00.000Z`)?.waitFor, "pablo", "aprobación de comando en un hijo: Pablo");
    assert.equal(by.get(`${T}09:06:00.000Z`)?.resolvedAt, null);
    assert.equal(by.get(`${T}09:08:00.000Z`)?.waitFor, "pablo", "thread que ya no existe: por si acaso, Pablo");
  });

  it("una pregunta de un hijo que tardó más del límite cuenta como que te esperó a ti", () => {
    const t = buildToday(
      {
        since: `${T}00:00:00.000Z`,
        starts: [],
        runs: [],
        waits: [
          { id: "rapida", thread_id: "hijo", kind: "user_input", created_at: `${T}09:00:00.000Z`, resolved_at: `${T}09:09:00.000Z`, status: "resolved" },
          { id: "lenta", thread_id: "hijo", kind: "user_input", created_at: `${T}10:00:00.000Z`, resolved_at: `${T}10:25:00.000Z`, status: "resolved" },
        ],
        tokens: null,
        missing: [],
      },
      byId,
      new Set(["orq"]),
      new Date(`${T}12:00:00.000Z`),
    );
    const by = new Map(t.events.map((e) => [e.at, e.waitFor]));
    assert.equal(by.get(`${T}09:00:00.000Z`), "orquestador");
    assert.equal(by.get(`${T}10:00:00.000Z`), "pablo");
    assert.deepEqual([t.counts.waitOrq, t.counts.waitPablo], [1, 1]);
  });

  it("respeta el estado de la petición: cancelada o caducada no sigue pendiente", () => {
    const t = buildToday(
      {
        since: `${T}00:00:00.000Z`,
        starts: [],
        runs: [],
        waits: [
          { id: "p", thread_id: "raiz", kind: "user_input", created_at: `${T}08:00:00.000Z`, resolved_at: null, status: "pending" },
          { id: "c", thread_id: "raiz", kind: "user_input", created_at: `${T}08:01:00.000Z`, resolved_at: null, status: "cancelled" },
          { id: "e", thread_id: "raiz", kind: "user_input", created_at: `${T}08:02:00.000Z`, resolved_at: null, status: "expired" },
          { id: "r", thread_id: "raiz", kind: "user_input", created_at: `${T}08:03:00.000Z`, resolved_at: `${T}08:04:00.000Z`, status: "resolved" },
          { id: "k", thread_id: "hijo", kind: "user_input_request", created_at: `${T}08:05:00.000Z`, resolved_at: null, status: "failed" },
        ],
        tokens: null,
        missing: [],
      },
      byId,
      new Set(["orq"]),
      new Date(`${T}12:00:00.000Z`),
    );
    const by = new Map(t.events.map((e) => [e.at, e]));
    assert.equal(by.get(`${T}08:00:00.000Z`)?.waitState, "pending");
    assert.equal(by.get(`${T}08:01:00.000Z`)?.waitState, "cancelled");
    assert.equal(by.get(`${T}08:02:00.000Z`)?.waitState, "expired");
    assert.equal(by.get(`${T}08:03:00.000Z`)?.waitState, "resolved");
    assert.equal(by.get(`${T}08:05:00.000Z`)?.waitState, "closed");
    assert.equal(by.get(`${T}08:05:00.000Z`)?.waitFor, "orquestador", "una cerrada sin fecha no escala por tiempo");
    assert.equal(waitState("waiting"), "pending");
    assert.equal(waitState("completed"), "resolved");
  });

  it("startOfToday es la medianoche local", () => {
    const now = new Date(2030, 2, 1, 15, 30);
    assert.equal(startOfToday(now), new Date(2030, 2, 1, 0, 0, 0, 0).toISOString());
  });
});
