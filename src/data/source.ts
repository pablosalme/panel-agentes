import { readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { DatabaseSync, type StatementSync } from "node:sqlite";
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
import { buildTree, classifyWaits, escalateMinFromEnv, type RawTimelineRow, rowToAgent, timelineItem } from "./model.ts";
import { analyzeOrg, parseMap, type ScheduledRow, scheduledTask } from "./org.ts";
import { type EnvironmentRow, linkedEnvironment } from "./environments.ts";
import {
  ENVIRONMENTS_SQL,
  LOOP_SQL,
  RUN_METRICS_SQL,
  SCHEDULED_SQL,
  TIMELINE_SQL,
  TODAY_STARTS_SQL,
  TODAY_TOKENS_SQL,
  TOKENS_SQL,
  threadsSql,
  todayCardsSql,
  todayRequestsSql,
  todayRunsSql,
} from "./queries.ts";
import { checkSchema, readMigration, readSchemaInfo, type SchemaView, viewOf } from "./schema.ts";
import type { Agent, MapRead, OrgRole, ScheduledTask, SchemaReport, Snapshot, SourceState, ThreadRow, TimelineItem, Today } from "./types.ts";

/** Estados en los que se buscan bucles (el agente trabaja él mismo). */
const LOOP_STATUSES = new Set(["preparing", "starting", "running"]);

/** Cada cuánto se vuelve a comprobar el esquema aunque no haya cambiado nada (ms). */
const SCHEMA_RECHECK_MS = 60_000;

/** El esquema de T3 no permite leer threads; no hace falta cerrar la conexión. */
class SchemaError extends Error {}

export const DEFAULT_USERDATA = join(homedir(), ".t3", "userdata");
/** Carpeta de reglas y estado de los agentes. Configurable con PANEL_AGENTES_DIR. */
export const DEFAULT_AGENTES_DIR = join(homedir(), ".agentes");

/**
 * Lector de la base de datos de T3 Code en SOLO LECTURA.
 *
 * - Abre con SQLITE_OPEN_READONLY y `PRAGMA query_only`: no puede escribir ni migrar.
 * - No usa `immutable` (la BD está en modo WAL y cambia).
 * - Cada consulta es una transacción corta en autocommit: no retiene lecturas que bloqueen
 *   los checkpoints del WAL de T3.
 */
export class T3Source {
  readonly dbPath: string;
  readonly runtimePath: string;
  readonly environmentPath: string;
  private db: DatabaseSync | null = null;
  private threadsStmt: StatementSync | null = null;
  private timelineStmt: StatementSync | null = null;
  private versionStmt: StatementSync | null = null;
  private schemaVersionStmt: StatementSync | null = null;
  private stmts: Partial<Record<"environments" | "runMetrics" | "tokens" | "loop" | "todayStarts" | "todayRuns" | "todayRequests" | "todayCards" | "todayTokens", StatementSync>> = {};
  private lastError: string | null = null;
  private schemaReport: SchemaReport | null = null;
  private schemaView: SchemaView | null = null;
  private schemaKey = "";
  private schemaCheckedAt = 0;
  readonly agentesDir: string;
  readonly mapPath: string;
  /** Minutos que una pregunta de un hijo puede esperar a su orquestador antes de pasar a Pablo. */
  readonly escalateMin = escalateMinFromEnv();
  private mapCache: { key: string; read: MapRead } | null = null;

  constructor(userdataDir = process.env.T3_USERDATA ?? DEFAULT_USERDATA, agentesDir = process.env.PANEL_AGENTES_DIR ?? DEFAULT_AGENTES_DIR) {
    this.dbPath = process.env.T3_DB ?? join(userdataDir, "statev2.sqlite");
    this.runtimePath = join(userdataDir, "server-runtime.json");
    this.environmentPath = join(userdataDir, "environment-id");
    this.agentesDir = agentesDir;
    this.mapPath = join(agentesDir, "orquestadores", "general.md");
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

  /** Tareas programadas; si la tabla no existe (otra versión de T3), lista vacía. */
  private scheduled(db: DatabaseSync): ScheduledTask[] {
    if (!this.schemaView?.has("tareas")) return [];
    try {
      return (db.prepare(SCHEDULED_SQL).all() as unknown as ScheduledRow[]).map(scheduledTask);
    } catch {
      return [];
    }
  }

  private open(): DatabaseSync {
    if (this.db) return this.db;
    statSync(this.dbPath); // lanza ENOENT con un mensaje claro si no existe
    const db = new DatabaseSync(this.dbPath, { readOnly: true, timeout: 1500 });
    db.exec("PRAGMA query_only = ON;");
    this.db = db;
    this.versionStmt = db.prepare("PRAGMA data_version");
    this.schemaVersionStmt = db.prepare("PRAGMA schema_version");
    this.schemaKey = "";
    this.ensureSchema();
    return db;
  }

  /** Versión del servidor de T3: `serverVersion` de server-runtime.json o la última que arrancó. */
  t3Version(): string | null {
    const clean = (v: unknown) => (typeof v === "string" && /^[0-9A-Za-z.+-]{1,40}$/.test(v.trim()) ? v.trim() : null);
    try {
      const v = clean((JSON.parse(readFileSync(this.runtimePath, "utf8")) as { serverVersion?: unknown }).serverVersion);
      if (v) return v;
    } catch {
      // sin runtime: se prueba el otro fichero
    }
    try {
      return clean(readFileSync(join(this.runtimePath, "..", "desktop-last-started-version"), "utf8"));
    } catch {
      return null;
    }
  }

  /**
   * Comprueba el esquema al abrir, cuando cambia (`PRAGMA schema_version` o la versión de T3) y,
   * en cualquier caso, cada minuto. Si el resultado cambia, rehace las consultas preparadas.
   */
  private ensureSchema(): void {
    const db = this.db;
    if (!db) return;
    const sv = (this.schemaVersionStmt?.get() as { schema_version: number } | undefined)?.schema_version ?? 0;
    const t3 = this.t3Version();
    const key = `${sv}|${t3}`;
    if (key === this.schemaKey && Date.now() - this.schemaCheckedAt < SCHEMA_RECHECK_MS) return;
    this.schemaCheckedAt = Date.now();
    const info = readSchemaInfo(db);
    const report = checkSchema(info, readMigration(db), t3);
    const changed = key !== this.schemaKey || JSON.stringify(report.missing) !== JSON.stringify(this.schemaReport?.missing) || report.summary !== this.schemaReport?.summary;
    this.schemaKey = key;
    this.schemaReport = report;
    if (!changed && (this.threadsStmt || !report.compatible)) return;
    this.schemaView = viewOf(info);
    const view = this.schemaView;
    this.threadsStmt = report.compatible ? db.prepare(threadsSql(view)) : null;
    this.timelineStmt = view.has("actividad") ? db.prepare(TIMELINE_SQL) : null;
    this.stmts = {};
    if (!report.compatible) return;
    if (view.has("estado")) {
      this.stmts.runMetrics = db.prepare(RUN_METRICS_SQL);
      this.stmts.todayRuns = db.prepare(todayRunsSql(view));
    }
    if (view.has("tokens")) {
      this.stmts.tokens = db.prepare(TOKENS_SQL);
      this.stmts.todayTokens = db.prepare(TODAY_TOKENS_SQL);
    }
    if (view.has("actividad")) {
      this.stmts.loop = db.prepare(LOOP_SQL);
      this.stmts.todayCards = db.prepare(todayCardsSql(view));
    }
    if (view.has("esperas")) this.stmts.todayRequests = db.prepare(todayRequestsSql(view));
    if (view.has("entornos")) this.stmts.environments = db.prepare(ENVIRONMENTS_SQL);
    this.stmts.todayStarts = db.prepare(TODAY_STARTS_SQL);
  }

  /** Último informe del esquema (null si la BD no se ha podido abrir). */
  schema(): SchemaReport | null {
    return this.schemaReport;
  }

  close(): void {
    try {
      this.db?.close();
    } catch {
      // ya cerrada
    }
    this.db = null;
    this.threadsStmt = null;
    this.timelineStmt = null;
    this.versionStmt = null;
    this.schemaVersionStmt = null;
    this.stmts = {};
  }

  private fail(error: unknown): never {
    this.lastError = error instanceof Error ? error.message : String(error);
    this.close();
    throw error;
  }

  /** Huella barata para saber si algo cambió: data_version + tamaño/fecha del WAL. */
  fingerprint(): string {
    try {
      this.open();
      const version = (this.versionStmt?.get() as { data_version: number } | undefined)?.data_version ?? 0;
      let wal = "";
      try {
        const st = statSync(`${this.dbPath}-wal`);
        wal = `${st.size}:${st.mtimeMs}`;
      } catch {
        wal = "-";
      }
      let map = "-";
      try {
        const st = statSync(this.mapPath);
        map = `${st.size}:${st.mtimeMs}`;
      } catch {
        // sin mapa: se detecta por título
      }
      return `${version}|${wal}|${map}`;
    } catch (error) {
      return this.fail(error);
    }
  }

  /** ¿Está vivo el proceso del servidor de T3? Solo lee el pid. */
  t3Running(): boolean | null {
    try {
      const pid = (JSON.parse(readFileSync(this.runtimePath, "utf8")) as { pid?: unknown }).pid;
      if (typeof pid !== "number") return null;
      process.kill(pid, 0);
      return true;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "ESRCH") return false;
      if (code === "EPERM") return true;
      return null;
    }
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

  snapshot(): Snapshot {
    try {
      this.open();
      this.ensureSchema();
      if (!this.threadsStmt) throw new SchemaError(this.schemaReport?.summary ?? "Esquema de T3 no disponible");
      const rows = this.threadsStmt.all() as unknown as ThreadRow[];
      const nowMs = Date.now();
      const agents = buildTree(rows.map((row) => rowToAgent(row, nowMs)));
      const org = analyzeOrg(agents, this.readMap(), this.scheduled(this.open()), (scope, role, fromTitle) => this.stateDate(scope, role, fromTitle));
      org.environments = ((this.stmts.environments?.all() ?? []) as unknown as EnvironmentRow[]).map((row) => linkedEnvironment(row, nowMs));
      const orchestratorIds = new Set(org.nodes.map((n) => n.threadId));
      classifyWaits(agents, orchestratorIds, { nowMs, escalateMin: this.escalateMin });
      this.addMetrics(agents);
      applyFamilyTokens(agents, orchestratorIds);
      this.lastError = null;
      return { generatedAt: new Date().toISOString(), source: this.state(true), agents, org };
    } catch (error) {
      this.lastError = error instanceof Error ? error.message : String(error);
      if (!(error instanceof SchemaError)) this.close();
      return {
        generatedAt: new Date().toISOString(),
        source: this.state(false),
        agents: [],
        org: { map: { ok: false, error: null, entries: 0 }, nodes: [], warnings: [], scheduled: [], environments: [] },
      };
    }
  }

  /** Duración, tokens y posibles bucles de cada agente (lo que el esquema permita). */
  private addMetrics(agents: Agent[]): void {
    const runs = new Map(((this.stmts.runMetrics?.all() ?? []) as unknown as RunMetricsRow[]).map((r) => [r.thread_id, r]));
    const tokens = new Map(((this.stmts.tokens?.all() ?? []) as unknown as TokenRow[]).map((r) => [r.thread_id, r]));
    for (const a of agents) {
      const r = runs.get(a.id);
      if (r) {
        a.metrics.runs = r.runs;
        a.metrics.firstStartedAt = r.first_started_at;
        a.metrics.lastCompletedAt = r.last_completed_at;
        a.metrics.busyDoneMs = Math.round(r.busy_done_ms ?? 0);
      }
      const t = tokens.get(a.id);
      if (t) a.metrics.tokens = tokensFromRow(t);
      if (this.stmts.loop && LOOP_STATUSES.has(a.status)) {
        a.metrics.loop = detectLoop(this.stmts.loop.all(a.id) as unknown as ToolCallRow[]);
      }
    }
  }

  /** Cronología de hoy. `agents` y `orchestratorIds` son los del último snapshot (para clasificar esperas). */
  today(agents: Map<string, Agent>, orchestratorIds: Set<string>, now = new Date()): Today {
    try {
      this.open();
      this.ensureSchema();
    } catch (error) {
      return this.fail(error);
    }
    const since = startOfToday(now);
    const s = this.stmts;
    const missing: string[] = [];
    if (!s.todayRuns) missing.push("qué terminó y qué falló");
    if (!s.todayRequests && !s.todayCards) missing.push("qué esperó");
    if (!s.todayTokens) missing.push("tokens");
    try {
      const waits = [
        ...((s.todayRequests?.all(since) ?? []) as unknown as TodayWaitRow[]),
        ...((s.todayCards?.all(since) ?? []) as unknown as TodayWaitRow[]),
      ];
      const tokenRow = s.todayTokens?.get(since) as unknown as Omit<TokenRow, "thread_id"> | undefined;
      return buildToday(
        {
          since,
          starts: (s.todayStarts?.all(since) ?? []) as unknown as { thread_id: string; created_at: string }[],
          runs: (s.todayRuns?.all(since) ?? []) as unknown as TodayRunRow[],
          waits,
          tokens: tokenRow?.turns ? tokensFromRow(tokenRow) : null,
          missing,
        },
        agents,
        orchestratorIds,
        now,
        this.escalateMin,
      );
    } catch (error) {
      return this.fail(error);
    }
  }

  timeline(threadId: string, beforeOrdinal: number, limit: number): TimelineItem[] {
    try {
      this.open();
    } catch (error) {
      return this.fail(error);
    }
    if (!this.timelineStmt) {
      const missing = this.schemaReport?.missing.filter((m) => m.features.includes("Actividad y cronología")) ?? [];
      const what = missing.map((m) => (m.column ? `${m.table}.${m.column}` : `la tabla ${m.table}`)).join(", ");
      throw new Error(`Cronología no disponible: el esquema de T3 cambió${what ? ` (falta ${what})` : ""}`);
    }
    try {
      const rows = this.timelineStmt.all(threadId, beforeOrdinal, limit) as unknown as RawTimelineRow[];
      return rows.map(timelineItem);
    } catch (error) {
      return this.fail(error);
    }
  }
}
