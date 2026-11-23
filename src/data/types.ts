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
  waiting_card_type: string | null;
  waiting_card_at: string | null;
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
  waitingOnUser: { kind: string; since: string } | null;
  pendingChildren: number;
  statusSince: string;
  lastActivityAt: string;
  now: { icon: string; text: string; status: string | null } | null;
  parentId: string | null;
  rootId: string | null;
  childIds: string[];
  activeChildren: number;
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
}

export interface SourceState {
  ok: boolean;
  error: string | null;
  dbPath: string;
  t3Running: boolean | null;
  /** Id de entorno de T3, para los enlaces t3-thread:// que abren un thread en la app. */
  environmentId: string | null;
  checkedAt: string;
}

export interface Snapshot {
  generatedAt: string;
  source: SourceState;
  agents: Agent[];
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
