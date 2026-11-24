/**
 * Datos inventados compartidos por los tests: el subconjunto de tablas de T3 que lee el panel
 * y una siembra con threads, runs, ítems y peticiones. Nada de esto sale de una BD real.
 */
import type { DatabaseSync } from "node:sqlite";

export const SCHEMA = `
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
CREATE TABLE orchestration_v2_projection_provider_turns (provider_turn_id TEXT PRIMARY KEY, thread_id TEXT NOT NULL, provider_thread_id TEXT NOT NULL,
  node_id TEXT NOT NULL, run_attempt_id TEXT, ordinal INTEGER NOT NULL, status TEXT NOT NULL, started_at TEXT, completed_at TEXT, payload_json TEXT NOT NULL);
CREATE TABLE peer_environment_links (environment_id TEXT PRIMARY KEY, secret_name TEXT NOT NULL, label TEXT NOT NULL, urls_json TEXT NOT NULL,
  access TEXT NOT NULL, linked_at TEXT NOT NULL, expires_at TEXT NOT NULL, last_reached_at TEXT, last_error TEXT, fenced INTEGER NOT NULL DEFAULT 0);
CREATE TABLE effect_sql_migrations (migration_id integer PRIMARY KEY NOT NULL, created_at datetime NOT NULL DEFAULT current_timestamp, name VARCHAR(255) NOT NULL);
`;

export const T0 = "2030-05-01T09:00:00.000Z";

export function thread(id: string, title: string, payload: Record<string, unknown>, extra: { archived?: boolean; deleted?: boolean; provider?: string } = {}) {
  return {
    id,
    title,
    provider: extra.provider ?? "claudeAgent",
    archived: extra.archived ? T0 : null,
    deleted: extra.deleted ? T0 : null,
    payload: JSON.stringify({ modelSelection: { model: "modelo-falso" }, creationSource: "web", lineage: { parentThreadId: null, relationshipToParent: null }, ...payload }),
  };
}

export function seed(db: DatabaseSync, schema = SCHEMA) {
  db.exec(schema);
  db.exec("INSERT INTO effect_sql_migrations (migration_id, name) VALUES (101, 'Anterior'), (102, 'ThreadItemCounts')");
  db.prepare("INSERT INTO projection_projects VALUES (?, ?, ?)").run("p1", "Proyecto falso", "/tmp/falso");
  const insertThread = db.prepare(
    "INSERT INTO orchestration_v2_projection_threads VALUES (?, 'p1', ?, ?, 'full-access', 'default', NULL, ?, ?, ?, ?, ?, ?)",
  );
  const threads = [
    thread("orq", "Orquestador · falso", { pinnedAt: T0 }),
    thread("hijo-1", "Hijo trabajando", { creationSource: "mcp", lineage: { parentThreadId: "orq", relationshipToParent: "subagent", rootThreadId: "orq" } }, { provider: "grok" }),
    thread("hijo-2", "Hijo con pregunta", { creationSource: "mcp", lineage: { parentThreadId: "orq", relationshipToParent: "subagent", rootThreadId: "orq" } }),
    // Subagentes nativos, como en la BD real: sin runs; su estado está en el ítem `subagent` del padre.
    thread("sub-1", "Subagente nativo", { creationSource: "provider", lineage: { parentThreadId: "hijo-1", relationshipToParent: "subagent", rootThreadId: "orq" } }),
    thread("sub-2", "Subagente nativo en marcha", { creationSource: "provider", lineage: { parentThreadId: "orq", relationshipToParent: "subagent", rootThreadId: "orq" } }),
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
  run.run("r-roto-1", "roto", 1, "failed", T0, T0, JSON.stringify({ startedAt: T0 }));

  const item = db.prepare("INSERT INTO orchestration_v2_projection_turn_items VALUES (?, ?, ?, NULL, NULL, NULL, NULL, ?, ?, ?, ?, ?)");
  item.run("i1", "orq", "r-orq-1", 1, "subagent", "running", T0, JSON.stringify({ title: "Hijo trabajando", childThreadId: "hijo-1" }));
  item.run("i2", "hijo-1", "r-h1-1", 1, "command_execution", "running", "2030-05-01T09:01:00.000Z", JSON.stringify({ input: "npm test --token=abcdefghijk" }));
  item.run("i3", "hijo-1", "r-h1-1", 2, "checkpoint", "completed", "2030-05-01T09:02:00.000Z", JSON.stringify({}));
  item.run("i4", "roto", "r-roto-1", 1, "error", "failed", T0, JSON.stringify({ failure: { message: "Algo salió mal" } }));
  item.run("i5", "hijo-1", "r-h1-1", 0, "subagent", "completed", "2030-05-01T09:05:00.000Z", JSON.stringify({ title: "Explora", childThreadId: "sub-1", startedAt: "2030-05-01T09:03:00.000Z", completedAt: "2030-05-01T09:05:00.000Z" }));
  item.run("i6", "orq", "r-orq-1", 2, "subagent", "running", "2030-05-01T09:06:00.000Z", JSON.stringify({ title: "Busca", childThreadId: "sub-2", startedAt: "2030-05-01T09:06:00.000Z" }));

  db.prepare("INSERT INTO scheduled_tasks VALUES ('st1', 'Revisión falsa', 'PROMPT-PRIVADO', 1, ?, 'p1', 'orq', ?, NULL, 'pending', 'TOKEN-FALSO', 'SECRETO-FALSO')").run(
    JSON.stringify({ type: "fixed_time", timeOfDay: "21:00" }),
    "2030-05-01T19:00:00.000Z",
  );
  db.prepare("INSERT INTO orchestration_v2_projection_runtime_requests VALUES ('q1', 'hijo-2', 'n', NULL, 'user_input', 'pending', ?, NULL, '{}')").run(T0);
  db.prepare("INSERT INTO orchestration_v2_projection_thread_item_counts VALUES ('hijo-1', 2)").run();
  db.prepare("INSERT INTO peer_environment_links VALUES ('env-1', 'NOMBRE-SECRETO-FALSO', 'vps inventada', ?, 'full', ?, '2099-01-01T00:00:00.000Z', ?, NULL, 0)").run(
    JSON.stringify(["https://usuario:CLAVE-FALSA@10.99.99.99:3773"]),
    T0,
    T0,
  );
  const turn = db.prepare("INSERT INTO orchestration_v2_projection_provider_turns VALUES (?, ?, 'pt', 'n', NULL, ?, 'completed', ?, ?, ?)");
  const usage = (input: number, cached: number, output: number) =>
    JSON.stringify({ turnTokenUsage: { inputTokens: input, cachedInputTokens: cached, outputTokens: output, otherUsage: { inputTokens: 999999, outputTokens: 9 } } });
  turn.run("t-orq-1", "orq", 1, T0, T0, usage(1000, 800, 50));
  turn.run("t-orq-2", "orq", 2, T0, T0, usage(2000, 1500, 70));
  turn.run("t-h1-1", "hijo-1", 1, T0, T0, usage(500, 100, 30));
  turn.run("t-h1-2", "hijo-1", 2, T0, T0, JSON.stringify({ turnTokenUsage: { usageStatus: "unavailable" } }));
  db.prepare(
    "INSERT INTO projection_thread_pull_requests VALUES ('orq', 'github.com', 'org/repo', 42, 'https://example.invalid/pr/42', 'manual', ?, ?, NULL)",
  ).run(T0, JSON.stringify({ state: "open" }));
}

