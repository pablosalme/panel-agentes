import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, before, describe, it } from "node:test";
import { T3Source } from "../src/data/source.ts";

/**
 * BD inventada con el subconjunto de tablas de T3 que lee el panel. Comprueba la consulta SQL
 * real, el modo solo lectura y que los cambios se detectan.
 */
const SCHEMA = `
CREATE TABLE orchestration_v2_projection_threads (thread_id TEXT PRIMARY KEY, project_id TEXT NOT NULL, title TEXT NOT NULL,
  default_provider TEXT NOT NULL, runtime_mode TEXT NOT NULL, interaction_mode TEXT NOT NULL, active_provider_thread_id TEXT,
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL, archived_at TEXT, deleted_at TEXT, payload_json TEXT NOT NULL, provider_instance_id TEXT);
CREATE TABLE projection_projects (project_id TEXT PRIMARY KEY, title TEXT NOT NULL, workspace_root TEXT NOT NULL);
CREATE TABLE orchestration_v2_projection_thread_item_counts (thread_id TEXT PRIMARY KEY, item_count INTEGER NOT NULL);
CREATE TABLE orchestration_v2_projection_runs (run_id TEXT PRIMARY KEY, thread_id TEXT NOT NULL, ordinal INTEGER NOT NULL,
  provider TEXT NOT NULL, provider_thread_id TEXT, status TEXT NOT NULL, requested_at TEXT NOT NULL, completed_at TEXT, payload_json TEXT NOT NULL);
CREATE TABLE orchestration_v2_projection_runtime_requests (runtime_request_id TEXT PRIMARY KEY, thread_id TEXT NOT NULL, node_id TEXT NOT NULL,
  provider_turn_id TEXT, kind TEXT NOT NULL, status TEXT NOT NULL, created_at TEXT NOT NULL, resolved_at TEXT, payload_json TEXT NOT NULL);
CREATE TABLE orchestration_v2_projection_turn_items (turn_item_id TEXT PRIMARY KEY, thread_id TEXT NOT NULL, run_id TEXT, node_id TEXT,
  provider_thread_id TEXT, provider_turn_id TEXT, parent_item_id TEXT, ordinal INTEGER NOT NULL, type TEXT NOT NULL, status TEXT NOT NULL,
  updated_at TEXT NOT NULL, payload_json TEXT NOT NULL);
CREATE TABLE orchestration_v2_projection_provider_threads (provider_thread_id TEXT PRIMARY KEY, thread_id TEXT, provider TEXT NOT NULL,
  status TEXT NOT NULL, updated_at TEXT NOT NULL, payload_json TEXT NOT NULL);
CREATE TABLE scheduled_tasks (task_id TEXT PRIMARY KEY, title TEXT NOT NULL, prompt TEXT NOT NULL, enabled INTEGER NOT NULL,
  schedule_json TEXT NOT NULL, project_id TEXT NOT NULL, thread_id TEXT, next_run_at TEXT, last_run_at TEXT, last_run_status TEXT NOT NULL,
  webhook_token TEXT, webhook_secret TEXT);
CREATE TABLE projection_thread_pull_requests (thread_id TEXT NOT NULL, host TEXT NOT NULL, repository TEXT NOT NULL, number INTEGER NOT NULL,
  url TEXT NOT NULL, source TEXT NOT NULL, linked_at TEXT NOT NULL, snapshot_json TEXT, stack_json TEXT, PRIMARY KEY (thread_id, host, repository, number));
`;

const T0 = "2030-05-01T09:00:00.000Z";

function thread(id: string, title: string, payload: Record<string, unknown>, extra: { archived?: boolean; deleted?: boolean; provider?: string } = {}) {
  return {
    id,
    title,
    provider: extra.provider ?? "claudeAgent",
    archived: extra.archived ? T0 : null,
    deleted: extra.deleted ? T0 : null,
    payload: JSON.stringify({ modelSelection: { model: "modelo-falso" }, creationSource: "web", lineage: { parentThreadId: null, relationshipToParent: null }, ...payload }),
  };
}

let dir = "";
let agentesDir = "";
let dbPath = "";
let writer: DatabaseSync;

function seed(db: DatabaseSync) {
  db.exec(SCHEMA);
  db.prepare("INSERT INTO projection_projects VALUES (?, ?, ?)").run("p1", "Proyecto falso", "/tmp/falso");
  const insertThread = db.prepare(
    "INSERT INTO orchestration_v2_projection_threads VALUES (?, 'p1', ?, ?, 'full-access', 'default', NULL, ?, ?, ?, ?, ?, ?)",
  );
  const threads = [
    thread("orq", "Orquestador · falso", { pinnedAt: T0 }),
    thread("hijo-1", "Hijo trabajando", { creationSource: "mcp", lineage: { parentThreadId: "orq", relationshipToParent: "subagent", rootThreadId: "orq" } }, { provider: "grok" }),
    thread("hijo-2", "Hijo con pregunta", { creationSource: "mcp", lineage: { parentThreadId: "orq", relationshipToParent: "subagent", rootThreadId: "orq" } }),
    thread("sub-1", "Subagente nativo", { creationSource: "provider", lineage: { parentThreadId: "hijo-1", relationshipToParent: "subagent", rootThreadId: "orq" } }),
    thread("viejo", "Thread archivado", {}, { archived: true }),
    thread("borrado", "Thread borrado", {}, { deleted: true }),
    thread("roto", "Thread que falló", {}),
    thread("mcp:launch:0001aa", "Orquestador · otro", { pinnedAt: T0 }),
  ];
  for (const t of threads) insertThread.run(t.id, t.title, t.provider, T0, T0, t.archived, t.deleted, t.payload, t.provider);

  const run = db.prepare("INSERT INTO orchestration_v2_projection_runs VALUES (?, ?, ?, 'x', NULL, ?, ?, ?, ?)");
  run.run("r-orq-1", "orq", 1, "completed", T0, T0, JSON.stringify({ startedAt: T0 }));
  run.run("r-h1-1", "hijo-1", 1, "running", T0, null, JSON.stringify({ startedAt: T0 }));
  run.run("r-h2-1", "hijo-2", 1, "running", T0, null, JSON.stringify({ startedAt: T0 }));
  run.run("r-sub-1", "sub-1", 1, "completed", T0, T0, JSON.stringify({ startedAt: T0 }));
  run.run("r-roto-1", "roto", 1, "failed", T0, T0, JSON.stringify({ startedAt: T0 }));

  const item = db.prepare("INSERT INTO orchestration_v2_projection_turn_items VALUES (?, ?, ?, NULL, NULL, NULL, NULL, ?, ?, ?, ?, ?)");
  item.run("i1", "orq", "r-orq-1", 1, "subagent", "running", T0, JSON.stringify({ title: "Hijo trabajando", childThreadId: "hijo-1" }));
  item.run("i2", "hijo-1", "r-h1-1", 1, "command_execution", "running", "2030-05-01T09:01:00.000Z", JSON.stringify({ input: "npm test --token=abcdefghijk" }));
  item.run("i3", "hijo-1", "r-h1-1", 2, "checkpoint", "completed", "2030-05-01T09:02:00.000Z", JSON.stringify({}));
  item.run("i4", "roto", "r-roto-1", 1, "error", "failed", T0, JSON.stringify({ failure: { message: "Algo salió mal" } }));

  db.prepare("INSERT INTO scheduled_tasks VALUES ('st1', 'Revisión falsa', 'PROMPT-PRIVADO', 1, ?, 'p1', 'orq', ?, NULL, 'pending', 'TOKEN-FALSO', 'SECRETO-FALSO')").run(
    JSON.stringify({ type: "fixed_time", timeOfDay: "21:00" }),
    "2030-05-01T19:00:00.000Z",
  );
  db.prepare("INSERT INTO orchestration_v2_projection_runtime_requests VALUES ('q1', 'hijo-2', 'n', NULL, 'user_input', 'pending', ?, NULL, '{}')").run(T0);
  db.prepare("INSERT INTO orchestration_v2_projection_thread_item_counts VALUES ('hijo-1', 2)").run();
  db.prepare(
    "INSERT INTO projection_thread_pull_requests VALUES ('orq', 'github.com', 'org/repo', 42, 'https://example.invalid/pr/42', 'manual', ?, ?, NULL)",
  ).run(T0, JSON.stringify({ state: "open" }));
}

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
    assert.deepEqual(orq?.childIds, ["hijo-1", "hijo-2"]);
    assert.equal(orq?.activeChildren, 2);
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
    assert.equal(byId.get("sub-1")?.kind, "subagente");
    assert.equal(byId.get("sub-1")?.column, "hecho");
    assert.equal(byId.get("roto")?.column, "error");
    assert.equal(byId.get("roto")?.lastError, "Algo salió mal");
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

  it("es de solo lectura: no puede escribir", () => {
    const source = new T3Source(dir);
    source.snapshot();
    // Acceso interno solo para el test: intentar una escritura con la conexión del lector.
    const db = (source as unknown as { db: DatabaseSync }).db;
    assert.throws(() => db.exec("INSERT INTO projection_projects VALUES ('x', 'x', 'x')"), /readonly|read-only|query_only|attempt to write/i);
    source.close();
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
      ["command_execution"],
      "los checkpoints no salen",
    );
    assert.deepEqual(source.timeline("hijo-1", 1, 10), []);
    source.close();
  });
});
