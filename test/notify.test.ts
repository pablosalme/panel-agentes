import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { buildTree, classifyWaits, rowToAgent } from "../src/data/model.ts";
import type { Agent, ThreadRow } from "../src/data/types.ts";
import { cleanText, type ExecFileFn, type Notice, Notifier, notifyEnabledFromEnv, osascriptSender, waitsForPablo } from "../src/notify.ts";

const NOW = Date.parse("2030-01-01T12:00:00.000Z");
const iso = (ms: number) => new Date(ms).toISOString();

/** Agente inventado con o sin petición pendiente. */
function agent(id: string, opts: { parent?: string; kind?: string; since?: number; req?: string; title?: string; archived?: boolean } = {}): Agent {
  const row = {
    thread_id: id,
    project_id: "p",
    title: opts.title ?? `Thread ${id}`,
    default_provider: "claudeAgent",
    provider_instance_id: null,
    created_at: iso(NOW - 3600_000),
    updated_at: iso(NOW - 3600_000),
    archived_at: opts.archived ? iso(NOW) : null,
    parent_thread_id: opts.parent ?? null,
    relationship: opts.parent ? "subagent" : null,
    creation_source: opts.parent ? "mcp" : "web",
    pending_request_kind: opts.kind ?? null,
    pending_request_at: opts.kind ? iso(opts.since ?? NOW) : null,
    pending_request_id: opts.kind ? (opts.req ?? `req-${id}`) : null,
    project_title: "Proyecto inventado",
  } as unknown as ThreadRow;
  return rowToAgent(row, NOW);
}

function world(list: Agent[]): Agent[] {
  return classifyWaits(buildTree(list), new Set(["orq"]));
}

function recorder() {
  const sent: Notice[] = [];
  return { sent, send: (n: Notice) => sent.push(n) };
}

describe("Notifier", () => {
  it("al arrancar no repite lo que ya esperaba, salvo lo muy reciente", () => {
    const r = recorder();
    let now = NOW;
    const n = new Notifier(r.send, () => now);
    const agents = world([agent("orq"), agent("viejo", { kind: "user_input", since: NOW - 3600_000 }), agent("nuevo", { kind: "user_input", since: NOW - 30_000 })]);
    n.update(agents);
    assert.deepEqual(r.sent.map((x) => x.threadIds[0]), ["nuevo"]);
    now += 5000;
    n.update(agents);
    assert.equal(r.sent.length, 1, "la misma petición no se repite");
  });

  it("avisa de lo nuevo que espera a Pablo y no de las preguntas de hijos a su orquestador", () => {
    const r = recorder();
    let now = NOW;
    const n = new Notifier(r.send, () => now);
    n.update(world([agent("orq")]));
    now += 1000;
    n.update(
      world([
        agent("orq"),
        agent("hijo-pregunta", { parent: "orq", kind: "user_input" }),
        agent("hijo-aprobacion", { parent: "orq", kind: "command" }),
        agent("raiz", { kind: "user_input" }),
        agent("archivado", { kind: "user_input", archived: true }),
      ]),
    );
    assert.deepEqual(r.sent.map((x) => x.threadIds[0]).sort(), ["hijo-aprobacion", "raiz"]);
    assert.match(r.sent.find((x) => x.threadIds[0] === "raiz")?.message ?? "", /«Thread raiz» te espera: pregunta/);
  });

  it("una petición nueva del mismo thread vuelve a avisar, pero no antes de un minuto", () => {
    const r = recorder();
    let now = NOW;
    const n = new Notifier(r.send, () => now);
    n.update([]);
    n.update(world([agent("a", { kind: "user_input", req: "r1" })]));
    now += 10_000;
    n.update(world([agent("a", { kind: "user_input", req: "r2" })]));
    assert.equal(r.sent.length, 1, "otro id a los 10 s: no repite");
    now += 5000;
    n.update([]);
    now += 60_000;
    n.update(world([agent("a", { kind: "user_input", req: "r3" })]));
    assert.equal(r.sent.length, 2, "pasado el minuto, sí");
  });

  it("la segunda petición del mismo thread en menos de un minuto avisa al pasar el minuto", () => {
    const r = recorder();
    let now = NOW;
    const n = new Notifier(r.send, () => now);
    n.update([]);
    n.update(world([agent("a", { kind: "approval", req: "r1" })]));
    now += 20_000;
    const second = world([agent("a", { kind: "approval", req: "r2" })]);
    n.update(second);
    assert.equal(r.sent.length, 1, "a los 20 s la frena el límite por thread");
    now += 30_000;
    n.update(second);
    assert.equal(r.sent.length, 1, "a los 50 s, todavía no");
    now += 15_000;
    n.update(second);
    assert.equal(r.sent.length, 2, "pasado el minuto, avisa de la que seguía pendiente");
    assert.deepEqual(r.sent[1].keys, ["a|r2"]);
    now += 120_000;
    n.update(second);
    assert.equal(r.sent.length, 2, "y no la repite");
  });

  it("agrupa cuando llegan muchas a la vez", () => {
    const r = recorder();
    const n = new Notifier(r.send, () => NOW);
    n.update([]);
    n.update(world(["a", "b", "c", "d", "e"].map((id) => agent(id, { kind: "user_input" }))));
    assert.equal(r.sent.length, 1);
    assert.equal(r.sent[0].subtitle, "5 cosas nuevas te esperan");
    assert.equal(r.sent[0].keys.length, 5);
  });

  it("el texto pasa por el enmascarado de secretos", () => {
    const r = recorder();
    const n = new Notifier(r.send, () => NOW);
    n.update([]);
    n.update(world([agent("a", { kind: "user_input", title: "Usa sk-ant-abcdefghijklmnop1234 ahora" })]));
    assert.ok(!r.sent[0].message.includes("abcdefghijklmnop"), r.sent[0].message);
    assert.match(r.sent[0].message, /sk-•••/);
  });

  it("desactivado calcula los avisos pero no manda nada", () => {
    const n = new Notifier(null, () => NOW);
    n.update([]);
    const out = n.update(world([agent("a", { kind: "user_input" })]));
    assert.equal(out.length, 1);
    assert.equal(n.enabled, false);
  });

  it("waitsForPablo filtra por destinatario", () => {
    const list = world([agent("orq"), agent("h", { parent: "orq", kind: "user_input" }), agent("r", { kind: "secret_request" })]);
    assert.deepEqual(waitsForPablo(list).map((a) => a.id), ["r"]);
  });
});

describe("notifyEnabledFromEnv", () => {
  it("por defecto activadas en macOS y PANEL_NOTIFY=0 las apaga", () => {
    assert.equal(notifyEnabledFromEnv({}, "darwin").enabled, true);
    assert.equal(notifyEnabledFromEnv({ PANEL_NOTIFY: "0" }, "darwin").enabled, false);
    assert.equal(notifyEnabledFromEnv({ PANEL_NOTIFY: "off" }, "darwin").enabled, false);
    assert.equal(notifyEnabledFromEnv({}, "linux").enabled, false);
  });
});

describe("texto de las notificaciones", () => {
  it("quita los caracteres de control (un byte nulo hacía lanzar a execFile)", () => {
    assert.equal(cleanText("a\u0000b\n\tc\u001b[31m d"), "a b c [31m d");
  });

  it("un título con byte nulo no llega a osascript ni tumba el emisor", () => {
    const calls: string[][] = [];
    const errors: string[] = [];
    const exec: ExecFileFn = (_file, args) => {
      if (args.some((a) => a.includes("\u0000"))) throw new Error("ERR_INVALID_ARG_VALUE");
      calls.push(args);
      return undefined;
    };
    const n = new Notifier(osascriptSender((m) => errors.push(m), exec), () => NOW);
    n.update([]);
    const notices = n.update(world([agent("orq"), agent("nul", { kind: "approval", title: "Título\u0000raro" })]));
    assert.equal(notices.length, 1);
    assert.ok(!notices[0].message.includes("\u0000"));
    assert.equal(calls.length, 1);
    assert.deepEqual(errors, []);
  });

  it("si execFile lanza en síncrono, se registra y no se propaga", () => {
    const errors: string[] = [];
    const send = osascriptSender((m) => errors.push(m), () => {
      throw new Error("fallo síncrono");
    });
    assert.doesNotThrow(() => send({ keys: [], threadIds: [], title: "t", subtitle: "s", message: "m" }));
    assert.match(errors[0], /fallo síncrono/);
  });
});
