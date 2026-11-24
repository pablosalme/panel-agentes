/**
 * Métricas e historia: duración de cada agente, tokens (propios y de la familia), atascos,
 * posibles bucles y la cronología de «Hoy». Todo puro (sin E/S) para probarlo con datos inventados.
 *
 * El navegador repite las tres reglas pequeñas que dependen de la hora (durationMs, busyMs,
 * stuckMs) en public/app.js; si cambian aquí, cambiarlas allí.
 */
import { maskSecrets } from "./mask.ts";
import { classifyWait, DEFAULT_ESCALATE_MIN, LIVE_STATUSES, oneLine, shortToolName } from "./model.ts";
import type { Agent, AgentMetrics, LoopSignal, T3Status, Today, TodayEvent, TokenTotals } from "./types.ts";

// ---------- tokens ----------

/** Fila agregada por thread de la tabla de turnos del proveedor (queries.ts: tokensSql). */
export interface TokenRow {
  thread_id: string;
  turns: number;
  measured: number;
  input: number | null;
  cached: number | null;
  output: number | null;
}

export function emptyTokens(): TokenTotals {
  return { input: 0, cached: 0, output: 0, turns: 0, measured: 0 };
}

export function tokensFromRow(row: Omit<TokenRow, "thread_id">): TokenTotals {
  return {
    input: row.input ?? 0,
    cached: row.cached ?? 0,
    output: row.output ?? 0,
    turns: row.turns ?? 0,
    measured: row.measured ?? 0,
  };
}

export function addTokens(a: TokenTotals, b: TokenTotals | null | undefined): TokenTotals {
  if (!b) return a;
  return {
    input: a.input + b.input,
    cached: a.cached + b.cached,
    output: a.output + b.output,
    turns: a.turns + b.turns,
    measured: a.measured + b.measured,
  };
}

/** Total de tokens procesados: entrada (caché incluida) + salida. */
export function totalTokens(t: TokenTotals | null | undefined): number {
  return t ? t.input + t.output : 0;
}

/**
 * Tokens de un agente y todos sus descendientes, sin entrar en otros orquestadores (`stop`).
 * Los subagentes nativos no tienen turnos propios en T3: su consumo no se ve por separado.
 */
export function familyTokens(byId: Map<string, Agent>, rootId: string, stop: Set<string> = new Set()): { tokens: TokenTotals | null; members: number } {
  const root = byId.get(rootId);
  if (!root) return { tokens: null, members: 0 };
  let sum = emptyTokens();
  let any = false;
  let members = 0;
  const seen = new Set<string>();
  const stack = [rootId];
  while (stack.length) {
    const id = stack.pop() as string;
    if (seen.has(id) || (id !== rootId && stop.has(id))) continue;
    seen.add(id);
    const a = byId.get(id);
    if (!a) continue;
    members += 1;
    if (a.metrics.tokens) {
      sum = addTokens(sum, a.metrics.tokens);
      any = true;
    }
    stack.push(...a.childIds);
  }
  return { tokens: any ? sum : null, members };
}

/** Pone a cada agente con hijos la suma de tokens de su familia (sin cruzar a otros orquestadores). */
export function applyFamilyTokens(agents: Agent[], stop: Set<string>): Agent[] {
  const byId = new Map(agents.map((a) => [a.id, a]));
  for (const a of agents) {
    a.metrics.familyTokens = a.childIds.length ? familyTokens(byId, a.id, stop).tokens : null;
  }
  return agents;
}

// ---------- duración ----------

/** Fila agregada por thread de los runs (queries.ts: runMetricsSql). */
export interface RunMetricsRow {
  thread_id: string;
  runs: number;
  first_started_at: string | null;
  last_completed_at: string | null;
  busy_done_ms: number | null;
}

const ms = (iso: string | null | undefined) => (iso ? Date.parse(iso) : Number.NaN);

/**
 * Duración de un agente: desde que arrancó su primer run hasta el final del último o, si sigue
 * en marcha, hasta ahora. null si nunca arrancó.
 */
export function durationMs(m: Pick<AgentMetrics, "firstStartedAt" | "lastCompletedAt">, status: T3Status, nowMs: number): number | null {
  const start = ms(m.firstStartedAt);
  if (!Number.isFinite(start)) return null;
  const end = LIVE_STATUSES.has(status) ? nowMs : ms(m.lastCompletedAt);
  return Number.isFinite(end) ? Math.max(0, end - start) : null;
}

/** Tiempo trabajando: suma de lo que duraron sus runs, más el que está en marcha. */
export function busyMs(m: Pick<AgentMetrics, "busyDoneMs">, status: T3Status, activityStartedAt: string | null, nowMs: number): number {
  const live = LIVE_STATUSES.has(status) && status !== "queued" ? nowMs - ms(activityStartedAt) : 0;
  return Math.max(0, m.busyDoneMs) + (Number.isFinite(live) && live > 0 ? live : 0);
}

// ---------- atascos ----------

/** Estados en los que el agente trabaja él mismo (esperar a sus hijos no cuenta). */
const WORKING = new Set<T3Status>(["preparing", "starting", "running"]);

/**
 * ¿Atascado? En marcha, sin peticiones pendientes, y sin actividad nueva (suya o de sus hijos
 * vivos: un padre con un subagente en primer plano no está atascado) desde hace `minutes`.
 * Devuelve cuánto lleva quieto (ms) o null. Un comando largo (tests, una compilación) también
 * cuenta: el aviso dice qué estaba haciendo para que se vea si es normal.
 */
export function stuckMs(a: Pick<Agent, "status" | "waitingOnUser" | "lastActivityAt"> & { liveActivityAt?: string }, nowMs: number, minutes: number): number | null {
  if (!WORKING.has(a.status) || a.waitingOnUser) return null;
  const idle = nowMs - ms(a.liveActivityAt ?? a.lastActivityAt);
  return Number.isFinite(idle) && idle >= minutes * 60_000 ? idle : null;
}

// ---------- bucles ----------

/** Últimas llamadas a herramientas de un thread (queries.ts: loopSql), de la más nueva a la más vieja. */
export interface ToolCallRow {
  type: string;
  tool: string | null;
  sig: string | null;
  /** Ediciones: fichero y diff (longitud, cabeza y cola). */
  file_name?: string | null;
  diff_len?: number | null;
  diff_head?: string | null;
  diff_tail?: string | null;
}

/** FNV-1a de 32 bits: basta para comparar diffs (no es criptográfico). */
function fnv1a(text: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h.toString(16);
}

/**
 * Firma de una llamada: herramienta + argumentos. Una edición se firma con su fichero y su diff
 * (dos ediciones distintas del mismo fichero no son la misma llamada; dos títulos «Changed files»,
 * tampoco). Sin nada que comparar, null.
 */
export function callSignature(call: ToolCallRow): string | null {
  if (call.type === "file_change" && call.file_name) {
    return `${call.file_name}#${fnv1a(`${call.diff_len ?? 0}|${call.diff_head ?? ""}|${call.diff_tail ?? ""}`)}`;
  }
  return call.sig;
}

const LOOP_LABELS: Record<string, string> = {
  command_execution: "Comando",
  file_search: "Busca ficheros",
  web_search: "Busca en la web",
  file_change: "Edita fichero",
};

/** Ventana y umbral calibrados con la BD real (2026-11-24): ≥ 8 iguales en 20 solo en 4 de 295 threads. */
export const LOOP_WINDOW = 20;
export const LOOP_THRESHOLD = 8;

/**
 * Posible bucle: la misma llamada (herramienta y argumentos idénticos) al menos `threshold`
 * veces entre las últimas `window`. Es una pista, no una certeza: un sondeo legítimo («espera y
 * mira») también la dispara. Las llamadas sin argumentos no cuentan (no se pueden comparar).
 */
export function detectLoop(calls: ToolCallRow[], window = LOOP_WINDOW, threshold = LOOP_THRESHOLD): LoopSignal | null {
  const recent = calls.slice(0, window);
  const counts = new Map<string, { n: number; call: ToolCallRow }>();
  for (const call of recent) {
    const sig = callSignature(call);
    if (!sig) continue;
    const key = `${call.type}|${call.tool ?? ""}|${sig}`;
    const entry = counts.get(key) ?? { n: 0, call };
    entry.n += 1;
    counts.set(key, entry);
  }
  let best: { n: number; call: ToolCallRow } | null = null;
  for (const entry of counts.values()) if (!best || entry.n > best.n) best = entry;
  if (!best || best.n < threshold) return null;
  const name = shortToolName(best.call.tool) || LOOP_LABELS[best.call.type] || best.call.type;
  const arg = oneLine(maskSecrets(best.call.type === "file_change" && best.call.file_name ? best.call.file_name : argumentOf(best.call.sig)), 70);
  return { count: best.n, window: recent.length, label: maskSecrets(`${name}${arg ? ` «${arg}»` : ""}`) };
}

function argumentOf(sig: string | null): string {
  if (!sig) return "";
  try {
    const parsed = JSON.parse(sig) as unknown;
    if (typeof parsed === "string") return parsed;
    if (parsed && typeof parsed === "object") {
      const obj = parsed as Record<string, unknown>;
      for (const key of ["command", "description", "file_path", "path", "pattern", "query", "url", "threadId"]) {
        if (typeof obj[key] === "string") return obj[key] as string;
      }
    }
  } catch {
    // no es JSON: se usa tal cual
  }
  return sig;
}

// ---------- hoy ----------

export interface TodayRunRow {
  thread_id: string;
  run_id: string;
  status: string;
  started_at: string | null;
  completed_at: string;
  error: string | null;
}

export interface TodayWaitRow {
  id: string;
  thread_id: string;
  kind: string;
  created_at: string;
  resolved_at: string | null;
  status: string;
}

export interface TodayInput {
  since: string;
  starts: { thread_id: string; created_at: string }[];
  runs: TodayRunRow[];
  waits: TodayWaitRow[];
  tokens: TokenTotals | null;
  /** Partes que no se pudieron leer por el esquema (para decirlo en la vista). */
  missing: string[];
}

const WAIT_KIND_LABEL: Record<string, string> = {
  user_input: "pregunta",
  user_input_request: "pregunta",
  approval: "aprobación",
  approval_request: "aprobación",
  command: "aprobación de comando",
  file_change: "aprobación de cambio",
  secret_request: "secreto",
  link_request: "enlace",
};

/** Estado de una petición o tarjeta de espera de T3 → cómo acabó (para «Hoy»). */
export function waitState(status: string | null | undefined): NonNullable<TodayEvent["waitState"]> {
  const s = (status ?? "").toLowerCase();
  if (s === "pending" || s === "waiting" || s === "running") return "pending";
  if (["resolved", "completed", "answered", "approved", "denied", "rejected", "declined"].includes(s)) return "resolved";
  if (s.startsWith("cancel") || s === "interrupted" || s === "superseded" || s === "aborted") return "cancelled";
  if (s.startsWith("expir") || s === "timed_out" || s === "timeout") return "expired";
  return "closed";
}

/** Máximo de sucesos que se mandan al navegador (los más recientes). */
const TODAY_MAX = 600;

/**
 * Cronología del día: qué arrancó (threads creados), qué terminó (último run completado de cada
 * thread), qué falló (cada run fallido) y qué esperó a Pablo o a su orquestador (cada petición).
 */
export function buildToday(input: TodayInput, agents: Map<string, Agent>, orchestratorIds: Set<string>, now = new Date(), escalateMin = DEFAULT_ESCALATE_MIN): Today {
  const events: TodayEvent[] = [];
  for (const s of input.starts) events.push({ at: s.created_at, kind: "start", threadId: s.thread_id, detail: null });

  const lastDone = new Map<string, TodayRunRow>();
  for (const r of input.runs) {
    if (r.status === "failed") {
      const durationMs = Number.isFinite(ms(r.started_at)) ? Math.max(0, ms(r.completed_at) - ms(r.started_at)) : null;
      events.push({ at: r.completed_at, kind: "fail", threadId: r.thread_id, detail: oneLine(maskSecrets(r.error), 200) || null, durationMs });
    } else if (r.status === "completed") {
      const prev = lastDone.get(r.thread_id);
      if (!prev || r.completed_at > prev.completed_at) lastDone.set(r.thread_id, r);
    }
  }
  for (const r of lastDone.values()) {
    const durationMs = Number.isFinite(ms(r.started_at)) ? Math.max(0, ms(r.completed_at) - ms(r.started_at)) : null;
    events.push({ at: r.completed_at, kind: "done", threadId: r.thread_id, detail: null, durationMs });
  }

  for (const w of input.waits) {
    const agent = agents.get(w.thread_id);
    const resolved = w.resolved_at && Number.isFinite(ms(w.resolved_at)) ? w.resolved_at : null;
    const state = waitState(w.status);
    // La que sigue pendiente se clasifica como en el kanban; las demás, por su tipo y por lo que
    // tardaron (una pregunta que esperó más del límite pasó a Pablo). Una cancelada o caducada
    // sin fecha de cierre no cuenta como que sigue esperando.
    const live = agent?.waitingOnUser && agent.waitingOnUser.requestId === w.id ? agent.waitingOnUser.for : null;
    const waitedMs = resolved ? ms(resolved) - ms(w.created_at) : state === "pending" ? now.getTime() - ms(w.created_at) : Number.NaN;
    const audience =
      live ??
      (agent
        ? classifyWait(w.kind, agent, orchestratorIds.has(agent.id), { waitedMs: Number.isFinite(waitedMs) ? waitedMs : undefined, escalateAfterMs: escalateMin * 60_000 }).for
        : "pablo");
    events.push({
      at: w.created_at,
      kind: "wait",
      threadId: w.thread_id,
      detail: WAIT_KIND_LABEL[w.kind] ?? oneLine(maskSecrets(w.kind), 40),
      waitFor: audience,
      waitState: state,
      resolvedAt: resolved,
      durationMs: resolved ? Math.max(0, ms(resolved) - ms(w.created_at)) : null,
    });
  }

  events.sort((x, y) => y.at.localeCompare(x.at) || x.threadId.localeCompare(y.threadId));
  const counts = { start: 0, done: 0, fail: 0, waitPablo: 0, waitOrq: 0 };
  for (const e of events) {
    if (e.kind === "wait") {
      if (e.waitFor === "orquestador") counts.waitOrq += 1;
      else counts.waitPablo += 1;
    } else counts[e.kind] += 1;
  }
  return {
    since: input.since,
    generatedAt: now.toISOString(),
    events: events.slice(0, TODAY_MAX),
    truncated: events.length > TODAY_MAX,
    counts,
    tokens: input.tokens,
    missing: input.missing,
  };
}

/** Medianoche local de hoy, en ISO (UTC), para comparar con las fechas de T3. */
export function startOfToday(now = new Date()): string {
  const d = new Date(now);
  d.setHours(0, 0, 0, 0);
  return d.toISOString();
}
