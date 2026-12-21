/** Panel real sobre una base temporal. Solo se comparte el esquema con las pruebas. */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { T3Source } from "../src/data/source.ts";
import { Notifier } from "../src/notify.ts";
import { HOST, Panel } from "../src/panel.ts";
import { SCHEMA } from "../test/fixtures.ts";

function populate(db: DatabaseSync, dir: string) {
  const now = Date.now();
  const ago = (seconds: number) => new Date(now - seconds * 1000).toISOString();
  db.exec(SCHEMA);
  db.exec("INSERT INTO effect_sql_migrations (migration_id, name) VALUES (102, 'ThreadItemCounts')");
  db.exec("INSERT INTO projection_projects VALUES ('demo', 'Demo · Datos simulados', 'demo')");

  const addThread = db.prepare("INSERT INTO orchestration_v2_projection_threads VALUES (?, 'demo', ?, ?, 'default', 'default', NULL, ?, ?, NULL, NULL, ?, ?)");
  const addRun = db.prepare("INSERT INTO orchestration_v2_projection_runs VALUES (?, ?, 1, ?, NULL, ?, ?, ?, ?)");
  function task(id: string, title: string, status: "running" | "completed" | "failed", age: number, parent?: string) {
    const provider = parent ? "codex" : "claudeAgent";
    const payload = parent
      ? { creationSource: "mcp", lineage: { parentThreadId: parent, rootThreadId: parent, relationshipToParent: "subagent" } }
      : { creationSource: "web", pinnedAt: ago(age) };
    const end = status === "running" ? null : ago(45);
    addThread.run(id, title, provider, ago(age), end ?? ago(age % 55), JSON.stringify(payload), provider);
    addRun.run(`run-${id}`, id, provider, status, ago(age), end, JSON.stringify({ startedAt: ago(age) }));
  }

  const map = join(dir, "orquestadores");
  mkdirSync(map);
  const scopes = ["Audio", "Modelos", "API"];
  writeFileSync(join(map, "general.md"), scopes.map((scope, i) => `| ${scope} | demo:equipo-${i} |`).join("\n"));
  scopes.forEach((scope, i) => {
    task(`demo:equipo-${i}`, `Orquestador · ${scope}`, "running", 540 + i * 60);
    writeFileSync(join(map, `${scope.toLowerCase()}.md`), "Demo");
  });

  task("demo:audio-1", "Alinear marcas de tiempo", "running", 240, "demo:equipo-0");
  task("demo:audio-2", "Comprobar el formato WAV", "completed", 310, "demo:equipo-0");
  task("demo:eval-1", "Revisar el umbral de error", "running", 260, "demo:equipo-1");
  task("demo:eval-2", "Calcular el error por palabra", "completed", 360, "demo:equipo-1");
  task("demo:api-1", "Consultar el estado del lote", "running", 175, "demo:equipo-2");
  task("demo:api-2", "Validar el contrato de la API", "failed", 150, "demo:equipo-2");

  db.prepare("INSERT INTO orchestration_v2_projection_runtime_requests VALUES ('q1', 'demo:eval-1', 'n', NULL, 'user_input', 'pending', ?, NULL, '{}')").run(ago(95));
  // Las órdenes son texto de ejemplo en el historial. No se ejecutan.
  const item = db.prepare("INSERT INTO orchestration_v2_projection_turn_items VALUES (?, ?, ?, NULL, NULL, NULL, NULL, ?, ?, ?, ?, ?)");
  for (let i = 1; i <= 9; i++) {
    item.run(`check-${i}`, "demo:api-1", "run-demo:api-1", i, "command_execution", "completed", ago(110 - i * 10), JSON.stringify({ input: "lote 42" }));
  }
  item.run("error-1", "demo:api-2", "run-demo:api-2", 1, "error", "failed", ago(45), JSON.stringify({ failure: { message: "Falta el campo duration_ms." } }));
}

const dir = mkdtempSync(join(tmpdir(), "panel-demo-"));
process.on("exit", () => rmSync(dir, { recursive: true, force: true }));
// T3_DB tiene preferencia incluso si se pasa un directorio al constructor.
const dbPath = join(dir, "demo.sqlite");
process.env.T3_DB = dbPath;
const db = new DatabaseSync(dbPath);
try {
  populate(db, dir);
} finally {
  db.close();
}

const panel = new Panel({
  source: new T3Source(dir, dir),
  publicDir: fileURLToPath(new URL("../public/", import.meta.url)),
  notifier: new Notifier(null),
  notifyConfig: { enabled: false, reason: "desactivadas en la demo" },
  log: (level, message) => { if (level === "error") console.error(message); },
});
if (!panel.current.source.ok) throw new Error(panel.current.source.error ?? "Error al crear la demo");
await panel.listen(0);
console.log(`Demo con datos simulados en http://${HOST}:${panel.port}/ · Ctrl+C para salir`);
const stop = () => void panel.close();
process.once("SIGINT", stop);
process.once("SIGTERM", stop);
