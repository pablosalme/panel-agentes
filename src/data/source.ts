import { readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { DatabaseSync, type StatementSync } from "node:sqlite";
import { buildTree, type RawTimelineRow, rowToAgent, timelineItem } from "./model.ts";
import { THREADS_SQL, TIMELINE_SQL } from "./queries.ts";
import type { Snapshot, SourceState, ThreadRow, TimelineItem } from "./types.ts";

export const DEFAULT_USERDATA = join(homedir(), ".t3", "userdata");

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
  private lastError: string | null = null;

  constructor(userdataDir = process.env.T3_USERDATA ?? DEFAULT_USERDATA) {
    this.dbPath = process.env.T3_DB ?? join(userdataDir, "statev2.sqlite");
    this.runtimePath = join(userdataDir, "server-runtime.json");
    this.environmentPath = join(userdataDir, "environment-id");
  }

  private open(): DatabaseSync {
    if (this.db) return this.db;
    statSync(this.dbPath); // lanza ENOENT con un mensaje claro si no existe
    const db = new DatabaseSync(this.dbPath, { readOnly: true, timeout: 1500 });
    db.exec("PRAGMA query_only = ON;");
    this.db = db;
    this.threadsStmt = db.prepare(THREADS_SQL);
    this.timelineStmt = db.prepare(TIMELINE_SQL);
    this.versionStmt = db.prepare("PRAGMA data_version");
    return db;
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
      return `${version}|${wal}`;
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
      dbPath: this.dbPath,
      t3Running: this.t3Running(),
      environmentId: this.environmentId(),
      checkedAt: new Date().toISOString(),
    };
  }

  snapshot(): Snapshot {
    try {
      this.open();
      const rows = this.threadsStmt?.all() as unknown as ThreadRow[];
      const nowMs = Date.now();
      const agents = buildTree(rows.map((row) => rowToAgent(row, nowMs)));
      this.lastError = null;
      return { generatedAt: new Date().toISOString(), source: this.state(true), agents };
    } catch (error) {
      this.lastError = error instanceof Error ? error.message : String(error);
      this.close();
      return { generatedAt: new Date().toISOString(), source: this.state(false), agents: [] };
    }
  }

  timeline(threadId: string, beforeOrdinal: number, limit: number): TimelineItem[] {
    try {
      this.open();
      const rows = this.timelineStmt?.all(threadId, beforeOrdinal, limit) as unknown as RawTimelineRow[];
      return rows.map(timelineItem);
    } catch (error) {
      return this.fail(error);
    }
  }
}
