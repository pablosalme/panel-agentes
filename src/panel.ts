/**
 * Lógica del servidor del panel: estado en vivo, SSE y rutas HTTP. No arranca nada al importarlo
 * (lo hace src/server.ts), así que los tests pueden levantarlo con una BD inventada.
 */
import { readFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { extname, join, normalize, sep } from "node:path";
import { visibleIds } from "./data/model.ts";
import type { T3Source } from "./data/source.ts";
import type { Agent, PanelInfo, Snapshot, Today } from "./data/types.ts";
import type { Notifier } from "./notify.ts";

export const HOST = "127.0.0.1"; // nunca 0.0.0.0
export const POLL_MS = 500;
export const FORCE_REFRESH_MS = 5000;
export const RETRY_MS = 2000;
/** La cronología de hoy se calcula a demanda y se guarda unos segundos (varias pestañas). */
const TODAY_TTL_MS = 3000;
/** Máximo de ids por petición a /api/agents. */
const MAX_IDS = 200;

/** Lo mínimo de un ServerResponse que usa el SSE (para poder probarlo con uno falso). */
export type SseResponse = Pick<ServerResponse, "write" | "once" | "on" | "end" | "destroy">;

/** Un navegador conectado por SSE. `archived`: pidió los archivados («Ver archivados»). */
interface Client {
  res: SseResponse;
  archived: boolean;
  /** write() devolvió false: no se le manda nada más hasta que drene (entonces, un snapshot). */
  stalledAt: number | null;
}


/** Un cliente que no drena en este tiempo se cierra (EventSource se reconecta solo). */
export const SLOW_CLIENT_MS = 30_000;

/** Lo que identifica el informe del esquema, sin su fecha de comprobación (cambia cada minuto). */
const schemaKey = (s: Snapshot["source"]["schema"]) => (s ? JSON.stringify([s.ok, s.compatible, s.summary, s.missing, s.degraded, s.found]) : "");

/** Parámetro entero opcional entre `min` y `max`; null si viene y no lo es. */
function intParam(url: URL, name: string, fallback: number, min: number, max: number): number | null {
  const raw = url.searchParams.get(name);
  if (raw === null || raw === "") return fallback;
  if (!/^\d{1,16}$/.test(raw)) return null;
  const n = Number(raw);
  return Number.isSafeInteger(n) && n >= min && n <= max ? n : null;
}

/** ¿Pide los archivados? `?archived=1` */
const wantsArchived = (url: URL) => url.searchParams.get("archived") === "1";

const MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".json": "application/json; charset=utf-8",
};

export const SECURITY_HEADERS: Record<string, string> = {
  // Sin 'unsafe-inline' ni data:: los estilos dinámicos van por CSSOM (el.style.setProperty), que
  // la CSP permite, y no hay imágenes en data:.
  "Content-Security-Policy":
    "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
  "Cross-Origin-Resource-Policy": "same-origin",
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "no-referrer",
  "Cache-Control": "no-store",
};

export type LogFn = (level: "info" | "warn" | "error", message: string) => void;

export interface PanelOptions {
  source: T3Source;
  /** Carpeta de index.html, app.js y styles.css (con barra final o sin ella). */
  publicDir: string;
  notifier: Notifier;
  notifyConfig: PanelInfo["notify"];
  log: LogFn;
  /** Tras cuánto se cierra un cliente SSE que no drena (ms). */
  slowClientMs?: number;
}

const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error));

export class Panel {
  readonly server: Server;
  readonly source: T3Source;
  /** Puerto en el que escucha (se fija al arrancar; 0 = aún no). */
  port = 0;
  current: Snapshot;
  private serialized: Map<string, string>;
  /** Agentes que recibe quien no pide los archivados (los vivos y sus antepasados). */
  private visible: Set<string>;
  private orgJson: string;
  private lastFingerprint = "";
  private lastBuild = Date.now();
  private readonly clients = new Map<SseResponse, Client>();
  private readonly slowClientMs: number;
  private readonly publicDir: string;
  private readonly notifier: Notifier;
  private readonly panelInfo: PanelInfo;
  private readonly log: LogFn;
  private loggedSchema = "";
  private todayCache: { at: number; data: Today } | null = null;
  private timers: NodeJS.Timeout[] = [];

  constructor(opts: PanelOptions) {
    this.source = opts.source;
    this.publicDir = opts.publicDir.endsWith(sep) ? opts.publicDir : opts.publicDir + sep;
    this.notifier = opts.notifier;
    this.panelInfo = { notify: opts.notifyConfig, escalateMin: opts.source.escalateMin };
    this.log = opts.log;
    this.slowClientMs = opts.slowClientMs ?? SLOW_CLIENT_MS;
    this.current = this.source.snapshot();
    this.serialized = new Map(this.current.agents.map((a) => [a.id, JSON.stringify(a)]));
    this.visible = visibleIds(this.current.agents);
    this.orgJson = JSON.stringify(this.current.org);
    this.server = createServer((req, res) => this.handle(req, res));
  }

  get clientCount(): number {
    return this.clients.size;
  }

  /** Escucha en 127.0.0.1 y arranca el sondeo de la BD y el latido de SSE. */
  listen(port: number): Promise<void> {
    return new Promise((resolve, reject) => {
      const onError = (error: Error) => reject(error);
      this.server.once("error", onError);
      this.server.listen(port, HOST, () => {
        this.server.off("error", onError);
        this.port = (this.server.address() as AddressInfo).port;
        this.timers.push(setInterval(() => this.poll(), POLL_MS));
        this.timers.push(setInterval(() => this.heartbeat(), 15000));
        this.logSchema();
        this.notifyWaits();
        resolve();
      });
    });
  }

  /** Cierra clientes, servidor y la conexión con la BD. */
  close(): Promise<void> {
    for (const t of this.timers) clearInterval(t);
    this.timers = [];
    for (const res of this.clients.keys()) res.end();
    this.clients.clear();
    return new Promise((resolve) => {
      this.server.close(() => {
        this.source.close();
        resolve();
      });
      this.server.closeAllConnections?.();
    });
  }

  // ---------- estado en vivo ----------

  /** Notifica lo nuevo que espera a Pablo (solo con datos buenos de la fuente). */
  private notifyWaits(): void {
    if (!this.current.source.ok) return;
    for (const n of this.notifier.update(this.current.agents)) {
      this.log("info", `${this.notifier.enabled ? "Notificación" : "Notificación (desactivada)"}: ${n.subtitle} · ${n.message}`);
    }
  }

  /** Avisa en el log cuando cambia el resultado de la comprobación del esquema. */
  private logSchema(): void {
    const report = this.current.source.schema;
    const key = report ? `${report.compatible}|${report.summary}` : `sin-bd|${this.current.source.error}`;
    if (key === this.loggedSchema) return;
    this.loggedSchema = key;
    if (!report) return;
    this.log(!report.compatible ? "error" : report.missing.length ? "warn" : "info", report.summary);
  }

  /**
   * Da de alta un cliente SSE y le manda el estado inicial. Contrapresión: si un write() devuelve
   * false, no se le acumula nada (se descartan los cambios intermedios) y al drenar se le manda
   * un snapshot completo; si no drena en `slowClientMs`, se cierra.
   */
  addClient(res: SseResponse, archived: boolean): void {
    const client: Client = { res, archived, stalledAt: null };
    this.clients.set(res, client);
    res.on("error", () => this.clients.delete(res));
    res.on("close", () => this.clients.delete(res));
    this.write(client, "retry: 2000\n\n");
    this.write(client, `event: snapshot\ndata: ${JSON.stringify(this.snapshotFor(archived))}\n\n`);
  }

  private write(client: Client, text: string): void {
    if (client.stalledAt !== null) {
      if (Date.now() - client.stalledAt >= this.slowClientMs) {
        this.clients.delete(client.res);
        client.res.destroy();
      }
      return;
    }
    if (client.res.write(text)) return;
    client.stalledAt = Date.now();
    client.res.once("drain", () => {
      if (!this.clients.has(client.res)) return;
      client.stalledAt = null;
      this.write(client, `event: snapshot\ndata: ${JSON.stringify(this.snapshotFor(client.archived))}\n\n`);
    });
  }

  private heartbeat(): void {
    for (const client of this.clients.values()) this.write(client, ": latido\n\n");
  }

  /** El estado tal y como lo recibe un navegador: sin archivados salvo que los pida. */
  snapshotFor(archived: boolean): Snapshot {
    const current = this.current;
    const agents = archived ? current.agents : current.agents.filter((a) => this.visible.has(a.id));
    return { ...current, agents, panel: this.panelInfo };
  }

  rebuild(): void {
    const next = this.source.snapshot();
    this.lastBuild = Date.now();
    const upserts: Agent[] = [];
    const nextSerialized = new Map<string, string>();
    for (const agent of next.agents) {
      const json = JSON.stringify(agent);
      nextSerialized.set(agent.id, json);
      if (this.serialized.get(agent.id) !== json) upserts.push(agent);
    }
    const removes = next.source.ok ? [...this.serialized.keys()].filter((id) => !nextSerialized.has(id)) : [];
    // Lo mismo para quien no pide los archivados: lo que entra en su conjunto (aunque no haya
    // cambiado) se le manda y lo que sale (por ejemplo, al archivarse) se le quita.
    const prevVisible = this.visible;
    const nextVisible = next.source.ok ? visibleIds(next.agents) : prevVisible;
    const changed = new Set(upserts.map((a) => a.id));
    const baseUpserts = next.source.ok ? next.agents.filter((a) => nextVisible.has(a.id) && (changed.has(a.id) || !prevVisible.has(a.id))) : [];
    const baseRemoves = next.source.ok ? [...prevVisible].filter((id) => !nextVisible.has(id)) : [];
    const nextOrgJson = next.source.ok ? JSON.stringify(next.org) : this.orgJson;
    const orgChanged = nextOrgJson !== this.orgJson;
    this.orgJson = nextOrgJson;
    const prev = this.current;
    const schemaChanged = schemaKey(next.source.schema) !== schemaKey(prev.source.schema);
    const sourceChanged =
      next.source.ok !== prev.source.ok || next.source.error !== prev.source.error || next.source.t3Running !== prev.source.t3Running || schemaChanged;
    const archivedChanged = next.source.ok && next.archivedTotal !== prev.archivedTotal;
    if (next.source.ok) {
      this.serialized = nextSerialized;
      this.visible = nextVisible;
      this.current = next;
    } else {
      this.current = { ...prev, generatedAt: next.generatedAt, source: next.source };
    }
    this.logSchema();
    this.notifyWaits();
    const current = this.current;
    // El informe del esquema solo viaja cuando cambia (el navegador conserva el último).
    const { schema: _schema, ...sourceLite } = current.source;
    const source = schemaChanged ? current.source : sourceLite;
    const common = {
      generatedAt: current.generatedAt,
      source,
      ...(orgChanged ? { org: current.org } : {}),
      ...(archivedChanged ? { archivedTotal: current.archivedTotal } : {}),
    };
    const variants = {
      full: { upserts, removes },
      base: { upserts: baseUpserts, removes: baseRemoves },
    };
    const text = new Map<string, string>();
    for (const client of this.clients.values()) {
      const which = client.archived ? "full" : "base";
      const v = variants[which];
      let payload = text.get(which);
      if (payload === undefined) {
        payload =
          v.upserts.length || v.removes.length || sourceChanged || orgChanged || archivedChanged
            ? `event: patch\ndata: ${JSON.stringify({ ...common, ...v })}\n\n`
            : `event: tick\ndata: ${JSON.stringify({ generatedAt: next.generatedAt, source })}\n\n`;
        text.set(which, payload);
      }
      this.write(client, payload);
    }
  }

  /** Un ciclo de sondeo. Nunca lanza: un fallo se registra y se reintenta en el siguiente. */
  poll(): void {
    try {
      let fingerprint: string;
      try {
        fingerprint = this.source.fingerprint();
      } catch {
        if (this.current.source.ok || Date.now() - this.lastBuild >= RETRY_MS) this.rebuild();
        return;
      }
      if (fingerprint !== this.lastFingerprint || Date.now() - this.lastBuild >= FORCE_REFRESH_MS || !this.current.source.ok) {
        this.lastFingerprint = fingerprint;
        this.rebuild();
      }
    } catch (error) {
      this.log("error", `Fallo al recalcular: ${errorText(error)}`);
    }
  }

  /**
   * Cronología de hoy. Lleva en `extra` los agentes archivados que salen en ella (quien no pide
   * los archivados no los tiene y si no, saldrían como «ya no existe»).
   */
  private todayCached(): Today {
    if (this.todayCache && Date.now() - this.todayCache.at < TODAY_TTL_MS) return this.todayCache.data;
    const agents = new Map(this.current.agents.map((a) => [a.id, a]));
    const data = this.source.today(agents, new Set(this.current.org.nodes.map((n) => n.threadId)));
    const ids = new Set(data.events.map((e) => e.threadId).filter((id) => !this.visible.has(id)));
    data.extra = [...ids].map((id) => agents.get(id)).filter((a): a is Agent => a !== undefined);
    this.todayCache = { at: Date.now(), data };
    return data;
  }

  // ---------- HTTP ----------

  private allowedHost(req: IncomingMessage): boolean {
    const host = (req.headers.host ?? "").toLowerCase();
    return host === `127.0.0.1:${this.port}` || host === `localhost:${this.port}`;
  }

  private json(res: ServerResponse, status: number, body: unknown): void {
    res.writeHead(status, { ...SECURITY_HEADERS, "Content-Type": MIME[".json"] });
    res.end(JSON.stringify(body));
  }

  private async serveStatic(res: ServerResponse, pathname: string): Promise<void> {
    let rel: string;
    try {
      rel = pathname === "/" ? "index.html" : decodeURIComponent(pathname.slice(1));
    } catch {
      this.json(res, 400, { error: "ruta mal formada" });
      return;
    }
    const file = normalize(join(this.publicDir, rel));
    if (!file.startsWith(this.publicDir) || rel.includes("\0")) {
      this.json(res, 403, { error: "prohibido" });
      return;
    }
    try {
      const body = await readFile(file);
      res.writeHead(200, { ...SECURITY_HEADERS, "Content-Type": MIME[extname(file)] ?? "application/octet-stream" });
      res.end(body);
    } catch {
      this.json(res, 404, { error: "no encontrado" });
    }
  }

  /** Atiende una petición. Nada de lo que llegue puede tumbar el proceso: lo inesperado es 400 o 500. */
  handle(req: IncomingMessage, res: ServerResponse): void {
    let url: URL;
    try {
      if (!this.allowedHost(req)) {
        this.json(res, 421, { error: "host no permitido" });
        return;
      }
      if (req.method !== "GET" && req.method !== "HEAD") {
        res.writeHead(405, { ...SECURITY_HEADERS, Allow: "GET, HEAD" });
        res.end();
        return;
      }
      url = new URL(req.url ?? "/", `http://${HOST}:${this.port}`);
    } catch {
      if (!res.headersSent) this.json(res, 400, { error: "petición mal formada" });
      else res.destroy();
      return;
    }
    try {
      this.route(req, res, url);
    } catch (error) {
      this.log("error", `Error atendiendo ${url.pathname}: ${errorText(error)}`);
      if (!res.headersSent) this.json(res, 500, { error: "error interno" });
      else res.destroy();
    }
  }

  private route(req: IncomingMessage, res: ServerResponse, url: URL): void {
    if (url.pathname === "/api/events") {
      res.writeHead(200, {
        ...SECURITY_HEADERS,
        "Content-Type": "text/event-stream; charset=utf-8",
        Connection: "keep-alive",
      });
      if (req.method === "HEAD") {
        res.end();
        return;
      }
      this.addClient(res, wantsArchived(url));
      req.on("close", () => this.clients.delete(res));
      return;
    }

    if (url.pathname === "/api/snapshot") {
      this.json(res, 200, this.snapshotFor(wantsArchived(url)));
      return;
    }

    if (url.pathname === "/api/agents") {
      // Agentes concretos, archivados incluidos: el detalle de uno o los hijos archivados de otro.
      const ids = (url.searchParams.get("ids") ?? "").split(",").filter(Boolean);
      if (!ids.length || ids.length > MAX_IDS) {
        this.json(res, 400, { error: `ids: entre 1 y ${MAX_IDS}, separados por comas` });
        return;
      }
      const wanted = new Set(ids);
      this.json(res, 200, { agents: this.current.agents.filter((a) => wanted.has(a.id)) });
      return;
    }

    if (url.pathname === "/api/timeline") {
      // Los parámetros se validan antes de tocar la BD: un error aquí es un 400 y nada más.
      const id = url.searchParams.get("thread") ?? "";
      const limit = intParam(url, "limit", 40, 1, 200);
      const before = intParam(url, "before", Number.MAX_SAFE_INTEGER, 0, Number.MAX_SAFE_INTEGER);
      if (!id || id.length > 300) {
        this.json(res, 400, { error: "falta thread" });
        return;
      }
      if (limit === null || before === null) {
        this.json(res, 400, { error: "limit (1-200) y before tienen que ser enteros" });
        return;
      }
      try {
        const items = this.source.timeline(id, before, limit);
        this.json(res, 200, { thread: id, items, hasMore: items.length === limit });
      } catch (error) {
        this.json(res, 503, { error: errorText(error) });
      }
      return;
    }

    if (url.pathname === "/api/today") {
      try {
        this.json(res, 200, this.todayCached());
      } catch (error) {
        this.json(res, 503, { error: errorText(error) });
      }
      return;
    }

    if (url.pathname === "/api/health") {
      const current = this.current;
      const schema = current.source.schema;
      this.json(res, 200, {
        ok: current.source.ok,
        schema: schema
          ? { ok: schema.ok, compatible: schema.compatible, summary: schema.summary, expected: schema.expected, found: schema.found, missing: schema.missing, degraded: schema.degraded }
          : null,
        source: current.source,
        agents: current.agents.length,
        waiting: {
          pablo: current.agents.filter((a) => a.waitingOnUser?.for === "pablo" && !a.archived).length,
          orquestador: current.agents.filter((a) => a.waitingOnUser?.for === "orquestador" && !a.archived).length,
        },
        notifications: this.panelInfo.notify,
        escalateMin: this.panelInfo.escalateMin,
        clients: this.clients.size,
        uptimeSec: Math.round(process.uptime()),
      });
      return;
    }

    this.serveStatic(res, url.pathname).catch((error: unknown) => {
      this.log("error", `Error sirviendo ${url.pathname}: ${errorText(error)}`);
      if (!res.headersSent) this.json(res, 500, { error: "error interno" });
      else res.destroy();
    });
  }
}
