import { existsSync, readFileSync, type Stats, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { DatabaseSync, type StatementSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import {
  applyFamilyTokens,
  buildToday,
  detectLoop,
  type RunMetricsRow,
  startOfToday,
  type TodayRunRow,
  type TodayWaitRow,
  type TokenRow,
  type ToolCallRow,
  tokensFromRow,
} from "./metrics.ts";
import { buildTree, classifyWaits, cloneAgent, countArchived, deriveStatus, escalateMinFromEnv, type RawTimelineRow, rowToAgent, timelineItem } from "./model.ts";
import { analyzeOrg, parseMap, type ScheduledRow, scheduledTask } from "./org.ts";
import { type EnvironmentRow, linkedEnvironment } from "./environments.ts";
import {
  ARCHIVED_KEY_SQL,
  ENVIRONMENTS_SQL,
  loopSql,
  runMetricsSql,
  SCHEDULED_SQL,
  TIMELINE_SQL,
  TODAY_STARTS_SQL,
  TODAY_TOKENS_SQL,
  threadsSql,
  todayCardsSql,
  todayRequestsSql,
  todayRunsSql,
  tokensSql,
} from "./queries.ts";
import { checkSchema, readMigration, readSchemaInfo, viewOf } from "./schema.ts";
import type { Agent, MapRead, OrgRole, ScheduledTask, SchemaReport, Snapshot, SourceState, ThreadRow, TimelineItem, Today } from "./types.ts";

/** Estados en los que se buscan bucles (el agente trabaja él mismo). */
const LOOP_STATUSES = new Set(["preparing", "starting", "running"]);

/** Cada cuánto se vuelve a comprobar el esquema aunque no haya cambiado nada (ms). */
const SCHEMA_RECHECK_MS = 60_000;

/**
 * Cada cuánto se releen los archivados aunque no cambie su huella (ms). Son casi todos los
 * threads (316 de 336 el 2026-11-24) y casi nunca cambian: releerlos en cada recálculo costaba
 * la mayor parte del tiempo.
 */
export const ARCHIVED_REFRESH_MS = 60_000;

/** El esquema de T3 no permite leer threads. */
class SchemaError extends Error {}

export const DEFAULT_USERDATA = join(homedir(), ".t3", "userdata");
/** Carpeta de reglas y estado de los agentes. Configurable con PANEL_AGENTES_DIR. */
export const DEFAULT_AGENTES_DIR = join(homedir(), ".agentes");

/** SQL preparado según el esquema real (se reutiliza entre conexiones; se prepara en cada una). */
interface Queries {
  threads: string | null;
  archivedThreads: string | null;
  archivedRunMetrics: string | null;
  archivedTokens: string | null;
  timeline: string | null;
  runMetrics: string | null;
  tokens: string | null;
  loop: string | null;
  scheduled: string | null;
  environments: string | null;
  todayStarts: string;
  todayRuns: string | null;
  todayRequests: string | null;
  todayCards: string | null;
  todayTokens: string | null;
}

/** Archivados leídos (y convertidos) hace poco: se reutilizan mientras no cambie su huella. */
interface ArchivedCache {
  key: string;
  schemaKey: string;
  at: number;
  agents: Agent[];
  runs: Map<string, RunMetricsRow>;
  tokens: Map<string, TokenRow>;
}

/** Lo leído de la BD en un recálculo; con T3 cerrado y la BD sin cambios se reutiliza sin abrirla. */
interface RawData {
  /** Threads no archivados. */
  rows: ThreadRow[];
  archived: ArchivedCache;
  runs: Map<string, RunMetricsRow>;
  tokens: Map<string, TokenRow>;
  loops: Map<string, ToolCallRow[]>;
  scheduled: ScheduledTask[];
  environments: EnvironmentRow[];
}

/** Lo que se sabe de server-runtime.json (se relee solo si cambia el fichero). */
interface RuntimeInfo {
  key: string;
  pid: number | null;
  version: string | null;
}

const statKey = (st: Stats | null) => (st ? `${st.ino}:${st.size}:${st.mtimeMs}` : "-");

function statOrNull(path: string): Stats | null {
  try {
    return statSync(path);
  } catch {
    return null;
  }
}

/**
 * Lector de la base de datos de T3 Code en SOLO LECTURA y con la menor huella posible en ~/.t3.
 *
 * - Abre con SQLITE_OPEN_READONLY y `PRAGMA query_only`: no puede escribir ni migrar.
 * - La conexión solo está abierta mientras dura un recálculo o una petición (unos ms) y se cierra
 *   enseguida: no retiene lecturas ni impide el checkpoint final de T3 al cerrarse.
 * - Si no existe `statev2.sqlite-wal`, nadie tiene la BD abierta (en modo WAL ese fichero vive
 *   mientras haya una conexión): se abre con `immutable=1`, que no crea `-wal` ni `-shm`.
 * - Los cambios se detectan con `stat` de la BD y del WAL (tamaño, fecha e inodo), sin abrirla.
 * - Con T3 cerrado (pid de server-runtime.json muerto) y la BD sin cambios, no se abre: se
 *   reutiliza lo último leído.
 */
export class T3Source {
  readonly dbPath: string;
  readonly walPath: string;
  readonly runtimePath: string;
  readonly environmentPath: string;
  private queries: Queries | null = null;
  private lastError: string | null = null;
  private schemaReport: SchemaReport | null = null;
  private schemaKey = "";
  private schemaCheckedAt = 0;
  private raw: RawData | null = null;
  private archivedCache: ArchivedCache | null = null;
  /** Veces que se han leído los archivados (para los tests y las medidas). */
  archivedReads = 0;
  /** Huella de la BD y del WAL cuando se leyó `raw`. */
  private rawKey = "";
  private runtime: RuntimeInfo = { key: "", pid: null, version: null };
  /** Conexiones abiertas en total y si hay una abierta ahora (para los tests y la salud). */
  opens = 0;
  private openNow = false;
  readonly agentesDir: string;
  readonly mapPath: string;
  /** Minutos que una pregunta de un hijo puede esperar a su orquestador antes de pasar a Pablo. */
  readonly escalateMin = escalateMinFromEnv();
  private mapCache: { key: string; read: MapRead } | null = null;

  constructor(userdataDir = process.env.T3_USERDATA ?? DEFAULT_USERDATA, agentesDir = process.env.PANEL_AGENTES_DIR ?? DEFAULT_AGENTES_DIR) {
    this.dbPath = process.env.T3_DB ?? join(userdataDir, "statev2.sqlite");
    this.walPath = `${this.dbPath}-wal`;
    this.runtimePath = join(userdataDir, "server-runtime.json");
    this.environmentPath = join(userdataDir, "environment-id");
    this.agentesDir = agentesDir;
    this.mapPath = join(agentesDir, "orquestadores", "general.md");
  }

  get isOpen(): boolean {
    return this.openNow;
  }

  /** Mapa de orquestadores de general.md, en solo lectura y releído solo si cambia el fichero. */
  readMap(): MapRead {
    let key = "";
    try {
      const st = statSync(this.mapPath);
      key = `${st.size}:${st.mtimeMs}`;
      if (this.mapCache?.key === key) return this.mapCache.read;
      if (st.size > 2_000_000) throw new Error("fichero demasiado grande");
      const entries = parseMap(readFileSync(this.mapPath, "utf8"));
      const read: MapRead = entries.length
        ? { ok: true, path: this.mapPath, error: null, entries }
        : { ok: false, path: this.mapPath, error: "no se encontró ninguna fila ámbito → thread", entries: [] };
      this.mapCache = { key, read };
      return read;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      const message = code === "ENOENT" ? "no existe" : error instanceof Error ? error.message : String(error);
      const read: MapRead = { ok: false, path: this.mapPath, error: message, entries: [] };
      this.mapCache = { key, read };
      return read;
    }
  }

  /**
   * Fecha del fichero de estado de un orquestador (solo `stat`, no se lee el contenido).
   * Prueba `orquestadores/<ámbito con - en vez de />.md`, el último tramo del ámbito y el
   * ámbito del título; el Supervisor tiene el suyo en `supervisor/estado.md`.
   */
  stateDate(scope: string, role: OrgRole, fromTitle: string | null): string | null | undefined {
    try {
      statSync(join(this.agentesDir, "orquestadores"));
    } catch {
      return undefined;
    }
    const slug = (s: string) => s.trim().toLowerCase().replace(/\//g, "-").replace(/[^a-z0-9._-]+/g, "-");
    const candidates =
      role === "supervisor"
        ? [join(this.agentesDir, "supervisor", "estado.md")]
        : [scope, scope.split("/").pop() ?? scope, fromTitle ?? ""].filter(Boolean).map((s) => join(this.agentesDir, "orquestadores", `${slug(s)}.md`));
    for (const file of candidates) {
      try {
        return statSync(file).mtime.toISOString();
      } catch {
        // siguiente candidato
      }
    }
    return null;
  }

  // ---------- conexión ----------

  /**
   * Abre la BD en solo lectura, ejecuta `fn` y la cierra. Sin `-wal` (nadie la tiene abierta) usa
   * `immutable=1`: no crea `-wal` ni `-shm` ni toma bloqueos. Lanza ENOENT si no existe.
   */
  withDb<T>(fn: (db: DatabaseSync) => T): T {
    statSync(this.dbPath); // lanza ENOENT con un mensaje claro si no existe
    let db: DatabaseSync;
    if (existsSync(this.walPath)) {
      db = new DatabaseSync(this.dbPath, { readOnly: true, timeout: 1500 });
    } else {
      const url = pathToFileURL(this.dbPath);
      url.searchParams.set("mode", "ro");
      url.searchParams.set("immutable", "1");
      db = new DatabaseSync(url, { readOnly: true, timeout: 1500 });
    }
    this.opens += 1;
    this.openNow = true;
    try {
      db.exec("PRAGMA query_only = ON;");
      return fn(db);
    } finally {
      try {
        db.close();
      } catch {
        // ya cerrada
      }
      this.openNow = false;
    }
  }

  /** server-runtime.json, releído solo cuando cambia (tamaño, fecha o inodo). */
  private runtimeInfo(): RuntimeInfo {
    const st = statOrNull(this.runtimePath);
    const key = statKey(st);
    if (key === this.runtime.key) return this.runtime;
    let pid: number | null = null;
    let version: string | null = null;
    if (st) {
      try {
        const json = JSON.parse(readFileSync(this.runtimePath, "utf8")) as { pid?: unknown; serverVersion?: unknown };
        pid = typeof json.pid === "number" && Number.isInteger(json.pid) && json.pid > 0 ? json.pid : null;
        version = cleanVersion(json.serverVersion);
      } catch {
        // fichero a medio escribir o no JSON: sin pid ni versión
      }
    }
    if (!version) {
      try {
        version = cleanVersion(readFileSync(join(this.runtimePath, "..", "desktop-last-started-version"), "utf8"));
      } catch {
        version = null;
      }
    }
    this.runtime = { key, pid, version };
    return this.runtime;
  }

  /** Versión del servidor de T3: `serverVersion` de server-runtime.json o la última que arrancó. */
  t3Version(): string | null {
    return this.runtimeInfo().version;
  }

  /** ¿Está vivo el proceso del servidor de T3? Solo mira el pid. null = no se sabe. */
  t3Running(): boolean | null {
    const pid = this.runtimeInfo().pid;
    if (pid === null) return null;
    try {
      process.kill(pid, 0);
      return true;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "ESRCH") return false;
      if (code === "EPERM") return true;
      return null;
    }
  }

  /** Huella de la BD y del WAL: inodo (por si se sustituye el fichero), tamaño y fecha. */
  private filesKey(): string {
    return `${statKey(statSync(this.dbPath))}|${statKey(statOrNull(this.walPath))}`;
  }

  /**
   * Comprueba el esquema al abrir si cambió (`PRAGMA schema_version` o la versión de T3) y, en
   * cualquier caso, cada minuto. Si el resultado cambia, rehace el SQL.
   */
  private ensureSchema(db: DatabaseSync): Queries | null {
    const sv = (db.prepare("PRAGMA schema_version").get() as { schema_version: number } | undefined)?.schema_version ?? 0;
    const t3 = this.t3Version();
    const key = `${sv}|${t3}`;
    if (key === this.schemaKey && this.queries && Date.now() - this.schemaCheckedAt < SCHEMA_RECHECK_MS) return this.queries;
    this.schemaCheckedAt = Date.now();
    const info = readSchemaInfo(db);
    const report = checkSchema(info, readMigration(db), t3);
    const changed = key !== this.schemaKey || JSON.stringify(report.missing) !== JSON.stringify(this.schemaReport?.missing) || report.summary !== this.schemaReport?.summary;
    this.schemaKey = key;
    this.schemaReport = report;
    if (!changed && this.queries) return this.queries;
    const view = viewOf(info);
    const ok = report.compatible;
    this.archivedCache = null;
    this.queries = {
      threads: ok ? threadsSql(view, "live") : null,
      archivedThreads: ok ? threadsSql(view, "archived") : null,
      archivedRunMetrics: ok && view.has("estado") ? runMetricsSql("archived") : null,
      archivedTokens: ok && view.has("tokens") ? tokensSql("archived") : null,
      timeline: view.has("actividad") ? TIMELINE_SQL : null,
      runMetrics: ok && view.has("estado") ? runMetricsSql("live") : null,
      tokens: ok && view.has("tokens") ? tokensSql("live") : null,
      loop: ok && view.has("actividad") ? loopSql(view.has("estado")) : null,
      scheduled: ok && view.has("tareas") ? SCHEDULED_SQL : null,
      environments: ok && view.has("entornos") ? ENVIRONMENTS_SQL : null,
      todayStarts: TODAY_STARTS_SQL,
      todayRuns: ok && view.has("estado") ? todayRunsSql(view) : null,
      todayRequests: ok && view.has("esperas") ? todayRequestsSql(view) : null,
      todayCards: ok && view.has("actividad") ? todayCardsSql(view) : null,
      todayTokens: ok && view.has("tokens") ? TODAY_TOKENS_SQL : null,
    };
    return this.queries;
  }

  /** Último informe del esquema (null si la BD no se ha podido abrir). */
  schema(): SchemaReport | null {
    return this.schemaReport;
  }

  /** Olvida lo leído (la conexión ya se cierra tras cada uso). */
  close(): void {
    this.raw = null;
    this.rawKey = "";
    this.archivedCache = null;
  }

  /**
   * Huella barata para saber si algo cambió, sin abrir la BD: `stat` de la BD y del WAL, del mapa
   * de orquestadores y de server-runtime.json, y si el proceso de T3 sigue vivo.
   */
  fingerprint(): string {
    const map = statKey(statOrNull(this.mapPath));
    return `${this.filesKey()}|${map}|${this.runtimeInfo().key}|${this.t3Running()}`;
  }

  environmentId(): string | null {
    try {
      const id = readFileSync(this.environmentPath, "utf8").trim();
      return /^[A-Za-z0-9-]{1,80}$/.test(id) ? id : null;
    } catch {
      return null;
    }
  }

  state(ok: boolean): SourceState {
    return {
      ok,
      error: ok ? null : this.lastError,
      schema: this.schemaReport,
      dbPath: this.dbPath,
      t3Running: this.t3Running(),
      environmentId: this.environmentId(),
      checkedAt: new Date().toISOString(),
    };
  }

  // ---------- lectura ----------

  /**
   * Lee de la BD todo lo que necesita un recálculo (una conexión corta, en una sola transacción de
   * lectura para que no se vea un thread a medio archivar). Los archivados se releen solo si cambia
   * su huella (número, última actualización y último archivado) o cada minuto.
   */
  private readRaw(nowMs: number): RawData {
    return this.withDb((db) => {
      const q = this.ensureSchema(db);
      if (!q?.threads) throw new SchemaError(this.schemaReport?.summary ?? "Esquema de T3 no disponible");
      db.exec("BEGIN");
      try {
        return this.readRawIn(db, q, nowMs);
      } finally {
        db.exec("COMMIT");
      }
    });
  }

  private readRawIn(db: DatabaseSync, q: Queries, nowMs: number): RawData {
    const rows = db.prepare(q.threads as string).all() as unknown as ThreadRow[];
    const all = <T>(sql: string | null): T[] => (sql ? (db.prepare(sql).all() as unknown as T[]) : []);
    const k = db.prepare(ARCHIVED_KEY_SQL).get() as { n: number; updated: string | null; archived: string | null };
    const key = `${k.n}|${k.updated}|${k.archived}`;
    let archived = this.archivedCache;
    if (!archived || archived.key !== key || archived.schemaKey !== this.schemaKey || nowMs - archived.at >= ARCHIVED_REFRESH_MS) {
      const live = new Set(rows.map((r) => r.thread_id));
      archived = {
        key,
        schemaKey: this.schemaKey,
        at: nowMs,
        agents: all<ThreadRow>(q.archivedThreads)
          .filter((r) => !live.has(r.thread_id))
          .map((r) => rowToAgent(r, nowMs)),
        runs: new Map(all<RunMetricsRow>(q.archivedRunMetrics).map((r) => [r.thread_id, r])),
        tokens: new Map(all<TokenRow>(q.archivedTokens).map((r) => [r.thread_id, r])),
      };
      this.archivedCache = archived;
      this.archivedReads += 1;
    }
    const loops = new Map<string, ToolCallRow[]>();
    if (q.loop) {
      const loopStmt: StatementSync = db.prepare(q.loop);
      for (const row of rows) if (LOOP_STATUSES.has(deriveStatus(row))) loops.set(row.thread_id, loopStmt.all(row.thread_id) as unknown as ToolCallRow[]);
    }
    let scheduled: ScheduledTask[] = [];
    try {
      scheduled = all<ScheduledRow>(q.scheduled).map(scheduledTask);
    } catch {
      scheduled = [];
    }
    return {
      rows,
      archived,
      runs: new Map(all<RunMetricsRow>(q.runMetrics).map((r) => [r.thread_id, r])),
      tokens: new Map(all<TokenRow>(q.tokens).map((r) => [r.thread_id, r])),
      loops,
      scheduled,
      environments: all<EnvironmentRow>(q.environments),
    };
  }

  /**
   * Estado actual. Con T3 cerrado y la BD igual que en la última lectura no abre la BD: recalcula
   * con lo ya leído (el mapa, la hora y el estado de T3 sí se actualizan).
   */
  snapshot(nowMs = Date.now()): Snapshot {
    try {
      const files = this.filesKey();
      if (!(this.raw && files === this.rawKey && this.t3Running() === false)) {
        this.raw = this.readRaw(nowMs);
        this.rawKey = files;
      }
      const snap = this.build(this.raw, nowMs);
      this.lastError = null;
      return snap;
    } catch (error) {
      this.lastError = error instanceof Error ? error.message : String(error);
      this.raw = null;
      return {
        generatedAt: new Date().toISOString(),
        source: this.state(false),
        agents: [],
        org: { map: { ok: false, error: null, entries: 0 }, nodes: [], warnings: [], scheduled: [], environments: [] },
      };
    }
  }

  /** Agentes, organización y métricas a partir de lo leído (sin E/S salvo el mapa y los stat). */
  private build(raw: RawData, nowMs: number): Snapshot {
    const live = raw.rows.map((row) => rowToAgent(row, nowMs));
    const liveIds = new Set(live.map((a) => a.id));
    const agents = buildTree([...live, ...raw.archived.agents.filter((a) => !liveIds.has(a.id)).map(cloneAgent)]);
    const org = analyzeOrg(agents, this.readMap(), raw.scheduled, (scope, role, fromTitle) => this.stateDate(scope, role, fromTitle));
    org.environments = raw.environments.map((row) => linkedEnvironment(row, nowMs));
    const orchestratorIds = new Set(org.nodes.map((n) => n.threadId));
    classifyWaits(agents, orchestratorIds, { nowMs, escalateMin: this.escalateMin });
    for (const a of agents) {
      const r = raw.runs.get(a.id) ?? raw.archived.runs.get(a.id);
      if (r) {
        a.metrics.runs = r.runs;
        a.metrics.firstStartedAt = r.first_started_at;
        a.metrics.lastCompletedAt = r.last_completed_at;
        a.metrics.busyDoneMs = Math.round(r.busy_done_ms ?? 0);
      }
      const t = raw.tokens.get(a.id) ?? raw.archived.tokens.get(a.id);
      if (t) a.metrics.tokens = tokensFromRow(t);
      const calls = raw.loops.get(a.id);
      if (calls && LOOP_STATUSES.has(a.status)) a.metrics.loop = detectLoop(calls);
    }
    applyFamilyTokens(agents, orchestratorIds);
    countArchived(agents, orchestratorIds);
    return { generatedAt: new Date(nowMs).toISOString(), source: this.state(true), agents, org, archivedTotal: agents.filter((a) => a.archived).length };
  }

  /**
   * Cronología de hoy. `agents` y `orchestratorIds` son los del último snapshot (para clasificar
   * esperas). Un error aquí es de la petición: lo recibe quien llama y no toca el estado de la fuente.
   */
  today(agents: Map<string, Agent>, orchestratorIds: Set<string>, now = new Date()): Today {
    const since = startOfToday(now);
    return this.withDb((db) => {
      const q = this.ensureSchema(db);
      const missing: string[] = [];
      if (!q?.todayRuns) missing.push("qué terminó y qué falló");
      if (!q?.todayRequests && !q?.todayCards) missing.push("qué esperó");
      if (!q?.todayTokens) missing.push("tokens");
      const all = <T>(sql: string | null | undefined): T[] => (sql ? (db.prepare(sql).all(since) as unknown as T[]) : []);
      const tokenRow = q?.todayTokens ? (db.prepare(q.todayTokens).get(since) as unknown as Omit<TokenRow, "thread_id"> | undefined) : undefined;
      return buildToday(
        {
          since,
          starts: all<{ thread_id: string; created_at: string }>(q?.todayStarts),
          runs: all<TodayRunRow>(q?.todayRuns),
          waits: [...all<TodayWaitRow>(q?.todayRequests), ...all<TodayWaitRow>(q?.todayCards)],
          tokens: tokenRow?.turns ? tokensFromRow(tokenRow) : null,
          missing,
        },
        agents,
        orchestratorIds,
        now,
        this.escalateMin,
      );
    });
  }

  /** Ítems de un thread por páginas. Un error aquí es de la petición: no toca el estado de la fuente. */
  timeline(threadId: string, beforeOrdinal: number, limit: number): TimelineItem[] {
    const rows = this.withDb((db) => {
      const q = this.ensureSchema(db);
      if (!q?.timeline) {
        const missing = this.schemaReport?.missing.filter((m) => m.features.includes("Actividad y cronología")) ?? [];
        const what = missing.map((m) => (m.column ? `${m.table}.${m.column}` : `la tabla ${m.table}`)).join(", ");
        throw new Error(`Cronología no disponible: el esquema de T3 cambió${what ? ` (falta ${what})` : ""}`);
      }
      return db.prepare(q.timeline).all(threadId, beforeOrdinal, limit) as unknown as RawTimelineRow[];
    });
    return rows.map(timelineItem);
  }
}

function cleanVersion(v: unknown): string | null {
  return typeof v === "string" && /^[0-9A-Za-z.+-]{1,40}$/.test(v.trim()) ? v.trim() : null;
}
