/**
 * Comprobación del esquema de la base de datos de T3 Code.
 *
 * El panel depende de tablas y columnas internas de T3 (ver queries.ts). Aquí se declara qué usa
 * cada función del panel, se compara con lo que hay de verdad en la BD (solo `pragma_table_info`,
 * en solo lectura) y se dice exactamente qué falta y qué deja de funcionar. Con lo que cuadra, el
 * panel sigue funcionando (degradación parcial); solo sin la tabla de threads no puede.
 */
import type { DatabaseSync } from "node:sqlite";
import { maskSecrets } from "./mask.ts";
import type { SchemaIssue, SchemaReport } from "./types.ts";

/** Versión de T3 y migración con las que se escribió y probó el panel. */
export const EXPECTED = { t3Version: "0.1.11", migrationId: 102, migrationName: "ThreadItemCounts" } as const;

export const T = {
  threads: "orchestration_v2_projection_threads",
  projects: "projection_projects",
  itemCounts: "orchestration_v2_projection_thread_item_counts",
  runs: "orchestration_v2_projection_runs",
  requests: "orchestration_v2_projection_runtime_requests",
  items: "orchestration_v2_projection_turn_items",
  providerThreads: "orchestration_v2_projection_provider_threads",
  pullRequests: "projection_thread_pull_requests",
  scheduled: "scheduled_tasks",
  providerTurns: "orchestration_v2_projection_provider_turns",
  environments: "peer_environment_links",
  migrations: "effect_sql_migrations",
} as const;

export type Feature =
  | "threads"
  | "detalles"
  | "proyectos"
  | "contadores"
  | "estado"
  | "esperas"
  | "duracionEsperas"
  | "actividad"
  | "segundoPlano"
  | "prs"
  | "tareas"
  | "tokens"
  | "entornos";

interface Requirement {
  label: string;
  /** Sin esto el panel no puede funcionar. */
  critical?: boolean;
  needs: Record<string, readonly string[]>;
}

/** Qué tablas y columnas necesita cada función del panel. Mantener al día con queries.ts. */
export const REQUIREMENTS: Record<Feature, Requirement> = {
  threads: {
    label: "Threads",
    critical: true,
    needs: { [T.threads]: ["thread_id", "project_id", "title", "default_provider", "created_at", "updated_at", "archived_at", "deleted_at", "payload_json"] },
  },
  detalles: { label: "Detalles del thread (instancia, modo)", needs: { [T.threads]: ["provider_instance_id", "runtime_mode", "active_provider_thread_id"] } },
  proyectos: { label: "Nombres de proyecto", needs: { [T.projects]: ["project_id", "title", "workspace_root"] } },
  contadores: { label: "Número de ítems", needs: { [T.itemCounts]: ["thread_id", "item_count"] } },
  estado: { label: "Estados (runs)", needs: { [T.runs]: ["run_id", "thread_id", "ordinal", "status", "requested_at", "completed_at", "payload_json"] } },
  esperas: { label: "Peticiones pendientes", needs: { [T.requests]: ["runtime_request_id", "thread_id", "kind", "status", "created_at"] } },
  duracionEsperas: { label: "Duración de las esperas en «Hoy»", needs: { [T.requests]: ["resolved_at"] } },
  actividad: { label: "Actividad y cronología", needs: { [T.items]: ["turn_item_id", "thread_id", "run_id", "ordinal", "type", "status", "updated_at", "payload_json"] } },
  segundoPlano: { label: "Trabajo en segundo plano", needs: { [T.providerThreads]: ["provider_thread_id", "thread_id", "payload_json"] } },
  prs: { label: "Pull requests", needs: { [T.pullRequests]: ["thread_id", "number", "url", "repository", "snapshot_json"] } },
  tareas: {
    label: "Tareas programadas",
    needs: { [T.scheduled]: ["task_id", "title", "enabled", "thread_id", "project_id", "schedule_json", "next_run_at", "last_run_at", "last_run_status"] },
  },
  tokens: { label: "Tokens", needs: { [T.providerTurns]: ["thread_id", "started_at", "payload_json"] } },
  entornos: {
    label: "Entornos enlazados",
    needs: { [T.environments]: ["environment_id", "label", "access", "linked_at", "expires_at", "last_reached_at", "last_error", "fenced"] },
  },
};

/** Columnas presentes por tabla (conjunto vacío = la tabla no existe). */
export type SchemaInfo = Map<string, Set<string>>;

export interface SchemaView {
  has(feature: Feature): boolean;
  hasColumn(table: string, column: string): boolean;
}

export function viewOf(info: SchemaInfo): SchemaView {
  const hasColumn = (table: string, column: string) => info.get(table)?.has(column) ?? false;
  return {
    hasColumn,
    has: (feature) => Object.entries(REQUIREMENTS[feature].needs).every(([table, cols]) => cols.every((c) => hasColumn(table, c))),
  };
}

/** Esquema completo, tal y como lo espera el panel (para generar el SQL de referencia). */
export function fullSchemaInfo(): SchemaInfo {
  const info: SchemaInfo = new Map();
  for (const req of Object.values(REQUIREMENTS)) {
    for (const [table, cols] of Object.entries(req.needs)) {
      const set = info.get(table) ?? new Set<string>();
      for (const c of cols) set.add(c);
      info.set(table, set);
    }
  }
  return info;
}

/** Lee las columnas de las tablas que usa el panel. Solo `pragma_table_info`: no toca datos. */
export function readSchemaInfo(db: DatabaseSync): SchemaInfo {
  const tables = new Set<string>();
  for (const req of Object.values(REQUIREMENTS)) for (const table of Object.keys(req.needs)) tables.add(table);
  const stmt = db.prepare("SELECT name FROM pragma_table_info(?)");
  const info: SchemaInfo = new Map();
  for (const table of tables) {
    info.set(table, new Set((stmt.all(table) as { name: string }[]).map((r) => r.name)));
  }
  return info;
}

/** Última migración aplicada por T3, si la tabla de migraciones existe. */
export function readMigration(db: DatabaseSync): { id: number; name: string } | null {
  try {
    const row = db.prepare(`SELECT migration_id AS id, name FROM ${T.migrations} ORDER BY migration_id DESC LIMIT 1`).get() as { id: number; name: string } | undefined;
    return row ? { id: Number(row.id), name: maskSecrets(String(row.name)).slice(0, 80) } : null;
  } catch {
    return null;
  }
}

function joinList(items: string[]): string {
  return items.length <= 1 ? (items[0] ?? "") : `${items.slice(0, -1).join(", ")} y ${items[items.length - 1]}`;
}

/**
 * Compara el esquema real con lo que necesita el panel y redacta el informe: qué tabla o columna
 * falta, qué funciones se pierden, y la versión de T3 y de migraciones frente a las esperadas.
 */
export function checkSchema(
  info: SchemaInfo,
  migration: { id: number; name: string } | null,
  t3Version: string | null,
  now = new Date(),
): SchemaReport {
  const view = viewOf(info);
  const issues = new Map<string, SchemaIssue>();
  for (const req of Object.values(REQUIREMENTS)) {
    for (const [table, cols] of Object.entries(req.needs)) {
      const present = info.get(table) ?? new Set<string>();
      const missingCols = present.size === 0 ? [null] : cols.filter((c) => !present.has(c));
      for (const column of missingCols) {
        const key = `${table}.${column ?? "*"}`;
        const issue = issues.get(key) ?? { table, column, features: [] };
        if (!issue.features.includes(req.label)) issue.features.push(req.label);
        issues.set(key, issue);
      }
    }
  }
  const missing = [...issues.values()];
  const degraded = (Object.keys(REQUIREMENTS) as Feature[]).filter((f) => !view.has(f)).map((f) => REQUIREMENTS[f].label);
  const compatible = (Object.keys(REQUIREMENTS) as Feature[]).every((f) => !REQUIREMENTS[f].critical || view.has(f));
  const versionChanged = (t3Version !== null && t3Version !== EXPECTED.t3Version) || (migration !== null && migration.id !== EXPECTED.migrationId);

  const found = { t3Version, migrationId: migration?.id ?? null, migrationName: migration?.name ?? null };
  const versionText = [
    t3Version === null ? "versión de T3 desconocida" : t3Version === EXPECTED.t3Version ? `T3 ${t3Version}` : `T3 ${t3Version} (probado con ${EXPECTED.t3Version})`,
    migration === null
      ? "migraciones sin leer"
      : migration.id === EXPECTED.migrationId
        ? `migración ${migration.id}`
        : `migración ${migration.id} «${migration.name}» (esperada ${EXPECTED.migrationId} «${EXPECTED.migrationName}»)`,
  ].join(", ");

  const lines = missing.map((m) =>
    m.column === null ? `falta la tabla ${m.table} (sin ${joinList(m.features)})` : `falta la columna ${m.table}.${m.column} (sin ${joinList(m.features)})`,
  );
  let summary: string;
  if (!compatible) {
    summary = `Esquema de T3 incompatible (${versionText}): ${lines.join("; ")}. El panel no puede leer los threads hasta adaptar src/data/queries.ts.`;
  } else if (missing.length) {
    summary = `Esquema de T3 distinto (${versionText}): ${lines.join("; ")}. El resto funciona.`;
  } else if (versionChanged) {
    summary = `${versionText}: las tablas y columnas que usa el panel están todas.`;
  } else {
    summary = `Esquema de T3 conforme (${versionText}).`;
  }
  return {
    ok: compatible && missing.length === 0 && !versionChanged,
    compatible,
    expected: { t3Version: EXPECTED.t3Version, migrationId: EXPECTED.migrationId, migrationName: EXPECTED.migrationName },
    found,
    missing,
    degraded,
    versionChanged,
    summary,
    checkedAt: now.toISOString(),
  };
}
