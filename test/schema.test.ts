import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, describe, it } from "node:test";
import { checkSchema, EXPECTED, fullSchemaInfo, type SchemaInfo } from "../src/data/schema.ts";
import { T3Source } from "../src/data/source.ts";
import { seed } from "./fixtures.ts";

/** Copia del esquema completo esperado, con lo que cada test quiera quitar. */
function infoWithout(drop: { table: string; column?: string }[]): SchemaInfo {
  const info = fullSchemaInfo();
  for (const d of drop) {
    if (d.column) info.get(d.table)?.delete(d.column);
    else info.set(d.table, new Set());
  }
  return info;
}

const MIGRATION = { id: EXPECTED.migrationId, name: EXPECTED.migrationName };

describe("checkSchema (esquemas inventados)", () => {
  it("con el esquema esperado y la misma versión, todo cuadra", () => {
    const r = checkSchema(fullSchemaInfo(), MIGRATION, EXPECTED.t3Version);
    assert.equal(r.ok, true);
    assert.equal(r.compatible, true);
    assert.deepEqual(r.missing, []);
    assert.deepEqual(r.degraded, []);
    assert.match(r.summary, /conforme/);
  });

  it("dice exactamente qué columna falta y qué deja de funcionar", () => {
    const r = checkSchema(infoWithout([{ table: "orchestration_v2_projection_runs", column: "status" }]), MIGRATION, EXPECTED.t3Version);
    assert.equal(r.ok, false);
    assert.equal(r.compatible, true, "sin runs se puede seguir con lo demás");
    assert.deepEqual(r.missing, [{ table: "orchestration_v2_projection_runs", column: "status", features: ["Estados (runs)"] }]);
    assert.deepEqual(r.degraded, ["Estados (runs)"]);
    assert.match(r.summary, /falta la columna orchestration_v2_projection_runs\.status \(sin Estados \(runs\)\)/);
    assert.match(r.summary, /El resto funciona/);
  });

  it("una tabla que falta se dice una vez, no columna a columna", () => {
    const r = checkSchema(infoWithout([{ table: "scheduled_tasks" }]), MIGRATION, EXPECTED.t3Version);
    assert.deepEqual(r.missing, [{ table: "scheduled_tasks", column: null, features: ["Tareas programadas"] }]);
    assert.match(r.summary, /falta la tabla scheduled_tasks/);
  });

  it("sin la tabla de threads no es compatible", () => {
    const r = checkSchema(infoWithout([{ table: "orchestration_v2_projection_threads" }]), MIGRATION, EXPECTED.t3Version);
    assert.equal(r.compatible, false);
    assert.ok(r.degraded.includes("Threads"));
    assert.match(r.summary, /incompatible/);
    assert.match(r.summary, /falta la tabla orchestration_v2_projection_threads/);
  });

  it("compara la versión de T3 y la migración con las esperadas", () => {
    const r = checkSchema(fullSchemaInfo(), { id: 105, name: "NuevaCosa" }, "0.1.12");
    assert.equal(r.compatible, true);
    assert.equal(r.versionChanged, true);
    assert.equal(r.ok, false);
    assert.deepEqual(r.found, { t3Version: "0.1.12", migrationId: 105, migrationName: "NuevaCosa" });
    assert.match(r.summary, /T3 0\.1\.12 \(probado con 0\.1\.11\)/);
    assert.match(r.summary, /migración 105 «NuevaCosa» \(esperada 102 «ThreadItemCounts»\)/);
    assert.match(r.summary, /están todas/);
  });

  it("sin versión ni migraciones lo dice sin inventar", () => {
    const r = checkSchema(fullSchemaInfo(), null, null);
    assert.equal(r.versionChanged, false);
    assert.match(r.summary, /versión de T3 desconocida, migraciones sin leer/);
  });
});

describe("T3Source con esquemas cambiados (degradación parcial)", () => {
  const dirs: string[] = [];
  after(() => {
    for (const d of dirs) rmSync(d, { recursive: true, force: true });
    delete process.env.T3_DB;
  });

  /** BD inventada completa a la que luego se le quitan tablas o columnas. */
  function makeDb(mutate: string, serverVersion: string = EXPECTED.t3Version) {
    const dir = mkdtempSync(join(tmpdir(), "panel-agentes-schema-"));
    dirs.push(dir);
    const dbPath = join(dir, "statev2.sqlite");
    const db = new DatabaseSync(dbPath);
    db.exec("PRAGMA journal_mode = WAL;");
    seed(db);
    if (mutate) db.exec(mutate);
    db.close();
    writeFileSync(join(dir, "server-runtime.json"), JSON.stringify({ pid: 2 ** 22 + 12345, serverVersion }));
    process.env.T3_DB = dbPath;
    return new T3Source(dir, join(dir, "sin-agentes"));
  }

  it("sin la columna status de runs sigue listando threads, todos sin estado", () => {
    const source = makeDb("ALTER TABLE orchestration_v2_projection_runs DROP COLUMN status;");
    const snap = source.snapshot();
    source.close();
    assert.equal(snap.source.ok, true);
    assert.ok(snap.agents.length > 0);
    assert.ok(snap.agents.every((a) => a.status === "idle"));
    assert.equal(snap.agents.find((a) => a.id === "hijo-2")?.column, "esperandote", "las peticiones pendientes siguen saliendo");
    assert.deepEqual(snap.source.schema?.missing.map((m) => `${m.table}.${m.column}`), ["orchestration_v2_projection_runs.status"]);
  });

  it("sin tareas programadas ni PRs, el resto funciona y lo dice", () => {
    const source = makeDb("DROP TABLE scheduled_tasks; DROP TABLE projection_thread_pull_requests;");
    const snap = source.snapshot();
    source.close();
    assert.equal(snap.source.ok, true);
    assert.deepEqual(snap.org.scheduled, []);
    assert.deepEqual(snap.agents.find((a) => a.id === "orq")?.pullRequests, []);
    assert.equal(snap.agents.find((a) => a.id === "hijo-1")?.status, "running");
    assert.deepEqual(snap.source.schema?.degraded.sort(), ["Pull requests", "Tareas programadas"]);
  });

  it("sin la tabla de ítems la cronología avisa de qué falta", () => {
    const source = makeDb("DROP TABLE orchestration_v2_projection_turn_items;");
    const snap = source.snapshot();
    assert.equal(snap.source.ok, true);
    assert.equal(snap.agents.find((a) => a.id === "hijo-1")?.now, null);
    assert.throws(() => source.timeline("hijo-1", Number.MAX_SAFE_INTEGER, 10), /Cronología no disponible.*orchestration_v2_projection_turn_items/);
    source.close();
  });

  it("sin la tabla de threads no inventa datos: falla con el motivo exacto", () => {
    const source = makeDb("DROP TABLE orchestration_v2_projection_threads;", "0.2.0");
    const snap = source.snapshot();
    source.close();
    assert.equal(snap.source.ok, false);
    assert.equal(snap.agents.length, 0);
    assert.match(snap.source.error ?? "", /falta la tabla orchestration_v2_projection_threads/);
    assert.match(snap.source.error ?? "", /T3 0\.2\.0 \(probado con 0\.1\.11\)/);
    assert.equal(snap.source.schema?.compatible, false);
  });

  it("con todo en su sitio informa de la versión y la migración", () => {
    const source = makeDb("");
    const snap = source.snapshot();
    source.close();
    assert.equal(snap.source.schema?.ok, true);
    assert.deepEqual(snap.source.schema?.found, { t3Version: "0.1.11", migrationId: 102, migrationName: "ThreadItemCounts" });
  });
});
