/**
 * Consultas SQL de solo lectura sobre la base de datos de T3 Code (statev2.sqlite).
 *
 * Replican, simplificada, la lógica con la que el servidor de T3 calcula el estado de cada
 * thread (selectShellThreadRows / threadStatus en su bundle): run activo, último run
 * "presentado", trabajo en segundo plano pendiente y peticiones pendientes.
 *
 * La consulta de threads se arma según el esquema real (schema.ts): si falta una tabla o columna
 * opcional, esa parte sale como NULL y el resto sigue funcionando.
 */
import { fullSchemaInfo, type SchemaView, T, viewOf } from "./schema.ts";

const ACTIVE_RUN = "('preparing','starting','running','waiting')";
const LIVE_RUN = "('preparing','starting','running')";

/**
 * Margen que se lee de más tras lo que se enseña: el texto se enmascara entero y se recorta después
 * (mask.ts), así que un secreto que empieza dentro de lo visible llega completo al enmascarado.
 */
export const MASK_MARGIN = 2000;

/** Texto del último ítem o de la cronología: el primer campo de texto que tenga el payload. */
const itemText = (alias: string, max: number) => `substr(COALESCE(json_extract(${alias}.payload_json, '$.text'),
                  json_extract(${alias}.payload_json, '$.prompt'),
                  json_extract(${alias}.payload_json, '$.message'),
                  json_extract(${alias}.payload_json, '$.summary'),
                  json_extract(${alias}.payload_json, '$.fileName'),
                  json_extract(${alias}.payload_json, '$.pattern'),
                  json_extract(${alias}.payload_json, '$.label'),
                  json_extract(${alias}.payload_json, '$.failure.message')), 1, ${max + MASK_MARGIN})`;

const WAIT_CARDS = "('secret_request','link_request','user_input_request','approval_request')";

/**
 * Con varias peticiones pendientes manda la más restrictiva: aprobaciones, secretos, enlaces y
 * tipos desconocidos (solo los resuelve Pablo) antes que las preguntas (las puede contestar el
 * orquestador). Dentro de cada grupo, la más reciente.
 */
const QUESTION_LAST = (kind: string) => `CASE WHEN ${kind} IN ('user_input', 'user_input_request') THEN 1 ELSE 0 END`;

/** Qué threads lee una consulta: todos, los no archivados (cada recálculo) o los archivados (en caché). */
export type ThreadScope = "all" | "live" | "archived";

const SCOPE_WHERE: Record<ThreadScope, string> = {
  all: "deleted_at IS NULL",
  live: "deleted_at IS NULL AND archived_at IS NULL",
  archived: "deleted_at IS NULL AND archived_at IS NOT NULL",
};

export function threadsSql(s: SchemaView, scope: ThreadScope = "all"): string {
  const tcol = (c: string) => (s.hasColumn(T.threads, c) ? `t.${c}` : "NULL");
  const estado = s.has("estado");
  const actividad = s.has("actividad");
  const esperas = s.has("esperas");
  const cols: string[] = [
    "t.thread_id",
    "t.project_id",
    "t.title",
    "t.default_provider",
    `${tcol("provider_instance_id")} AS provider_instance_id`,
    "t.created_at",
    "t.updated_at",
    "t.archived_at",
    "json_extract(t.payload_json, '$.modelSelection.model') AS model",
    "json_extract(t.payload_json, '$.lineage.parentThreadId') AS parent_thread_id",
    "json_extract(t.payload_json, '$.lineage.relationshipToParent') AS relationship",
    "json_extract(t.payload_json, '$.lineage.rootThreadId') AS root_thread_id",
    "json_extract(t.payload_json, '$.lineage.sideChat') AS side_chat",
    "json_extract(t.payload_json, '$.creationSource') AS creation_source",
    "json_extract(t.payload_json, '$.createdBy') AS created_by",
    "json_extract(t.payload_json, '$.pinnedAt') AS pinned_at",
    "json_extract(t.payload_json, '$.settledOverride') AS settled_override",
    "json_extract(t.payload_json, '$.settledAt') AS settled_at",
    "json_extract(t.payload_json, '$.snoozedUntil') AS snoozed_until",
    "json_extract(t.payload_json, '$.branch') AS branch",
    "json_extract(t.payload_json, '$.worktreePath') AS worktree_path",
    `${tcol("runtime_mode")} AS runtime_mode`,
    `${tcol("active_provider_thread_id")} AS active_provider_thread_id`,
  ];
  if (estado) {
    cols.push(
      "activity.status AS activity_status",
      `COALESCE(json_extract(activity.payload_json, '$.workStartedAt'),
           json_extract(activity.payload_json, '$.startedAt'),
           activity.requested_at) AS activity_started_at`,
      "presented.status AS presented_status",
      "presented.requested_at AS presented_requested_at",
      "json_extract(presented.payload_json, '$.startedAt') AS presented_started_at",
      "presented.completed_at AS presented_completed_at",
      `EXISTS (
    SELECT 1 FROM ${T.runs} r
    WHERE r.thread_id = t.thread_id AND r.status IN ${LIVE_RUN}
  ) AS has_active_run`,
    );
  } else {
    cols.push(
      "NULL AS activity_status",
      "NULL AS activity_started_at",
      "NULL AS presented_status",
      "NULL AS presented_requested_at",
      "NULL AS presented_started_at",
      "NULL AS presented_completed_at",
      "0 AS has_active_run",
    );
  }
  if (esperas) {
    cols.push(
      `(
    SELECT req.kind FROM ${T.requests} req
    WHERE req.thread_id = t.thread_id AND req.status = 'pending' AND req.kind <> 'auth_refresh'
    ORDER BY ${QUESTION_LAST("req.kind")}, req.created_at DESC LIMIT 1
  ) AS pending_request_kind`,
      `(
    SELECT req.created_at FROM ${T.requests} req
    WHERE req.thread_id = t.thread_id AND req.status = 'pending' AND req.kind <> 'auth_refresh'
    ORDER BY ${QUESTION_LAST("req.kind")}, req.created_at DESC LIMIT 1
  ) AS pending_request_at`,
      `(
    SELECT req.runtime_request_id FROM ${T.requests} req
    WHERE req.thread_id = t.thread_id AND req.status = 'pending' AND req.kind <> 'auth_refresh'
    ORDER BY ${QUESTION_LAST("req.kind")}, req.created_at DESC LIMIT 1
  ) AS pending_request_id`,
    );
  } else {
    cols.push("NULL AS pending_request_kind", "NULL AS pending_request_at", "NULL AS pending_request_id");
  }
  if (actividad) {
    cols.push(
      `(
    SELECT card.type FROM ${T.items} card
    WHERE card.thread_id = t.thread_id
      AND card.status IN ('pending','waiting')
      AND card.type IN ${WAIT_CARDS}
    ORDER BY ${QUESTION_LAST("card.type")}, card.updated_at DESC LIMIT 1
  ) AS waiting_card_type`,
      `(
    SELECT card.updated_at FROM ${T.items} card
    WHERE card.thread_id = t.thread_id
      AND card.status IN ('pending','waiting')
      AND card.type IN ${WAIT_CARDS}
    ORDER BY ${QUESTION_LAST("card.type")}, card.updated_at DESC LIMIT 1
  ) AS waiting_card_at`,
      `(
    SELECT card.turn_item_id FROM ${T.items} card
    WHERE card.thread_id = t.thread_id
      AND card.status IN ('pending','waiting')
      AND card.type IN ${WAIT_CARDS}
    ORDER BY ${QUESTION_LAST("card.type")}, card.updated_at DESC LIMIT 1
  ) AS waiting_card_id`,
      `(
    SELECT COUNT(*) FROM ${T.items} bg
    WHERE bg.thread_id = t.thread_id AND bg.type = 'subagent'
      AND bg.status IN ('pending','running','waiting')
  ) AS bg_subagents`,
      `(
    SELECT COUNT(*) FROM ${T.items} bg
    WHERE bg.thread_id = t.thread_id AND bg.type = 'dynamic_tool'
      AND bg.status IN ('pending','running','waiting')
      AND COALESCE(json_extract(bg.payload_json, '$.input.persistent'), 0) IS NOT 1
  ) AS bg_tools`,
      `(
    SELECT COUNT(*) FROM ${T.items} bg
    WHERE bg.thread_id = t.thread_id AND bg.type = 'command_execution'
      AND bg.status IN ('pending','running','waiting')
  ) AS bg_commands`,
    );
  } else {
    cols.push("NULL AS waiting_card_type", "NULL AS waiting_card_at", "NULL AS waiting_card_id", "0 AS bg_subagents", "0 AS bg_tools", "0 AS bg_commands");
  }
  if (s.has("segundoPlano")) {
    const activeFilter = s.hasColumn(T.threads, "active_provider_thread_id")
      ? "AND (t.active_provider_thread_id IS NULL OR pt.provider_thread_id = t.active_provider_thread_id)"
      : "";
    cols.push(`(
    SELECT json_extract(pt.payload_json, '$.pendingBackgroundTasks')
    FROM ${T.providerThreads} pt
    WHERE pt.thread_id = t.thread_id
      ${activeFilter}
      AND json_array_length(pt.payload_json, '$.pendingBackgroundTasks') > 0
    LIMIT 1
  ) AS provider_bg_tasks_json`);
  } else {
    cols.push("NULL AS provider_bg_tasks_json");
  }
  cols.push(s.has("contadores") ? "counts.item_count AS item_count" : "NULL AS item_count");
  if (actividad) {
    cols.push(
      "last.type AS last_item_type",
      "last.status AS last_item_status",
      "json_extract(last.payload_json, '$.title') AS last_item_title",
      "json_extract(last.payload_json, '$.toolName') AS last_item_tool",
      `substr(CAST(json_extract(last.payload_json, '$.input') AS TEXT), 1, ${400 + MASK_MARGIN}) AS last_item_input`,
      `${itemText("last", 400)} AS last_item_text`,
      "last.updated_at AS last_item_updated_at",
    );
  } else {
    cols.push(
      "NULL AS last_item_type",
      "NULL AS last_item_status",
      "NULL AS last_item_title",
      "NULL AS last_item_tool",
      "NULL AS last_item_input",
      "NULL AS last_item_text",
      "NULL AS last_item_updated_at",
    );
  }
  cols.push(
    ...(actividad && estado
      ? [
          "sub.status AS subagent_status",
          "json_extract(sub.payload_json, '$.startedAt') AS subagent_started_at",
          "json_extract(sub.payload_json, '$.completedAt') AS subagent_completed_at",
          "sub.updated_at AS subagent_updated_at",
        ]
      : ["NULL AS subagent_status", "NULL AS subagent_started_at", "NULL AS subagent_completed_at", "NULL AS subagent_updated_at"]),
  );
  cols.push(
    estado && actividad
      ? `(
    SELECT substr(json_extract(err.payload_json, '$.failure.message'), 1, ${300 + MASK_MARGIN})
    FROM ${T.items} err
    WHERE presented.status = 'failed' AND err.thread_id = t.thread_id
      AND err.run_id = presented.run_id AND err.type = 'error' AND err.status = 'failed'
    ORDER BY err.updated_at DESC LIMIT 1
  ) AS last_error_message`
      : "NULL AS last_error_message",
  );
  cols.push(
    s.has("prs")
      ? `(
    SELECT json_group_array(json_object(
      'number', pr.number, 'url', pr.url, 'repository', pr.repository,
      'state', json_extract(pr.snapshot_json, '$.state')))
    FROM ${T.pullRequests} pr WHERE pr.thread_id = t.thread_id
  ) AS pull_requests_json`
      : "NULL AS pull_requests_json",
  );
  if (s.has("proyectos")) cols.push("p.title AS project_title", "p.workspace_root AS workspace_root");
  else cols.push("NULL AS project_title", "NULL AS workspace_root");

  const joins: string[] = [];
  if (s.has("proyectos")) joins.push(`LEFT JOIN ${T.projects} p ON p.project_id = t.project_id`);
  if (s.has("contadores")) joins.push(`LEFT JOIN ${T.itemCounts} counts ON counts.thread_id = t.thread_id`);
  if (estado) {
    joins.push(`LEFT JOIN ${T.runs} activity ON activity.run_id = (
  SELECT r.run_id FROM ${T.runs} r
  WHERE r.thread_id = t.thread_id AND r.status IN ${ACTIVE_RUN}
  ORDER BY r.ordinal DESC LIMIT 1
)`);
    joins.push(`LEFT JOIN ${T.runs} presented ON presented.run_id = (
  SELECT r.run_id FROM ${T.runs} r
  WHERE r.thread_id = t.thread_id
    AND NOT (r.status = 'queued' AND json_extract(r.payload_json, '$.queueHeld') IS 1)
    AND NOT (r.status = 'cancelled' AND json_extract(r.payload_json, '$.startedAt') IS NULL)
  ORDER BY r.ordinal DESC LIMIT 1
)`);
  }
  if (actividad) {
    joins.push(`LEFT JOIN ${T.items} last ON last.turn_item_id = (
  SELECT i.turn_item_id FROM ${T.items} i
  WHERE i.thread_id = t.thread_id AND i.type NOT IN ('checkpoint', 'todo_list')
  ORDER BY i.ordinal DESC LIMIT 1
)`);
  }
  if (actividad && estado) {
    // Subagentes nativos: T3 no les crea runs; su estado y duración están en el ítem `subagent`
    // del padre (childThreadId). Solo se busca si el hijo no tiene ningún run. El CASE evita la
    // subconsulta en los demás threads y `+si.ordinal` hace que use el índice (thread_id, type):
    // ordenar por el índice de ordinal recorrería todos los ítems del padre (200 ms con la BD real).
    joins.push(`LEFT JOIN ${T.items} sub ON sub.turn_item_id = CASE
  WHEN json_extract(t.payload_json, '$.lineage.relationshipToParent') = 'subagent'
    AND NOT EXISTS (SELECT 1 FROM ${T.runs} r WHERE r.thread_id = t.thread_id)
  THEN (
    SELECT si.turn_item_id FROM ${T.items} si
    WHERE si.thread_id = json_extract(t.payload_json, '$.lineage.parentThreadId')
      AND si.type = 'subagent'
      AND json_extract(si.payload_json, '$.childThreadId') = t.thread_id
    ORDER BY +si.ordinal DESC LIMIT 1
  )
END`);
  }
  return `
SELECT
  ${cols.join(",\n  ")}
FROM ${T.threads} t
${joins.join("\n")}
WHERE t.${SCOPE_WHERE[scope].replace(" AND ", " AND t.")}
`;
}

/** Huella barata de los archivados: si cambia, se vuelven a leer (si no, cada minuto). */
export const ARCHIVED_KEY_SQL = `
SELECT COUNT(*) AS n, MAX(updated_at) AS updated, MAX(archived_at) AS archived
FROM ${T.threads}
WHERE ${SCOPE_WHERE.archived}
`;

const inScope = (scope: ThreadScope) => (scope === "all" ? "" : `AND thread_id IN (SELECT thread_id FROM ${T.threads} WHERE ${SCOPE_WHERE[scope]})`);

/** Ítems de un thread, del más nuevo al más viejo, con el texto ya recortado. */
export const TIMELINE_SQL = `
SELECT
  i.turn_item_id AS id,
  i.ordinal,
  i.type,
  i.status,
  i.updated_at,
  json_extract(i.payload_json, '$.startedAt') AS started_at,
  json_extract(i.payload_json, '$.title') AS title,
  json_extract(i.payload_json, '$.toolName') AS tool,
  substr(CAST(json_extract(i.payload_json, '$.input') AS TEXT), 1, ${600 + MASK_MARGIN}) AS input,
  ${itemText("i", 600)} AS text
FROM ${T.items} i
WHERE i.thread_id = ? AND i.ordinal < ? AND i.type NOT IN ('checkpoint')
ORDER BY i.ordinal DESC
LIMIT ?
`;

/**
 * Tareas programadas. Solo columnas inocuas: nunca el prompt ni los datos de webhook
 * (webhook_token, webhook_secret), que pueden ser secretos.
 */
export const SCHEDULED_SQL = `
SELECT task_id, title, enabled, thread_id, project_id, schedule_json, next_run_at, last_run_at, last_run_status
FROM ${T.scheduled}
ORDER BY title
`;

/**
 * Entornos enlazados. Solo columnas inocuas: nunca `secret_name` ni `urls_json` (nombre del
 * secreto del enlace y direcciones del entorno).
 */
export const ENVIRONMENTS_SQL = `
SELECT environment_id, label, access, linked_at, expires_at, last_reached_at, last_error, fenced
FROM ${T.environments}
ORDER BY label
`;

/** Consulta de threads con el esquema completo esperado (referencia y tests). */
export const THREADS_SQL = threadsSql(viewOf(fullSchemaInfo()));

// ---------- métricas ----------

/** Por thread: número de runs, inicio del primero, fin del último y suma de lo que duraron. */
export const runMetricsSql = (scope: ThreadScope = "all") => `
SELECT
  thread_id,
  COUNT(*) AS runs,
  MIN(json_extract(payload_json, '$.startedAt')) AS first_started_at,
  MAX(completed_at) AS last_completed_at,
  SUM(CASE WHEN completed_at IS NOT NULL AND json_extract(payload_json, '$.startedAt') IS NOT NULL
    THEN (julianday(completed_at) - julianday(json_extract(payload_json, '$.startedAt'))) * 86400000 ELSE 0 END) AS busy_done_ms
FROM ${T.runs}
WHERE json_extract(payload_json, '$.startedAt') IS NOT NULL ${inScope(scope)}
GROUP BY thread_id
`;

/**
 * Tokens por thread, de los turnos del proveedor. `turnTokenUsage` es el consumo de cada turno:
 * entrada (con la leída de caché) y salida. No hay coste en la BD. `otherUsage` no se suma: en la
 * BD real crece de turno en turno (es un acumulado sin documentar) y sumarlo inflaría los totales.
 */
const tokenSums = `
  COUNT(*) AS turns,
  SUM(json_extract(payload_json, '$.turnTokenUsage.inputTokens') IS NOT NULL) AS measured,
  SUM(json_extract(payload_json, '$.turnTokenUsage.inputTokens')) AS input,
  SUM(json_extract(payload_json, '$.turnTokenUsage.cachedInputTokens')) AS cached,
  SUM(json_extract(payload_json, '$.turnTokenUsage.outputTokens')) AS output`;

export const tokensSql = (scope: ThreadScope = "all") => `
SELECT thread_id, ${tokenSums}
FROM ${T.providerTurns}
WHERE 1 = 1 ${inScope(scope)}
GROUP BY thread_id
`;

export const TODAY_TOKENS_SQL = `
SELECT ${tokenSums}
FROM ${T.providerTurns}
WHERE started_at >= ?
`;

/**
 * Últimas 20 llamadas a herramientas del run activo de un thread (o de todo el thread si no tiene
 * runs, como los subagentes nativos), con su firma: herramienta + argumentos. Las ediciones se
 * firman con el fichero y el diff (cabeza, cola y longitud; el hash se hace en metrics.ts): Grok
 * titula todas «Changed files» y la mayoría no tienen título.
 */
export function loopSql(withRuns: boolean): string {
  const window = withRuns
    ? `AND (run_id = (SELECT r.run_id FROM ${T.runs} r WHERE r.thread_id = ?1 AND r.status IN ${ACTIVE_RUN} ORDER BY r.ordinal DESC LIMIT 1)
       OR NOT EXISTS (SELECT 1 FROM ${T.runs} r WHERE r.thread_id = ?1))`
    : "";
  return `
SELECT
  type,
  json_extract(payload_json, '$.toolName') AS tool,
  substr(COALESCE(CAST(json_extract(payload_json, '$.input') AS TEXT),
                  json_extract(payload_json, '$.title'),
                  json_extract(payload_json, '$.pattern'),
                  CAST(json_extract(payload_json, '$.patterns') AS TEXT)), 1, ${300 + MASK_MARGIN}) AS sig,
  json_extract(payload_json, '$.fileName') AS file_name,
  length(json_extract(payload_json, '$.diffStr')) AS diff_len,
  substr(json_extract(payload_json, '$.diffStr'), 1, 4000) AS diff_head,
  substr(json_extract(payload_json, '$.diffStr'), -4000) AS diff_tail
FROM ${T.items}
WHERE thread_id = ?1 AND type IN ('dynamic_tool','command_execution','file_search','web_search','file_change')
  ${window}
ORDER BY ordinal DESC
LIMIT 20
`;
}

// ---------- hoy ----------

export const TODAY_STARTS_SQL = `
SELECT thread_id, created_at FROM ${T.threads}
WHERE created_at >= ? AND deleted_at IS NULL
`;

export function todayRunsSql(s: SchemaView): string {
  const error = s.has("actividad")
    ? `(
    SELECT substr(json_extract(err.payload_json, '$.failure.message'), 1, ${300 + MASK_MARGIN})
    FROM ${T.items} err
    WHERE r.status = 'failed' AND err.thread_id = r.thread_id AND err.run_id = r.run_id
      AND err.type = 'error' AND err.status = 'failed'
    ORDER BY err.updated_at DESC LIMIT 1
  )`
    : "NULL";
  // Finales de subagentes nativos (sin runs): del ítem `subagent` del padre. Solo se miran los
  // padres con runs de hoy o en marcha, por índice.
  const subagents = s.has("actividad")
    ? `
UNION ALL
SELECT json_extract(si.payload_json, '$.childThreadId') AS thread_id, si.turn_item_id AS run_id, si.status,
  json_extract(si.payload_json, '$.startedAt') AS started_at, json_extract(si.payload_json, '$.completedAt') AS completed_at,
  CASE WHEN si.status = 'failed' THEN substr(CAST(json_extract(si.payload_json, '$.result') AS TEXT), 1, ${300 + MASK_MARGIN}) END AS error
FROM ${T.items} si
WHERE si.thread_id IN (SELECT thread_id FROM ${T.runs} WHERE requested_at >= ?1 OR completed_at >= ?1 OR status IN ${ACTIVE_RUN})
  AND si.type = 'subagent' AND si.status IN ('completed', 'failed')
  AND json_extract(si.payload_json, '$.completedAt') >= ?1
  AND NOT EXISTS (SELECT 1 FROM ${T.runs} cr WHERE cr.thread_id = json_extract(si.payload_json, '$.childThreadId'))
  AND EXISTS (SELECT 1 FROM ${T.threads} c WHERE c.thread_id = json_extract(si.payload_json, '$.childThreadId') AND c.deleted_at IS NULL)`
    : "";
  return `
SELECT r.thread_id, r.run_id, r.status, json_extract(r.payload_json, '$.startedAt') AS started_at, r.completed_at, ${error} AS error
FROM ${T.runs} r
WHERE r.completed_at >= ?1 AND r.status IN ('completed', 'failed')${subagents}
`;
}

export function todayRequestsSql(s: SchemaView): string {
  const resolved = s.hasColumn(T.requests, "resolved_at") ? "resolved_at" : "NULL";
  return `
SELECT runtime_request_id AS id, thread_id, kind, created_at, ${resolved} AS resolved_at, status
FROM ${T.requests}
WHERE created_at >= ? AND kind <> 'auth_refresh'
`;
}

/**
 * Tarjetas de espera de hoy que no tienen petición de T3 detrás (secretos, enlaces o las de
 * proveedores sin peticiones). Solo mira threads con runs de hoy o en marcha, por índice.
 */
export function todayCardsSql(s: SchemaView): string {
  const threadsTouched = s.has("estado")
    ? `SELECT thread_id FROM ${T.runs} WHERE requested_at >= ?1 OR completed_at >= ?1 OR status IN ${ACTIVE_RUN}`
    : `SELECT thread_id FROM ${T.threads} WHERE updated_at >= ?1`;
  const noRequest = s.has("esperas")
    ? `AND NOT EXISTS (SELECT 1 FROM ${T.requests} req WHERE req.runtime_request_id = json_extract(card.payload_json, '$.requestId'))`
    : "";
  return `
SELECT card.turn_item_id AS id, card.thread_id, card.type AS kind,
  COALESCE(json_extract(card.payload_json, '$.startedAt'), card.updated_at) AS created_at,
  json_extract(card.payload_json, '$.completedAt') AS resolved_at,
  card.status
FROM ${T.items} card
WHERE card.thread_id IN (${threadsTouched})
  AND card.type IN ${WAIT_CARDS}
  AND COALESCE(json_extract(card.payload_json, '$.startedAt'), card.updated_at) >= ?1
  ${noRequest}
`;
}
