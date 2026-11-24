import { readFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { extname, join, normalize, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { T3Source } from "./data/source.ts";
import type { Agent, PanelInfo, Snapshot, Today } from "./data/types.ts";
import { Notifier, notifyEnabledFromEnv, osascriptSender } from "./notify.ts";

const HOST = "127.0.0.1"; // nunca 0.0.0.0
const DEFAULT_PORT = 4517;
const POLL_MS = 500;
const FORCE_REFRESH_MS = 5000;
const RETRY_MS = 2000;

function parsePort(): number {
  const flag = process.argv.indexOf("--port");
  const raw = flag >= 0 ? process.argv[flag + 1] : process.env.PANEL_PORT ?? process.env.PORT;
  const port = raw ? Number(raw) : DEFAULT_PORT;
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    console.error(`Puerto no válido: ${raw}`);
    process.exit(1);
  }
  return port;
}

const PORT = parsePort();
const PUBLIC_DIR = fileURLToPath(new URL("../public/", import.meta.url));
const source = new T3Source();

const MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".json": "application/json; charset=utf-8",
};

const SECURITY_HEADERS: Record<string, string> = {
  "Content-Security-Policy":
    "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "no-referrer",
  "Cache-Control": "no-store",
};

// ---------- estado en vivo ----------

const notifyConfig = notifyEnabledFromEnv();
const panelInfo: PanelInfo = { notify: notifyConfig };

let current: Snapshot = source.snapshot();
let serialized = new Map<string, string>(current.agents.map((a) => [a.id, JSON.stringify(a)]));
let orgJson = JSON.stringify(current.org);
let lastFingerprint = "";
let lastBuild = Date.now();
const clients = new Set<ServerResponse>();

/** Fecha y hora local para el log (launchd lo guarda en ~/Library/Logs/panel-agentes). */
function log(level: "info" | "warn" | "error", message: string): void {
  const line = `${new Date().toISOString()} ${level.toUpperCase()} ${message}`;
  if (level === "info") console.log(line);
  else console.error(line);
}

const notifier = new Notifier(notifyConfig.enabled ? osascriptSender((message) => log("warn", message)) : null);

/** Notifica lo nuevo que espera a Pablo (solo con datos buenos de la fuente). */
function notifyWaits(): void {
  if (!current.source.ok) return;
  for (const n of notifier.update(current.agents)) {
    log("info", `${notifier.enabled ? "Notificación" : "Notificación (desactivada)"}: ${n.subtitle} · ${n.message}`);
  }
}

/** Avisa en el log cuando cambia el resultado de la comprobación del esquema. */
let loggedSchema = "";
function logSchema(): void {
  const report = current.source.schema;
  const key = report ? `${report.compatible}|${report.summary}` : `sin-bd|${current.source.error}`;
  if (key === loggedSchema) return;
  loggedSchema = key;
  if (!report) return;
  log(!report.compatible ? "error" : report.missing.length ? "warn" : "info", report.summary);
}

function send(res: ServerResponse, event: string, data: unknown): void {
  res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
}

function broadcast(event: string, data: unknown): void {
  for (const res of clients) send(res, event, data);
}

function rebuild(): void {
  const next = source.snapshot();
  lastBuild = Date.now();
  const upserts: Agent[] = [];
  const nextSerialized = new Map<string, string>();
  for (const agent of next.agents) {
    const json = JSON.stringify(agent);
    nextSerialized.set(agent.id, json);
    if (serialized.get(agent.id) !== json) upserts.push(agent);
  }
  const removes = next.source.ok ? [...serialized.keys()].filter((id) => !nextSerialized.has(id)) : [];
  const nextOrgJson = next.source.ok ? JSON.stringify(next.org) : orgJson;
  const orgChanged = nextOrgJson !== orgJson;
  orgJson = nextOrgJson;
  const sourceChanged =
    next.source.ok !== current.source.ok ||
    next.source.error !== current.source.error ||
    next.source.t3Running !== current.source.t3Running ||
    next.source.schema?.summary !== current.source.schema?.summary;
  if (next.source.ok) {
    serialized = nextSerialized;
    current = next;
  } else {
    current = { ...current, generatedAt: next.generatedAt, source: next.source };
  }
  logSchema();
  notifyWaits();
  if (upserts.length || removes.length || sourceChanged || orgChanged) {
    broadcast("patch", { generatedAt: current.generatedAt, source: current.source, upserts, removes, ...(orgChanged ? { org: current.org } : {}) });
  } else {
    broadcast("tick", { generatedAt: next.generatedAt, source: current.source });
  }
}

function poll(): void {
  let fingerprint: string;
  try {
    fingerprint = source.fingerprint();
  } catch {
    if (current.source.ok || Date.now() - lastBuild >= RETRY_MS) rebuild();
    return;
  }
  if (fingerprint !== lastFingerprint || Date.now() - lastBuild >= FORCE_REFRESH_MS || !current.source.ok) {
    lastFingerprint = fingerprint;
    rebuild();
  }
}

const pollTimer = setInterval(poll, POLL_MS);
const heartbeat = setInterval(() => {
  for (const res of clients) res.write(": latido\n\n");
}, 15000);

// ---------- hoy ----------

/** La cronología de hoy se calcula a demanda y se guarda unos segundos (varias pestañas). */
const TODAY_TTL_MS = 3000;
let todayCache: { at: number; data: Today } | null = null;
function todayCached(): Today {
  if (todayCache && Date.now() - todayCache.at < TODAY_TTL_MS) return todayCache.data;
  const agents = new Map(current.agents.map((a) => [a.id, a]));
  const data = source.today(agents, new Set(current.org.nodes.map((n) => n.threadId)));
  todayCache = { at: Date.now(), data };
  return data;
}

// ---------- HTTP ----------

function allowedHost(req: IncomingMessage): boolean {
  const host = (req.headers.host ?? "").toLowerCase();
  return host === `127.0.0.1:${PORT}` || host === `localhost:${PORT}`;
}

function json(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { ...SECURITY_HEADERS, "Content-Type": MIME[".json"] });
  res.end(JSON.stringify(body));
}

async function serveStatic(res: ServerResponse, pathname: string): Promise<void> {
  const rel = pathname === "/" ? "index.html" : decodeURIComponent(pathname.slice(1));
  const file = normalize(join(PUBLIC_DIR, rel));
  if (!file.startsWith(PUBLIC_DIR.endsWith(sep) ? PUBLIC_DIR : PUBLIC_DIR + sep)) {
    json(res, 403, { error: "prohibido" });
    return;
  }
  try {
    const body = await readFile(file);
    res.writeHead(200, { ...SECURITY_HEADERS, "Content-Type": MIME[extname(file)] ?? "application/octet-stream" });
    res.end(body);
  } catch {
    json(res, 404, { error: "no encontrado" });
  }
}

const server = createServer((req, res) => {
  if (!allowedHost(req)) {
    json(res, 421, { error: "host no permitido" });
    return;
  }
  if (req.method !== "GET" && req.method !== "HEAD") {
    res.writeHead(405, { ...SECURITY_HEADERS, Allow: "GET, HEAD" });
    res.end();
    return;
  }
  const url = new URL(req.url ?? "/", `http://${HOST}:${PORT}`);

  if (url.pathname === "/api/events") {
    res.writeHead(200, {
      ...SECURITY_HEADERS,
      "Content-Type": "text/event-stream; charset=utf-8",
      Connection: "keep-alive",
    });
    res.write("retry: 2000\n\n");
    send(res, "snapshot", { ...current, panel: panelInfo });
    clients.add(res);
    req.on("close", () => clients.delete(res));
    return;
  }

  if (url.pathname === "/api/snapshot") {
    json(res, 200, { ...current, panel: panelInfo });
    return;
  }

  if (url.pathname === "/api/timeline") {
    const id = url.searchParams.get("thread") ?? "";
    const before = Number(url.searchParams.get("before") ?? Number.MAX_SAFE_INTEGER);
    const limit = Math.min(Math.max(Number(url.searchParams.get("limit") ?? 40), 1), 200);
    if (!id) {
      json(res, 400, { error: "falta thread" });
      return;
    }
    try {
      const items = source.timeline(id, Number.isFinite(before) ? before : Number.MAX_SAFE_INTEGER, limit);
      json(res, 200, { thread: id, items, hasMore: items.length === limit });
    } catch (error) {
      json(res, 503, { error: error instanceof Error ? error.message : String(error) });
    }
    return;
  }

  if (url.pathname === "/api/today") {
    try {
      json(res, 200, todayCached());
    } catch (error) {
      json(res, 503, { error: error instanceof Error ? error.message : String(error) });
    }
    return;
  }

  if (url.pathname === "/api/health") {
    const schema = current.source.schema;
    json(res, 200, {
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
      notifications: notifyConfig,
      clients: clients.size,
      uptimeSec: Math.round(process.uptime()),
    });
    return;
  }

  void serveStatic(res, url.pathname);
});

server.on("error", (error: NodeJS.ErrnoException) => {
  if (error.code === "EADDRINUSE") {
    log("error", `El puerto ${PORT} está ocupado (¿el servicio de launchd? «npm run service:status»). Usa otro: PANEL_PORT=4518 npm start`);
  } else {
    log("error", String(error));
  }
  process.exit(1);
});

server.listen(PORT, HOST, () => {
  const state = current.source.ok
    ? `${current.agents.length} threads leídos de ${source.dbPath}`
    : `fuente no disponible (${current.source.error}); reintento cada ${RETRY_MS / 1000} s`;
  log("info", `Panel de agentes en http://${HOST}:${PORT} (pid ${process.pid}, Node ${process.versions.node})`);
  log(current.source.ok ? "info" : "warn", state);
  log("info", `Notificaciones de macOS ${notifyConfig.reason}`);
  logSchema();
  notifyWaits();
  if (process.stdout.isTTY) console.log("  Solo lectura. Ctrl+C para parar.");
});

function shutdown(): void {
  clearInterval(pollTimer);
  clearInterval(heartbeat);
  for (const res of clients) res.end();
  server.close(() => {
    source.close();
    process.exit(0);
  });
  setTimeout(() => process.exit(0), 1000).unref();
}

process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
