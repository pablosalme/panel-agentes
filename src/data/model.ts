import { maskSecrets } from "./mask.ts";
import type { Agent, AgentKind, Column, PullRequestRef, T3Status, ThreadRow, TimelineItem, WaitAudience } from "./types.ts";

const KNOWN_STATUSES = new Set<T3Status>([
  "idle",
  "preparing",
  "queued",
  "starting",
  "running",
  "waiting",
  "completed",
  "interrupted",
  "failed",
  "cancelled",
  "rolled_back",
]);

const ACTIVE_RUN_STATUSES = new Set(["preparing", "starting", "running", "waiting"]);
/** Estados del último run que dejan esperar a trabajo en segundo plano (como en T3). */
const SETTLED_FOR_BACKGROUND = new Set(["cancelled", "completed", "failed", "interrupted", "waiting"]);

export const LIVE_STATUSES = new Set<T3Status>(["queued", "preparing", "starting", "running", "waiting"]);

function asStatus(value: string | null | undefined): T3Status {
  return value && KNOWN_STATUSES.has(value as T3Status) ? (value as T3Status) : "idle";
}

interface ProviderTask {
  kind?: string;
  awaited?: boolean;
}

function parseJson<T>(text: string | null | undefined, fallback: T): T {
  if (!text) return fallback;
  try {
    return JSON.parse(text) as T;
  } catch {
    return fallback;
  }
}

/**
 * Trabajo en segundo plano que mantiene a un thread "esperando" aunque su run haya acabado
 * (hijos delegados o subagentes que siguen en marcha). Reproduce derivePendingBackgroundWork
 * y backgroundWorkHoldsCompletion de T3: comandos y monitores no cuentan.
 */
export function pendingChildrenCount(row: ThreadRow): number {
  if (row.has_active_run) return 0;
  if (!row.presented_status || !SETTLED_FOR_BACKGROUND.has(row.presented_status)) return 0;
  const providerTasks = parseJson<ProviderTask[]>(row.provider_bg_tasks_json, []);
  const holding = providerTasks.filter(
    (task) => task.awaited === true || task.kind === "subagent" || task.kind === "background_task",
  ).length;
  return Math.max(holding, (row.bg_subagents ?? 0) + (row.bg_tools ?? 0));
}

/** Estado del ítem `subagent` del padre → estado de thread (subagentes nativos, sin runs). */
const SUBAGENT_ITEM_STATUS: Record<string, T3Status> = {
  pending: "starting",
  running: "running",
  waiting: "waiting",
  completed: "completed",
  failed: "failed",
  interrupted: "interrupted",
  cancelled: "cancelled",
};

/** ¿Subagente nativo sin runs, con su estado en el ítem `subagent` del padre? */
export function fromSubagentItem(row: Pick<ThreadRow, "activity_status" | "presented_status" | "subagent_status">): boolean {
  return !row.activity_status && !row.presented_status && Boolean(row.subagent_status);
}

/** Estado del thread con las mismas reglas que t3_thread_list. */
export function deriveStatus(row: ThreadRow): T3Status {
  if (row.activity_status && ACTIVE_RUN_STATUSES.has(row.activity_status)) {
    return asStatus(row.activity_status);
  }
  // T3 no crea runs para los subagentes nativos: manda el ítem `subagent` de su padre.
  if (fromSubagentItem(row)) return SUBAGENT_ITEM_STATUS[row.subagent_status ?? ""] ?? "idle";
  const settled = asStatus(row.presented_status);
  if (settled === "failed") return settled;
  return pendingChildrenCount(row) > 0 ? "waiting" : settled;
}

/** Columna del kanban para un estado. Lo que espera a Pablo gana a todo lo demás. */
export function statusToColumn(status: T3Status, waitingOnUser: boolean, snoozed = false): Column {
  if (waitingOnUser) return "esperandote";
  switch (status) {
    case "queued":
    case "preparing":
    case "starting":
      return "cola";
    case "running":
    case "waiting":
      return "trabajando";
    case "completed":
      return snoozed ? "pausa" : "hecho";
    case "failed":
    case "cancelled":
      return "error";
    default:
      return "pausa";
  }
}

export function agentKind(row: Pick<ThreadRow, "thread_id" | "title" | "relationship" | "creation_source">): AgentKind {
  if (row.relationship === "subagent") {
    if (row.creation_source === "provider") return "subagente";
    if (row.thread_id.startsWith("thread:delegated-task:")) return "hijo";
    return row.creation_source === "mcp" ? "hijo" : "subagente";
  }
  if (/^Orquestador\s*·/u.test(row.title.trim())) return "orquestador";
  return "principal";
}

const ICONS: Record<string, string> = {
  command_execution: "terminal",
  dynamic_tool: "tool",
  file_change: "edit",
  file_search: "search",
  web_search: "globe",
  assistant_message: "message",
  user_message: "user",
  reasoning: "brain",
  subagent: "branch",
  thread_created: "branch",
  error: "alert",
  user_input_request: "question",
  approval_request: "question",
  secret_request: "key",
  link_request: "link",
  notification: "bell",
  compaction: "compress",
  system_notice: "info",
  run_interrupt_request: "stop",
  run_interrupt_result: "stop",
};

const LABELS: Record<string, string> = {
  command_execution: "Comando",
  dynamic_tool: "Herramienta",
  file_change: "Edita fichero",
  file_search: "Busca ficheros",
  web_search: "Busca en la web",
  assistant_message: "Mensaje",
  user_message: "Mensaje recibido",
  reasoning: "Pensando",
  subagent: "Subagente",
  thread_created: "Crea thread",
  error: "Error",
  user_input_request: "Pregunta",
  approval_request: "Aprobación",
  secret_request: "Pide un secreto",
  link_request: "Pide enlazar",
  notification: "Aviso",
  compaction: "Compacta contexto",
  system_notice: "Aviso del sistema",
  run_interrupt_request: "Petición de parada",
  run_interrupt_result: "Parada",
};

/** Quita el Markdown más común para leer el texto en una línea. */
export function plainText(text: string): string {
  return text
    .replace(/```[a-z]*\n?/gi, "")
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/(\*\*|__)(.+?)\1/g, "$2")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/^\s{0,3}(#{1,6}|>|[-*+]|\d+\.)\s+/gm, "");
}

/** Recorta un texto (ya enmascarado) a `max` caracteres con «…», sin tocar el resto. */
export function clipText(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

/** Una línea legible: quita Markdown, colapsa espacios y recorta. Enmascarar antes de llamarla. */
export function oneLine(text: string | null | undefined, max = 140): string {
  if (!text) return "";
  const flat = plainText(text).replace(/\s+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

/** Nombre corto de herramienta: mcp__t3-code__t3_thread_list → t3_thread_list. */
export function shortToolName(name: string | null | undefined): string {
  if (!name) return "";
  const parts = name.split("__");
  return parts.length >= 3 ? parts.slice(2).join("__") : name;
}

function toolArgument(input: string | null): string {
  if (!input) return "";
  const parsed = parseJson<unknown>(input, input);
  if (typeof parsed === "string") return parsed;
  if (parsed && typeof parsed === "object") {
    const obj = parsed as Record<string, unknown>;
    for (const key of ["description", "command", "file_path", "path", "pattern", "query", "url", "prompt", "title", "threadId"]) {
      const value = obj[key];
      if (typeof value === "string" && value.trim()) return value;
    }
    return JSON.stringify(obj);
  }
  return String(parsed);
}

export interface ItemLike {
  type: string | null;
  status: string | null;
  title: string | null;
  tool: string | null;
  input: string | null;
  text: string | null;
}

/** Resumen de un ítem de T3 en una etiqueta + texto (ya enmascarado). */
export function summarizeItem(item: ItemLike, max = 140): { icon: string; label: string; text: string } {
  const type = item.type ?? "";
  const icon = ICONS[type] ?? "dot";
  let label = LABELS[type] ?? type;
  let text = "";
  switch (type) {
    case "command_execution":
      text = item.title || item.input || "";
      break;
    case "dynamic_tool":
      label = shortToolName(item.tool) || item.title || label;
      text = toolArgument(item.input);
      break;
    case "reasoning":
      text = item.text || "";
      break;
    case "subagent":
      label = item.title ? `Subagente · ${item.title}` : label;
      text = item.text || "";
      break;
    default:
      text = item.text || item.title || toolArgument(item.input);
  }
  // Primero se enmascara el texto entero y luego se recorta (recortar antes podía partir un secreto).
  return { icon, label: oneLine(maskSecrets(label), 60), text: oneLine(maskSecrets(text), max) };
}

export interface RawTimelineRow {
  id: string;
  ordinal: number;
  type: string;
  status: string;
  updated_at: string;
  started_at: string | null;
  title: string | null;
  tool: string | null;
  input: string | null;
  text: string | null;
}

export function timelineItem(row: RawTimelineRow): TimelineItem {
  const s = summarizeItem(row, 400);
  return {
    id: row.id,
    ordinal: row.ordinal,
    type: row.type,
    status: row.status,
    icon: s.icon,
    label: s.label,
    summary: s.text,
    startedAt: row.started_at,
    updatedAt: row.updated_at,
  };
}

const WAITING_LABEL: Record<string, string> = {
  user_input: "pregunta",
  user_input_request: "pregunta",
  approval: "aprobación",
  approval_request: "aprobación",
  command: "aprobación de comando",
  file_change: "aprobación de cambio",
  secret_request: "secreto",
  link_request: "enlace",
};

function latestIso(...values: (string | null | undefined)[]): string {
  let best = "";
  for (const value of values) if (value && value > best) best = value;
  return best;
}

function isSnoozed(until: string | null, nowMs: number): boolean {
  if (!until) return false;
  const ms = Date.parse(until);
  return Number.isFinite(ms) && ms > nowMs;
}

/** Peticiones que solo puede resolver Pablo, las haga quien las haga: herramientas, secretos y enlaces. */
const ONLY_PABLO: Record<string, string> = {
  approval: "aprobación de herramienta: solo la puedes dar tú",
  approval_request: "aprobación de herramienta: solo la puedes dar tú",
  command: "aprobación de comando: solo la puedes dar tú",
  file_change: "aprobación de cambio: solo la puedes dar tú",
  secret_request: "pide un secreto: solo lo puedes dar tú",
  link_request: "pide enlazar una cuenta o un entorno: solo lo puedes hacer tú",
};
/** Preguntas que puede contestar el orquestador de un hijo (t3_pending_request). */
const QUESTIONS = new Set(["user_input", "user_input_request"]);

/** Minutos que una pregunta puede esperar a su orquestador antes de pasar a Pablo (PANEL_ESCALATE_MIN). */
export const DEFAULT_ESCALATE_MIN = 10;

/** Minutos para escalar según PANEL_ESCALATE_MIN (de 1 a 1440; si no, el valor por defecto). */
export function escalateMinFromEnv(env: NodeJS.ProcessEnv = process.env): number {
  const raw = Number(env.PANEL_ESCALATE_MIN);
  return Number.isFinite(raw) && raw >= 1 && raw <= 1440 ? Math.round(raw) : DEFAULT_ESCALATE_MIN;
}

/** Orden de restricción de una petición: 0 = solo Pablo (o desconocida), 1 = pregunta. */
export function waitRank(rawKind: string): number {
  return QUESTIONS.has(rawKind) ? 1 : 0;
}

export interface WaitContext {
  /** Padre del agente (ya enlazado por buildTree), con su espera ya clasificada. */
  parent?: Pick<Agent, "archived" | "waitingOnUser"> | null;
  /** Cuánto lleva (o llevó) sin resolverse la petición (ms). */
  waitedMs?: number;
  /** A partir de cuánto pasa a Pablo una pregunta sin contestar (ms). */
  escalateAfterMs?: number;
}

/**
 * ¿A quién espera una petición pendiente?
 * - A Pablo: aprobaciones de herramientas, secretos y enlaces (las haga quien las haga), y cualquier
 *   petición de un orquestador o de un thread de nivel superior (o de un hijo cuyo padre ya no existe).
 * - A su orquestador: las preguntas de un hijo, que su padre puede contestar sin molestar a Pablo,
 *   salvo que el padre esté archivado o parado esperando a Pablo, o que la pregunta lleve más de
 *   `escalateAfterMs` sin contestar: entonces pasa a Pablo.
 * Un tipo desconocido se trata como de Pablo: mejor avisar de más que de menos.
 */
export function classifyWait(
  rawKind: string,
  agent: Pick<Agent, "kind" | "parentId" | "orphan">,
  isOrchestrator: boolean,
  ctx: WaitContext = {},
): { for: WaitAudience; reason: string } {
  const only = ONLY_PABLO[rawKind];
  if (only) return { for: "pablo", reason: only };
  if (isOrchestrator || agent.kind === "orquestador") return { for: "pablo", reason: "es un orquestador: le contestas tú" };
  if (!agent.parentId) return { for: "pablo", reason: agent.orphan ? "su padre ya no existe: le contestas tú" : "thread de nivel superior: le contestas tú" };
  if (!QUESTIONS.has(rawKind)) return { for: "pablo", reason: "petición de un tipo desconocido: por si acaso, te avisa a ti" };
  if (ctx.parent?.archived) return { for: "pablo", reason: "su padre está archivado: le contestas tú" };
  if (ctx.parent?.waitingOnUser?.for === "pablo") return { for: "pablo", reason: "su padre está parado esperándote: le contestas tú" };
  const limit = ctx.escalateAfterMs;
  if (limit !== undefined && ctx.waitedMs !== undefined && ctx.waitedMs >= limit) {
    return { for: "pablo", reason: `pregunta de un hijo sin contestar en ${Math.round(limit / 60_000)} min: pasa a ti` };
  }
  return { for: "orquestador", reason: "pregunta de un hijo: la puede contestar su orquestador" };
}

/**
 * Clasifica las esperas de todos los agentes (después de buildTree, que fija padres y huérfanos).
 * `orchestratorIds`: threads que el mapa o el título marcan como orquestador, General o Supervisor.
 * Los padres se clasifican antes que sus hijos (un hijo escala si su padre te espera a ti).
 */
export function classifyWaits(
  agents: Agent[],
  orchestratorIds: Set<string>,
  opts: { nowMs?: number; escalateMin?: number } = {},
): Agent[] {
  const byId = new Map(agents.map((a) => [a.id, a]));
  const nowMs = opts.nowMs ?? Date.now();
  const escalateAfterMs = (opts.escalateMin ?? DEFAULT_ESCALATE_MIN) * 60_000;
  const done = new Set<string>();
  const visit = (a: Agent, depth: number): void => {
    if (done.has(a.id)) return;
    done.add(a.id);
    const parent = a.parentId ? byId.get(a.parentId) : undefined;
    if (parent && depth < 64) visit(parent, depth + 1);
    if (!a.waitingOnUser) return;
    const since = Date.parse(a.waitingOnUser.since);
    const c = classifyWait(a.waitingOnUser.rawKind, a, orchestratorIds.has(a.id), {
      parent: parent ?? null,
      waitedMs: Number.isFinite(since) ? nowMs - since : undefined,
      escalateAfterMs,
    });
    a.waitingOnUser.for = c.for;
    a.waitingOnUser.reason = c.reason;
  };
  for (const a of agents) visit(a, 0);
  return agents;
}

/** Convierte una fila de la BD en un agente del panel (sin relaciones). */
export function rowToAgent(row: ThreadRow, nowMs = Date.now()): Agent {
  const status = deriveStatus(row);
  // Petición de T3 o tarjeta de espera: manda la más restrictiva (a igualdad, la petición).
  const requestKind = row.pending_request_kind ?? null;
  const cardKind = row.waiting_card_type ?? null;
  const fromRequest = requestKind !== null && (cardKind === null || waitRank(requestKind) <= waitRank(cardKind));
  const pendingKind = fromRequest ? requestKind : cardKind;
  const pendingAt = fromRequest ? row.pending_request_at : row.waiting_card_at;
  const waitingOnUser = pendingKind
    ? {
        kind: WAITING_LABEL[pendingKind] ?? oneLine(maskSecrets(pendingKind), 40),
        rawKind: maskSecrets(pendingKind).slice(0, 60),
        since: pendingAt ?? row.updated_at,
        requestId: (fromRequest ? row.pending_request_id : row.waiting_card_id) ?? null,
        // Provisional hasta classifyWaits, que conoce padres y orquestadores.
        for: "pablo" as WaitAudience,
        reason: "",
      }
    : null;
  const snoozed = isSnoozed(row.snoozed_until, nowMs);
  const column = statusToColumn(status, waitingOnUser !== null, snoozed);
  const viaItem = fromSubagentItem(row);
  const live = LIVE_STATUSES.has(status);
  const activityStartedAt = viaItem ? (live ? row.subagent_started_at : null) : row.activity_started_at;
  const statusSince = viaItem
    ? ((live ? row.subagent_started_at : row.subagent_completed_at) ?? row.updated_at)
    : live
      ? (row.activity_started_at ?? row.presented_started_at ?? row.presented_requested_at ?? row.updated_at)
      : (row.presented_completed_at ?? row.updated_at);
  const lastActivityAt = latestIso(row.last_item_updated_at, row.updated_at, viaItem ? row.subagent_updated_at : null);
  let now: Agent["now"] = null;
  if (row.last_item_type) {
    const s = summarizeItem({
      type: row.last_item_type,
      status: row.last_item_status,
      title: row.last_item_title,
      tool: row.last_item_tool,
      input: row.last_item_input,
      text: row.last_item_text,
    });
    now = { icon: s.icon, text: s.text ? `${s.label}: ${s.text}` : s.label, status: row.last_item_status };
  }
  const prs = parseJson<PullRequestRef[]>(row.pull_requests_json, [])
    .filter((pr) => pr && pr.number != null)
    .map((pr) => ({
      number: Number(pr.number),
      url: maskSecrets(String(pr.url ?? "")),
      repository: maskSecrets(String(pr.repository ?? "")),
      state: maskSecrets(pr.state ?? null),
    }));
  return {
    id: row.thread_id,
    title: maskSecrets(row.title) || "(sin título)",
    kind: agentKind(row),
    projectId: row.project_id,
    projectTitle: maskSecrets(row.project_title ?? row.project_id),
    workspaceRoot: row.workspace_root,
    provider: row.default_provider,
    providerInstanceId: row.provider_instance_id ?? row.default_provider,
    model: row.model,
    status,
    column,
    waitingOnUser,
    pendingChildren: pendingChildrenCount(row),
    statusSince: waitingOnUser ? waitingOnUser.since : statusSince,
    lastActivityAt,
    // Lo completa buildTree con la actividad de sus descendientes vivos.
    liveActivityAt: lastActivityAt,
    now,
    parentId: row.parent_thread_id,
    rootId: row.root_thread_id,
    childIds: [],
    activeChildren: 0,
    archivedKids: 0,
    archivedBelow: 0,
    archived: row.archived_at !== null,
    settled: row.settled_override === "settled" || row.settled_at !== null,
    snoozed,
    pinned: row.pinned_at !== null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    itemCount: row.item_count ?? 0,
    creationSource: row.creation_source,
    createdBy: row.created_by,
    branch: row.branch,
    worktreePath: row.worktree_path,
    runtimeMode: row.runtime_mode,
    pullRequests: prs,
    lastError: row.last_error_message ? clipText(maskSecrets(row.last_error_message), 300) : null,
    orphan: false,
    activityStartedAt,
    // Lo completa source.ts con los runs, los turnos del proveedor y metrics.ts. Los subagentes
    // nativos no tienen runs: su única ejecución es la del ítem `subagent` del padre.
    metrics: viaItem ? subagentMetrics(row) : { runs: 0, firstStartedAt: null, lastCompletedAt: null, busyDoneMs: 0, tokens: null, familyTokens: null, loop: null },
  };
}

function subagentMetrics(row: ThreadRow): Agent["metrics"] {
  const start = row.subagent_started_at ? Date.parse(row.subagent_started_at) : Number.NaN;
  const end = row.subagent_completed_at ? Date.parse(row.subagent_completed_at) : Number.NaN;
  return {
    runs: row.subagent_started_at ? 1 : 0,
    firstStartedAt: row.subagent_started_at,
    lastCompletedAt: row.subagent_completed_at,
    busyDoneMs: Number.isFinite(start) && Number.isFinite(end) ? Math.max(0, end - start) : 0,
    tokens: null,
    familyTokens: null,
    loop: null,
  };
}

/**
 * Enlaza padres e hijos y cuenta hijos activos. Un padre que no existe (borrado) se deja en null
 * para que el agente aparezca como raíz. Devuelve los agentes en el mismo orden.
 */
export function buildTree(agents: Agent[]): Agent[] {
  const byId = new Map(agents.map((a) => [a.id, a]));
  for (const agent of agents) {
    agent.childIds = [];
    agent.activeChildren = 0;
    agent.orphan = false;
  }
  for (const agent of agents) {
    if (!agent.parentId) continue;
    const parent = byId.get(agent.parentId);
    if (!parent || parent.id === agent.id) {
      agent.orphan = !parent;
      agent.parentId = null;
      continue;
    }
    parent.childIds.push(agent.id);
    if (LIVE_STATUSES.has(agent.status) || agent.waitingOnUser) parent.activeChildren += 1;
  }
  for (const agent of agents) {
    agent.childIds.sort((a, b) => (byId.get(a)?.createdAt ?? "").localeCompare(byId.get(b)?.createdAt ?? ""));
  }
  // Actividad de la familia viva: la suya o la más reciente de sus descendientes en marcha.
  const memo = new Map<string, string>();
  const live = (a: Agent) => LIVE_STATUSES.has(a.status) || a.waitingOnUser !== null;
  const visit = (a: Agent, depth: number): string => {
    const known = memo.get(a.id);
    if (known !== undefined) return known;
    memo.set(a.id, a.lastActivityAt); // por si hay ciclos
    let best = a.lastActivityAt;
    if (depth < 64) {
      for (const id of a.childIds) {
        const k = byId.get(id);
        if (!k || !live(k)) continue;
        const v = visit(k, depth + 1);
        if (v > best) best = v;
      }
    }
    memo.set(a.id, best);
    return best;
  };
  for (const agent of agents) agent.liveActivityAt = visit(agent, 0);
  return agents;
}

/**
 * Cuenta los archivados de cada agente: hijos directos y descendientes sin entrar en otros
 * orquestadores (`stop`). Los calcula el servidor porque el navegador no recibe los archivados.
 */
export function countArchived(agents: Agent[], stop: Set<string>): Agent[] {
  const byId = new Map(agents.map((a) => [a.id, a]));
  for (const a of agents) {
    a.archivedKids = a.childIds.filter((id) => byId.get(id)?.archived).length;
    let below = 0;
    const seen = new Set([a.id]);
    const stack = [...a.childIds];
    while (stack.length) {
      const id = stack.pop() as string;
      if (seen.has(id) || stop.has(id)) continue;
      seen.add(id);
      const k = byId.get(id);
      if (!k) continue;
      if (k.archived) below += 1;
      stack.push(...k.childIds);
    }
    a.archivedBelow = below;
  }
  return agents;
}

/**
 * Agentes que se mandan a quien no pide los archivados: los no archivados y los archivados que
 * son antepasados de alguno de ellos (para no romper la familia).
 */
export function visibleIds(agents: Agent[]): Set<string> {
  const byId = new Map(agents.map((a) => [a.id, a]));
  const out = new Set<string>();
  for (const a of agents) {
    if (a.archived) continue;
    out.add(a.id);
    let p = a.parentId ? byId.get(a.parentId) : undefined;
    while (p && !out.has(p.id)) {
      out.add(p.id);
      p = p.parentId ? byId.get(p.parentId) : undefined;
    }
  }
  return out;
}

/** Copia de un agente en caché para un recálculo (buildTree y las métricas lo modifican). */
export function cloneAgent(a: Agent): Agent {
  return { ...a, childIds: [], metrics: { ...a.metrics }, waitingOnUser: a.waitingOnUser ? { ...a.waitingOnUser } : null };
}

/** Ids de la familia de un agente: ancestros, él mismo y todos sus descendientes. */
export function familyOf(agents: Map<string, Pick<Agent, "id" | "parentId" | "childIds">>, id: string): Set<string> {
  const out = new Set<string>();
  let cursor = agents.get(id);
  const guard = new Set<string>();
  while (cursor && !guard.has(cursor.id)) {
    guard.add(cursor.id);
    out.add(cursor.id);
    cursor = cursor.parentId ? agents.get(cursor.parentId) : undefined;
  }
  const stack = [id];
  while (stack.length) {
    const current = agents.get(stack.pop() as string);
    if (!current) continue;
    out.add(current.id);
    for (const child of current.childIds) if (!out.has(child)) stack.push(child);
  }
  return out;
}
