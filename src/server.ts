/**
 * Arranque del panel: lee el puerto, abre la fuente de T3 y escucha en 127.0.0.1.
 * La lógica vive en src/panel.ts (importable desde los tests sin arrancar nada).
 */
import { fileURLToPath } from "node:url";
import { T3Source } from "./data/source.ts";
import { Notifier, notifyEnabledFromEnv, osascriptSender } from "./notify.ts";
import { HOST, type LogFn, Panel, RETRY_MS } from "./panel.ts";

const DEFAULT_PORT = 4517;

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

/** Fecha y hora local para el log (launchd lo guarda en ~/Library/Logs/panel-agentes). */
const log: LogFn = (level, message) => {
  const line = `${new Date().toISOString()} ${level.toUpperCase()} ${message}`;
  if (level === "info") console.log(line);
  else console.error(line);
};

const PORT = parsePort();
const notifyConfig = notifyEnabledFromEnv();
const source = new T3Source();
const panel = new Panel({
  source,
  publicDir: fileURLToPath(new URL("../public/", import.meta.url)),
  notifier: new Notifier(notifyConfig.enabled ? osascriptSender((message) => log("warn", message)) : null),
  notifyConfig,
  log,
});

panel.listen(PORT).then(
  () => {
    const current = panel.current;
    const state = current.source.ok
      ? `${current.agents.length} threads leídos de ${source.dbPath}`
      : `fuente no disponible (${current.source.error}); reintento cada ${RETRY_MS / 1000} s`;
    log("info", `Panel de agentes en http://${HOST}:${PORT} (pid ${process.pid}, Node ${process.versions.node})`);
    log(current.source.ok ? "info" : "warn", state);
    log("info", `Notificaciones de macOS ${notifyConfig.reason}`);
    if (process.stdout.isTTY) console.log("  Solo lectura. Ctrl+C para parar.");
  },
  (error: NodeJS.ErrnoException) => {
    if (error.code === "EADDRINUSE") {
      log("error", `El puerto ${PORT} está ocupado (¿el servicio de launchd? «npm run service:status»). Usa otro: PANEL_PORT=4518 npm start`);
    } else {
      log("error", String(error));
    }
    process.exit(1);
  },
);

function shutdown(): void {
  void panel.close().then(() => process.exit(0));
  setTimeout(() => process.exit(0), 1000).unref();
}

process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
