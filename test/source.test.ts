import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, before, describe, it } from "node:test";
import { T3Source } from "../src/data/source.ts";
import { seed, T0 } from "./fixtures.ts";

/**
 * BD inventada en WAL (fixtures.ts). Comprueba la consulta SQL real, el modo solo lectura y que
 * los cambios se detectan.
 */
let dir = "";
let agentesDir = "";
let dbPath = "";
let writer: DatabaseSync;

describe("T3Source (BD inventada en WAL)", () => {
  before(() => {
    dir = mkdtempSync(join(tmpdir(), "panel-agentes-test-"));
    dbPath = join(dir, "statev2.sqlite");
    writer = new DatabaseSync(dbPath);
    writer.exec("PRAGMA journal_mode = WAL;");
    seed(writer);
    process.env.T3_DB = dbPath;
    agentesDir = join(dir, "agentes");
    mkdirSync(join(agentesDir, "orquestadores"), { recursive: true });
    writeFileSync(
      join(agentesDir, "orquestadores", "general.md"),
      "# Orquestador · falso\n\n## Mapa\n\n| Ámbito | Thread id |\n|---|---|\n| otro | mcp:launch:0001aa (nota) |\n| perdido | mcp:0000dead0000 |\n",
    );
    writeFileSync(join(agentesDir, "orquestadores", "otro.md"), "# estado inventado\n");
  });

  after(() => {
    writer.close();
    delete process.env.T3_DB;
    rmSync(dir, { recursive: true, force: true });
  });

  it("lee threads, estados, columnas y relaciones", () => {
    const source = new T3Source(dir);
    const snap = source.snapshot();
    source.close();
    assert.equal(snap.source.ok, true);
    const byId = new Map(snap.agents.map((a) => [a.id, a]));
    assert.equal(byId.has("borrado"), false, "los borrados no salen");
    assert.equal(byId.get("viejo")?.archived, true);

    const orq = byId.get("orq");
    assert.equal(orq?.kind, "orquestador");
    assert.equal(orq?.status, "waiting");
    assert.equal(orq?.column, "trabajando");
    assert.deepEqual(orq?.childIds, ["hijo-1", "hijo-2", "sub-2"]);
    assert.equal(orq?.activeChildren, 3, "el subagente nativo en marcha cuenta como hijo activo");
    assert.equal(orq?.pullRequests[0]?.number, 42);
    assert.equal(orq?.pinned, true);

    const h1 = byId.get("hijo-1");
    assert.equal(h1?.kind, "hijo");
    assert.equal(h1?.status, "running");
    assert.equal(h1?.provider, "grok");
    assert.equal(h1?.itemCount, 2);
    assert.match(h1?.now?.text ?? "", /^Comando: npm test --token=•••/);
    assert.deepEqual(h1?.childIds, ["sub-1"]);

    assert.equal(byId.get("hijo-2")?.column, "esperandote");
    assert.equal(byId.get("hijo-2")?.waitingOnUser?.for, "orquestador", "la pregunta de un hijo la contesta su orquestador");
    assert.equal(byId.get("hijo-2")?.waitingOnUser?.requestId, "q1");
    assert.equal(byId.get("sub-1")?.kind, "subagente");
    assert.equal(byId.get("sub-1")?.column, "hecho");
    assert.equal(byId.get("roto")?.column, "error");
    assert.equal(byId.get("roto")?.lastError, "Algo salió mal");
  });

  it("subagentes nativos sin runs: estado y duración del ítem subagent del padre", () => {
    const source = new T3Source(dir);
    const snap = source.snapshot();
    source.close();
    const byId = new Map(snap.agents.map((a) => [a.id, a]));
    const done = byId.get("sub-1");
    assert.equal(done?.status, "completed");
    assert.equal(done?.column, "hecho");
    assert.equal(done?.statusSince, "2030-05-01T09:05:00.000Z");
    assert.equal(done?.metrics.firstStartedAt, "2030-05-01T09:03:00.000Z");
    assert.equal(done?.metrics.lastCompletedAt, "2030-05-01T09:05:00.000Z");
    assert.equal(done?.metrics.busyDoneMs, 120_000);
    assert.equal(done?.metrics.runs, 1);
    const live = byId.get("sub-2");
    assert.equal(live?.status, "running", "no sale «Inactivo» aunque no tenga runs");
    assert.equal(live?.column, "trabajando");
    assert.equal(live?.activityStartedAt, "2030-05-01T09:06:00.000Z");
    assert.equal(live?.lastActivityAt, "2030-05-01T09:06:00.000Z");
  });

  it("cruza los threads con el mapa de orquestadores", () => {
    const source = new T3Source(dir, agentesDir);
    const snap = source.snapshot();
    source.close();
    assert.equal(snap.org.map.ok, true);
    assert.deepEqual(
      snap.org.nodes.map((n) => [n.threadId, n.scope, n.inMap]),
      [
        ["mcp:launch:0001aa", "otro", true],
        ["orq", "falso", false],
      ],
    );
    assert.ok(snap.org.nodes[0].stateUpdatedAt, "mira la fecha del fichero de estado");
    const kinds = snap.org.warnings.map((w) => w.kind).sort();
    assert.deepEqual(kinds, ["map_missing", "not_in_map"]);
  });

  it("sin mapa detecta orquestadores por el título", () => {
    const source = new T3Source(dir, join(dir, "no-hay-agentes"));
    const snap = source.snapshot();
    source.close();
    assert.equal(snap.org.map.ok, false);
    assert.deepEqual(snap.org.nodes.map((n) => n.threadId).sort(), ["mcp:launch:0001aa", "orq"]);
    assert.equal(snap.org.warnings[0].kind, "map_unreadable");
    assert.ok(!snap.org.warnings.some((w) => w.kind === "no_state_file"), "sin carpeta de estado no se avisa de ficheros");
  });

  it("lee las tareas programadas sin prompt ni datos de webhook", () => {
    const source = new T3Source(dir, agentesDir);
    const snap = source.snapshot();
    source.close();
    assert.equal(snap.org.scheduled.length, 1);
    assert.equal(snap.org.scheduled[0].schedule, "cada día 21:00");
    assert.equal(snap.org.scheduled[0].threadId, "orq");
    const json = JSON.stringify(snap);
    for (const secret of ["PROMPT-PRIVADO", "TOKEN-FALSO", "SECRETO-FALSO"]) assert.ok(!json.includes(secret), `no sale ${secret}`);
  });

  it("lista los entornos enlazados sin el secreto ni las direcciones", () => {
    const source = new T3Source(dir, agentesDir);
    const snap = source.snapshot();
    source.close();
    assert.equal(snap.org.environments.length, 1);
    assert.equal(snap.org.environments[0].label, "vps inventada");
    assert.equal(snap.org.environments[0].access, "full");
    const json = JSON.stringify(snap);
    for (const secret of ["NOMBRE-SECRETO-FALSO", "CLAVE-FALSA", "10.99.99.99"]) assert.ok(!json.includes(secret), `no sale ${secret}`);
  });

  it("calcula duraciones y tokens propios y de la familia (sin el otherUsage acumulado)", () => {
    const source = new T3Source(dir, agentesDir);
    const snap = source.snapshot();
    source.close();
    const byId = new Map(snap.agents.map((a) => [a.id, a]));
    const orq = byId.get("orq");
    assert.deepEqual(orq?.metrics.tokens, { input: 3000, cached: 2300, output: 120, turns: 2, measured: 2 });
    assert.deepEqual(orq?.metrics.familyTokens, { input: 3500, cached: 2400, output: 150, turns: 4, measured: 3 });
    assert.equal(byId.get("hijo-1")?.metrics.familyTokens?.input, 500, "hijo-1 tiene un subagente sin turnos");
    assert.equal(orq?.metrics.runs, 1);
    assert.equal(orq?.metrics.firstStartedAt, T0);
    assert.equal(byId.get("hijo-1")?.metrics.lastCompletedAt, null, "sigue en marcha");
    assert.equal(byId.get("hijo-1")?.metrics.loop, null);
  });

  it("señala un posible bucle en un agente en marcha", () => {
    const item = writer.prepare("INSERT INTO orchestration_v2_projection_turn_items VALUES (?, 'hijo-2', 'r-h2-1', NULL, NULL, NULL, NULL, ?, 'command_execution', 'completed', ?, ?)");
    for (let i = 0; i < 9; i++) item.run(`loop-${i}`, 10 + i, T0, JSON.stringify({ input: "sleep 30 && gh run view 7" }));
    const source = new T3Source(dir, agentesDir);
    const snap = source.snapshot();
    source.close();
    assert.deepEqual(snap.agents.find((a) => a.id === "hijo-2")?.metrics.loop, { count: 9, window: 9, label: "Comando «sleep 30 && gh run view 7»" });
  });

  it("arma la cronología de hoy", () => {
    const source = new T3Source(dir, agentesDir);
    const snap = source.snapshot();
    const byId = new Map(snap.agents.map((a) => [a.id, a]));
    const today = source.today(byId, new Set(snap.org.nodes.map((n) => n.threadId)), new Date(T0));
    source.close();
    assert.equal(today.counts.start, 8, "los borrados no cuentan");
    assert.deepEqual(today.events.filter((e) => e.kind === "done").map((e) => e.threadId).sort(), ["orq", "sub-1"], "el final del subagente nativo sale del ítem del padre");
    assert.equal(today.events.find((e) => e.kind === "done" && e.threadId === "sub-1")?.durationMs, 120_000);
    assert.equal(today.events.find((e) => e.kind === "fail")?.detail, "Algo salió mal");
    assert.deepEqual(today.events.filter((e) => e.kind === "wait").map((e) => [e.threadId, e.waitFor]), [["hijo-2", "orquestador"]]);
    assert.deepEqual(today.tokens, { input: 3500, cached: 2400, output: 150, turns: 4, measured: 3 });
    assert.deepEqual(today.missing, []);
  });

  it("archivados: en caché; se releen si cambia su huella o pasa un minuto", () => {
    const source = new T3Source(dir, agentesDir);
    const t = Date.parse("2030-05-01T10:00:00.000Z");
    const first = source.snapshot(t);
    assert.equal(source.archivedReads, 1);
    assert.equal(first.archivedTotal, 1);
    assert.equal(first.agents.find((a) => a.id === "viejo")?.archived, true, "siguen en el snapshot del servidor");
    source.snapshot(t + 5000);
    assert.equal(source.archivedReads, 1, "sin cambios: no se releen");
    writer.prepare("UPDATE orchestration_v2_projection_threads SET archived_at = ?, updated_at = ? WHERE thread_id = 'roto'").run(T0, "2030-05-01T10:00:05.000Z");
    try {
      const after = source.snapshot(t + 10_000);
      assert.equal(source.archivedReads, 2, "al archivar uno cambia la huella");
      assert.equal(after.agents.find((a) => a.id === "roto")?.archived, true);
      assert.equal(after.agents.filter((a) => a.id === "roto").length, 1, "sin duplicados");
      assert.equal(after.archivedTotal, 2);
    } finally {
      writer.prepare("UPDATE orchestration_v2_projection_threads SET archived_at = NULL, updated_at = ? WHERE thread_id = 'roto'").run(T0);
    }
    const back = source.snapshot(t + 15_000);
    assert.equal(source.archivedReads, 3, "al desarchivar, también");
    assert.equal(back.agents.find((a) => a.id === "roto")?.archived, false);
    source.snapshot(t + 15_000 + 60_000);
    assert.equal(source.archivedReads, 4, "y como mucho cada minuto aunque no cambie");
  });

  it("cuenta los archivados de cada ficha (hijos y descendientes) en el servidor", () => {
    writer.prepare("UPDATE orchestration_v2_projection_threads SET archived_at = ? WHERE thread_id = 'hijo-2'").run(T0);
    try {
      const source = new T3Source(dir, agentesDir);
      const snap = source.snapshot();
      const orq = snap.agents.find((a) => a.id === "orq");
      assert.equal(orq?.archivedKids, 1);
      assert.equal(orq?.archivedBelow, 1);
      assert.equal(snap.agents.find((a) => a.id === "hijo-1")?.archivedBelow, 0);
    } finally {
      writer.prepare("UPDATE orchestration_v2_projection_threads SET archived_at = NULL WHERE thread_id = 'hijo-2'").run();
    }
  });

  it("bucles: solo cuenta el run activo", () => {
    writer.prepare("INSERT INTO orchestration_v2_projection_runs VALUES ('r-h1-0', 'hijo-1', 0, 'x', NULL, 'completed', ?, ?, ?)").run(T0, T0, JSON.stringify({ startedAt: T0 }));
    const item = writer.prepare("INSERT INTO orchestration_v2_projection_turn_items VALUES (?, 'hijo-1', 'r-h1-0', NULL, NULL, NULL, NULL, ?, 'command_execution', 'completed', ?, ?)");
    for (let i = 0; i < 9; i++) item.run(`viejo-${i}`, -20 + i, T0, JSON.stringify({ input: "npm test" }));
    try {
      const source = new T3Source(dir, agentesDir);
      const h1 = source.snapshot().agents.find((a) => a.id === "hijo-1");
      assert.equal(h1?.status, "running");
      assert.equal(h1?.metrics.loop, null, "9 iguales, pero de un run anterior");
    } finally {
      writer.exec("DELETE FROM orchestration_v2_projection_turn_items WHERE turn_item_id LIKE 'viejo-%'; DELETE FROM orchestration_v2_projection_runs WHERE run_id = 'r-h1-0'");
    }
  });

  it("con varias peticiones pendientes elige la más restrictiva aunque sea más vieja", () => {
    const req = writer.prepare("INSERT INTO orchestration_v2_projection_runtime_requests VALUES (?, 'hijo-1', 'n', NULL, ?, 'pending', ?, NULL, '{}')");
    req.run("q-aprob", "command", "2030-05-01T09:00:30.000Z");
    req.run("q-preg", "user_input", "2030-05-01T09:04:00.000Z");
    try {
      const source = new T3Source(dir);
      const snap = source.snapshot();
      source.close();
      const h1 = snap.agents.find((a) => a.id === "hijo-1");
      assert.equal(h1?.waitingOnUser?.rawKind, "command");
      assert.equal(h1?.waitingOnUser?.requestId, "q-aprob");
      assert.equal(h1?.waitingOnUser?.for, "pablo");
    } finally {
      writer.exec("DELETE FROM orchestration_v2_projection_runtime_requests WHERE runtime_request_id IN ('q-aprob', 'q-preg')");
    }
  });

  it("es de solo lectura: no puede escribir", () => {
    const source = new T3Source(dir);
    source.withDb((db) => {
      assert.throws(() => db.exec("INSERT INTO projection_projects VALUES ('x', 'x', 'x')"), /readonly|read-only|query_only|attempt to write/i);
    });
    assert.equal(source.isOpen, false, "la conexión se cierra al terminar");
  });

  it("no deja la conexión abierta entre recálculos", () => {
    const source = new T3Source(dir);
    source.snapshot();
    assert.equal(source.isOpen, false);
    assert.equal(source.opens, 1);
  });

  it("detecta cambios de otro proceso con la huella", () => {
    const source = new T3Source(dir);
    const first = source.fingerprint();
    writer.prepare("UPDATE orchestration_v2_projection_runs SET status = 'completed', completed_at = ? WHERE run_id = 'r-h1-1'").run(T0);
    const second = source.fingerprint();
    assert.notEqual(first, second);
    const snap = source.snapshot();
    assert.equal(snap.agents.find((a) => a.id === "hijo-1")?.status, "completed");
    source.close();
  });

  it("si la BD no existe lo dice sin romperse", () => {
    process.env.T3_DB = join(dir, "no-existe.sqlite");
    const source = new T3Source(dir);
    const snap = source.snapshot();
    assert.equal(snap.source.ok, false);
    assert.match(snap.source.error ?? "", /ENOENT|no such file/i);
    assert.equal(snap.agents.length, 0);
    process.env.T3_DB = dbPath;
  });

  it("pagina la cronología por ordinal", () => {
    const source = new T3Source(dir);
    const page = source.timeline("hijo-1", Number.MAX_SAFE_INTEGER, 10);
    assert.deepEqual(
      page.map((i) => i.type),
      ["command_execution", "subagent"],
      "los checkpoints no salen",
    );
    assert.deepEqual(source.timeline("hijo-1", 1, 10).map((i) => i.type), ["subagent"]);
    assert.deepEqual(source.timeline("hijo-1", 0, 10), []);
    source.close();
  });
});

describe("T3Source: huella en la carpeta de T3", () => {
  let tdir = "";
  let db = "";
  const deadPid = () => spawnSync("/usr/bin/true").pid as number;
  const runtime = (pid: number) => writeFileSync(join(tdir, "server-runtime.json"), JSON.stringify({ pid, serverVersion: "0.1.11" }));
  const files = () => readdirSync(tdir).sort();

  before(() => {
    tdir = mkdtempSync(join(tmpdir(), "panel-agentes-huella-"));
    db = join(tdir, "statev2.sqlite");
    const w = new DatabaseSync(db);
    w.exec("PRAGMA journal_mode = WAL;");
    seed(w);
    w.close(); // T3 cerrado: al cerrar la última conexión desaparecen -wal y -shm
    process.env.T3_DB = db;
  });

  after(() => {
    delete process.env.T3_DB;
    rmSync(tdir, { recursive: true, force: true });
  });

  it("con T3 cerrado no crea -wal ni -shm y no reabre la BD si no cambia", () => {
    runtime(deadPid());
    assert.deepEqual(files(), ["server-runtime.json", "statev2.sqlite"]);
    const source = new T3Source(tdir, join(tdir, "agentes"));
    const first = source.snapshot();
    assert.equal(first.source.ok, true);
    assert.equal(first.source.t3Running, false);
    assert.ok(first.agents.some((a) => a.id === "orq"));
    assert.deepEqual(files(), ["server-runtime.json", "statev2.sqlite"], "immutable: sin ficheros nuevos");
    assert.equal(source.opens, 1);
    const fp = source.fingerprint();
    const second = source.snapshot();
    assert.equal(source.opens, 1, "T3 cerrado y la BD igual: no se abre");
    assert.equal(second.agents.length, first.agents.length);
    assert.equal(source.fingerprint(), fp);
    assert.equal(source.isOpen, false);
  });

  it("cuando T3 vuelve, vuelve a leer", () => {
    const source = new T3Source(tdir, join(tdir, "agentes"));
    runtime(deadPid());
    source.snapshot();
    source.snapshot();
    assert.equal(source.opens, 1);
    const before = source.fingerprint();
    runtime(process.pid); // «T3» arrancado: un pid vivo
    assert.notEqual(source.fingerprint(), before, "la huella cambia con el estado de T3");
    const snap = source.snapshot();
    assert.equal(snap.source.t3Running, true);
    assert.equal(source.opens, 2);
    source.snapshot();
    assert.equal(source.opens, 3, "con T3 abierto se lee en cada recálculo");
  });

  it("si se sustituye el fichero de la BD (otro inodo), lo detecta y lee el nuevo", () => {
    runtime(deadPid());
    const source = new T3Source(tdir, join(tdir, "agentes"));
    assert.ok(!source.snapshot().agents.some((a) => a.id === "nuevo"));
    const before = source.fingerprint();
    const tmp = join(tdir, "nueva.sqlite");
    const w = new DatabaseSync(tmp);
    w.exec("PRAGMA journal_mode = WAL;");
    seed(w);
    w.prepare("INSERT INTO orchestration_v2_projection_threads VALUES ('nuevo', 'p1', 'Thread nuevo', 'claudeAgent', 'full-access', 'default', NULL, ?, ?, NULL, NULL, ?, 'claudeAgent')").run(T0, T0, JSON.stringify({ lineage: {} }));
    w.close();
    renameSync(tmp, db);
    assert.notEqual(source.fingerprint(), before);
    assert.ok(source.snapshot().agents.some((a) => a.id === "nuevo"), "lee la BD nueva aunque T3 siga cerrado");
  });
});
