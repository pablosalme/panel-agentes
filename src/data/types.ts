/** Estados de thread tal y como los nombra T3 Code. */
export type T3Status =
  | "idle"
  | "preparing"
  | "queued"
  | "starting"
  | "running"
  | "waiting"
  | "completed"
  | "interrupted"
  | "failed"
  | "cancelled"
  | "rolled_back";

/** Columnas del kanban, en orden de izquierda a derecha. */
export type Column = "cola" | "trabajando" | "esperandote" | "pausa" | "hecho" | "error";

export type AgentKind = "orquestador" | "principal" | "hijo" | "subagente";

/** Fila cruda que devuelve la consulta de threads (ver queries.ts). */
export interface ThreadRow {
  thread_id: string;
  project_id: string;
  title: string;
  default_provider: string;
  provider_instance_id: string | null;
  created_at: string;
  updated_at: string;
  archived_at: string | null;
  model: string | null;
  parent_thread_id: string | null;
  relationship: string | null;
  root_thread_id: string | null;
  side_chat: number | null;
  creation_source: string | null;
  created_by: string | null;
  pinned_at: string | null;
  settled_override: string | null;
  settled_at: string | null;
  snoozed_until: string | null;
  branch: string | null;
  worktree_path: string | null;
  runtime_mode: string | null;
  active_provider_thread_id: string | null;
  activity_status: string | null;
  activity_started_at: string | null;
  presented_status: string | null;
  presented_requested_at: string | null;
  presented_started_at: string | null;
  presented_completed_at: string | null;
  has_active_run: number;
  pending_request_kind: string | null;
  pending_request_at: string | null;
  pending_request_id: string | null;
  waiting_card_type: string | null;
  waiting_card_at: string | null;
  waiting_card_id: string | null;
  bg_subagents: number;
  bg_tools: number;
  bg_commands: number;
  provider_bg_tasks_json: string | null;
  item_count: number | null;
  last_item_type: string | null;
  last_item_status: string | null;
  last_item_title: string | null;
  last_item_tool: string | null;
  last_item_input: string | null;
  last_item_text: string | null;
  last_item_updated_at: string | null;
  /** Ítem `subagent` del padre, solo para subagentes nativos sin runs (T3 no les crea runs). */
  subagent_status: string | null;
  subagent_started_at: string | null;
  subagent_completed_at: string | null;
  subagent_updated_at: string | null;
  last_error_message: string | null;
  pull_requests_json: string | null;
  project_title: string | null;
  workspace_root: string | null;
}

export interface PullRequestRef {
  number: number;
  url: string;
  repository: string;
  state: string | null;
}

/** A quién espera una petición pendiente: a Pablo o al orquestador (padre) que la puede contestar. */
export type WaitAudience = "pablo" | "orquestador";

export interface WaitInfo {
  /** Tipo legible: «pregunta», «aprobación», «secreto»… */
  kind: string;
  /** Tipo tal y como lo guarda T3 (user_input, approval_request, secret_request…). */
  rawKind: string;
  since: string;
  /** Id de la petición o de la tarjeta de T3 (para no notificar dos veces lo mismo). */
  requestId: string | null;
  for: WaitAudience;
  /** Por qué es de Pablo o de su orquestador, en una frase. */
  reason: string;
}

/** Tokens según los turnos del proveedor que guarda T3 (no hay coste en la BD). */
export interface TokenTotals {
  /** Entrada, incluida la leída de caché. */
  input: number;
  /** Parte de la entrada que salió de la caché. */
  cached: number;
  output: number;
  turns: number;
  /** Turnos con datos de uso (algunos proveedores no los dan). */
  measured: number;
}

/** Pista de bucle: la misma llamada repetida muchas veces entre las últimas. */
export interface LoopSignal {
  count: number;
  window: number;
  /** Herramienta y argumento repetidos, ya enmascarados. */
  label: string;
}

export interface AgentMetrics {
  runs: number;
  /** Inicio del primer run. */
  firstStartedAt: string | null;
  /** Fin del último run terminado. */
  lastCompletedAt: string | null;
  /** Suma de lo que duraron los runs terminados (ms). */
  busyDoneMs: number;
  tokens: TokenTotals | null;
  /** Suma de la familia (él y sus descendientes, sin cruzar a otros orquestadores); solo si tiene hijos. */
  familyTokens: TokenTotals | null;
  /** Solo se calcula mientras trabaja. */
  loop: LoopSignal | null;
}

export interface TodayEvent {
  at: string;
  kind: "start" | "done" | "fail" | "wait";
  threadId: string;
  /** Error enmascarado (fail) o tipo de petición (wait). */
  detail: string | null;
  waitFor?: WaitAudience;
  /** Cómo acabó la petición: sigue pendiente, resuelta, cancelada, caducada u otra cosa (cerrada). */
  waitState?: "pending" | "resolved" | "cancelled" | "expired" | "closed";
  resolvedAt?: string | null;
  /** Duración del run (done, fail) o de la espera (wait). */
  durationMs?: number | null;
}

/** Cronología de hoy (desde la medianoche local del servidor). */
export interface Today {
  since: string;
  generatedAt: string;
  events: TodayEvent[];
  truncated: boolean;
  counts: { start: number; done: number; fail: number; waitPablo: number; waitOrq: number };
  tokens: TokenTotals | null;
  missing: string[];
  /** Agentes archivados que salen en los sucesos (el navegador no los tiene si no los pide). */
  extra?: Agent[];
}

export interface Agent {
  id: string;
  title: string;
  kind: AgentKind;
  projectId: string;
  projectTitle: string;
  workspaceRoot: string | null;
  provider: string;
  providerInstanceId: string;
  model: string | null;
  status: T3Status;
  column: Column;
  /** Petición pendiente (pregunta, aprobación, secreto, enlace), sea para Pablo o para su orquestador. */
  waitingOnUser: WaitInfo | null;
  pendingChildren: number;
  statusSince: string;
  lastActivityAt: string;
  /** Última actividad suya o de sus descendientes vivos (para no dar por atascado a un padre que espera a un subagente). */
  liveActivityAt: string;
  now: { icon: string; text: string; status: string | null } | null;
  parentId: string | null;
  rootId: string | null;
  /** Todos sus hijos, también los archivados (que el navegador solo tiene si los pide). */
  childIds: string[];
  activeChildren: number;
  /** Hijos directos archivados. */
  archivedKids: number;
  /** Descendientes archivados sin entrar en otros orquestadores (para el contador de cada ficha). */
  archivedBelow: number;
  archived: boolean;
  settled: boolean;
  snoozed: boolean;
  pinned: boolean;
  createdAt: string;
  updatedAt: string;
  itemCount: number;
  creationSource: string | null;
  createdBy: string | null;
  branch: string | null;
  worktreePath: string | null;
  runtimeMode: string | null;
  pullRequests: PullRequestRef[];
  lastError: string | null;
  /** Tenía padre en su linaje, pero ese padre ya no existe en T3 (hijo suelto). */
  orphan: boolean;
  /** Inicio del run activo (para el tiempo trabajando en vivo). */
  activityStartedAt: string | null;
  metrics: AgentMetrics;
}

/** Tabla o columna que el panel usa y no está en la BD de T3 (column null = falta la tabla). */
export interface SchemaIssue {
  table: string;
  column: string | null;
  /** Funciones del panel que se pierden por ello. */
  features: string[];
}

/** Resultado de comparar el esquema real de T3 con el que espera el panel (schema.ts). */
export interface SchemaReport {
  /** Todo cuadra: tablas, columnas, versión de T3 y migración. */
  ok: boolean;
  /** Se pueden leer los threads (puede faltar algo opcional). */
  compatible: boolean;
  expected: { t3Version: string; migrationId: number; migrationName: string };
  found: { t3Version: string | null; migrationId: number | null; migrationName: string | null };
  missing: SchemaIssue[];
  /** Funciones del panel desactivadas por lo que falta. */
  degraded: string[];
  versionChanged: boolean;
  /** Una línea legible para el banner, la salud y el log. */
  summary: string;
  checkedAt: string;
}

export interface SourceState {
  ok: boolean;
  error: string | null;
  /** Comprobación del esquema de T3; null si aún no se pudo abrir la BD. */
  schema: SchemaReport | null;
  dbPath: string;
  t3Running: boolean | null;
  /** Id de entorno de T3, para los enlaces t3-thread:// que abren un thread en la app. */
  environmentId: string | null;
  checkedAt: string;
}

/** Fila del mapa de orquestadores (general.md): ámbito → thread. */
export interface MapEntry {
  scope: string;
  threadId: string;
  role: "orquestador" | "supervisor";
}

/** Resultado de leer el mapa. Si no se puede, `ok` es false y se detecta por título y pin. */
export interface MapRead {
  ok: boolean;
  path: string;
  error: string | null;
  entries: MapEntry[];
}

/** Tarea programada de T3, sin prompt ni datos de webhook. */
export interface ScheduledTask {
  id: string;
  title: string;
  enabled: boolean;
  threadId: string | null;
  projectId: string;
  schedule: string;
  nextRunAt: string | null;
  lastRunAt: string | null;
  lastRunStatus: string | null;
}

export type OrgRole = "general" | "orquestador" | "supervisor";

export interface OrgNode {
  threadId: string;
  scope: string;
  role: OrgRole;
  /** Está en el mapa de general.md. */
  inMap: boolean;
  /** Orden en el mapa (los que no están, al final). */
  order: number;
  /** Fecha del fichero de estado del orquestador, si existe (solo se mira la fecha, no se lee). */
  stateUpdatedAt: string | null;
}

export type WarningKind =
  | "map_unreadable"
  | "map_missing"
  | "map_archived"
  | "not_in_map"
  | "scope_mismatch"
  | "duplicate_scope"
  | "no_state_file"
  | "orphan";

export interface OrgWarning {
  kind: WarningKind;
  threadId: string | null;
  scope: string | null;
  text: string;
}

/** Entorno remoto enlazado (solo lo que guarda la BD local; nunca secretos ni direcciones). */
export interface LinkedEnvironment {
  id: string;
  label: string;
  access: string | null;
  linkedAt: string | null;
  expiresAt: string | null;
  lastReachedAt: string | null;
  lastError: string | null;
  fenced: boolean;
  state: "ok" | "error" | "caducado" | "aislado" | "sin-contacto";
}

export interface Org {
  map: { ok: boolean; error: string | null; entries: number };
  nodes: OrgNode[];
  warnings: OrgWarning[];
  scheduled: ScheduledTask[];
  /** Entornos enlazados de T3; sus threads no están en la BD local. */
  environments: LinkedEnvironment[];
}

/** Ajustes del servidor que el navegador enseña (no se cambian desde el navegador). */
export interface PanelInfo {
  notify: { enabled: boolean; reason: string };
  /** Minutos tras los que una pregunta de un hijo sin contestar pasa a Pablo (PANEL_ESCALATE_MIN). */
  escalateMin: number;
}

export interface Snapshot {
  generatedAt: string;
  source: SourceState;
  agents: Agent[];
  org: Org;
  /** Threads archivados en total (el navegador no los recibe salvo con «Ver archivados»). */
  archivedTotal?: number;
  /** Lo pone el servidor al mandar el estado. */
  panel?: PanelInfo;
}

export interface TimelineItem {
  id: string;
  ordinal: number;
  type: string;
  status: string;
  icon: string;
  label: string;
  summary: string;
  startedAt: string | null;
  updatedAt: string;
}
