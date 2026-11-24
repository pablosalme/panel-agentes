/**
 * Servicio de launchd del panel (LaunchAgent de usuario).
 *
 *   npm run service:install     genera el plist desde el repo, lo carga y comprueba que sirve
 *   npm run service:uninstall   lo descarga y manda el plist a la Papelera
 *   npm run service:status      estado en launchd y salud del panel
 *
 * Toca solo ~/Library/LaunchAgents/<label>.plist y ~/Library/Logs/panel-agentes/.
 */
import { execFileSync, spawnSync } from "node:child_process";
import { accessSync, constants, existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import { fileURLToPath } from "node:url";
import { buildPlist, DEFAULT_LABEL, pickNode, portFromPlist, serviceEnv } from "./launchd.ts";

const LABEL = process.env.PANEL_SERVICE_LABEL ?? DEFAULT_LABEL;
const DEFAULT_PORT = 4517;
/** Puerto para instalar: PANEL_PORT o el de por defecto. Para status, manda el del plist instalado. */
let PORT = Number(process.env.PANEL_PORT ?? DEFAULT_PORT);
const HOME = homedir();
const REPO = fileURLToPath(new URL("..", import.meta.url)).replace(/\/$/, "");
const SERVER = join(REPO, "src", "server.ts");
const PLIST = join(HOME, "Library", "LaunchAgents", `${LABEL}.plist`);
const LOG_DIR = join(HOME, "Library", "Logs", "panel-agentes");
const LOG = join(LOG_DIR, "panel.log");
const UID = process.getuid?.() ?? 0;
const DOMAIN = `gui/${UID}`;
const TARGET = `${DOMAIN}/${LABEL}`;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function launchctl(...args: string[]): { ok: boolean; out: string } {
  const r = spawnSync("/bin/launchctl", args, { encoding: "utf8" });
  return { ok: r.status === 0, out: `${r.stdout ?? ""}${r.stderr ?? ""}`.trim() };
}

function loaded(): boolean {
  return launchctl("print", TARGET).ok;
}

function portFree(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const srv = createServer();
    srv.once("error", () => resolve(false));
    srv.listen(port, "127.0.0.1", () => srv.close(() => resolve(true)));
  });
}

function whoListens(port: number): string {
  const r = spawnSync("/usr/sbin/lsof", ["-nP", `-iTCP:${port}`, "-sTCP:LISTEN"], { encoding: "utf8" });
  return (r.stdout ?? "").trim() || "(lsof no dice quién)";
}

async function health(): Promise<Record<string, unknown> | null> {
  try {
    const res = await fetch(`http://127.0.0.1:${PORT}/api/health`, { signal: AbortSignal.timeout(2000) });
    return res.ok ? ((await res.json()) as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

async function waitHealth(seconds: number): Promise<Record<string, unknown> | null> {
  for (let i = 0; i < seconds * 2; i++) {
    const h = await health();
    if (h) return h;
    await sleep(500);
  }
  return null;
}

function nodePath(): string {
  const exe = (file: string) => {
    try {
      accessSync(file, constants.X_OK);
      return true;
    } catch {
      return false;
    }
  };
  const node = pickNode(process.env.PATH, exe, process.execPath);
  const version = execFileSync(node, ["--version"], { encoding: "utf8" }).trim();
  const major = Number(/^v(\d+)/.exec(version)?.[1] ?? 0);
  if (major < 24) throw new Error(`${node} es ${version}; hace falta Node 24 o superior`);
  return node;
}

async function bootout(): Promise<void> {
  if (!loaded()) return;
  launchctl("bootout", TARGET);
  for (let i = 0; i < 20 && loaded(); i++) await sleep(250);
}

async function install(): Promise<void> {
  if (process.platform !== "darwin") throw new Error("launchd solo existe en macOS");
  const node = nodePath();
  if (loaded()) {
    console.log(`Ya estaba cargado (${TARGET}): se reinstala.`);
    await bootout();
  }
  if (!(await portFree(PORT))) {
    throw new Error(`El puerto ${PORT} está ocupado por otro proceso; no se instala.\n${whoListens(PORT)}`);
  }
  mkdirSync(LOG_DIR, { recursive: true });
  mkdirSync(join(HOME, "Library", "LaunchAgents"), { recursive: true });
  const plist = buildPlist({ label: LABEL, node, server: SERVER, cwd: REPO, log: LOG, env: serviceEnv(process.env) });
  // Se valida en un fichero temporal: si plutil lo rechaza, no queda ningún plist instalado.
  const tmp = `${PLIST}.tmp-${process.pid}`;
  writeFileSync(tmp, plist, { mode: 0o644 });
  const lint = spawnSync("/usr/bin/plutil", ["-lint", tmp], { encoding: "utf8" });
  if (lint.status !== 0) {
    unlinkSync(tmp);
    throw new Error(`plist no válido (no se instala): ${lint.stdout}${lint.stderr}`);
  }
  renameSync(tmp, PLIST);
  launchctl("enable", TARGET);
  const boot = launchctl("bootstrap", DOMAIN, PLIST);
  if (!boot.ok) throw new Error(`launchctl bootstrap falló: ${boot.out}`);
  const h = await waitHealth(15);
  console.log(`Instalado: ${PLIST}`);
  console.log(`  node: ${node}`);
  console.log(`  servidor: ${SERVER}`);
  console.log(`  log: ${LOG}`);
  if (!h) throw new Error(`launchd lo cargó, pero no responde en http://127.0.0.1:${PORT} tras 15 s. Mira ${LOG}`);
  console.log(`  sirviendo en http://127.0.0.1:${PORT} (${String(h.agents)} threads)`);
}

async function uninstall(): Promise<void> {
  const was = loaded();
  await bootout();
  if (existsSync(PLIST)) {
    const trash = spawnSync("/usr/bin/trash", [PLIST], { encoding: "utf8" });
    if (trash.status !== 0) {
      const dest = join(HOME, ".Trash", `${basename(PLIST, ".plist")}-${Date.now()}.plist`);
      renameSync(PLIST, dest);
    }
    console.log(`Plist a la Papelera: ${PLIST}`);
  } else {
    console.log(`No había plist en ${PLIST}`);
  }
  console.log(was ? `Descargado de launchd (${TARGET}).` : "No estaba cargado en launchd.");
  console.log(`Los logs se quedan en ${LOG_DIR} (bórralos a mano si quieres).`);
}

async function status(): Promise<void> {
  // El puerto es el del servicio instalado (su plist), no el de esta terminal.
  if (existsSync(PLIST)) PORT = portFromPlist(readFileSync(PLIST, "utf8")) ?? DEFAULT_PORT;
  const p = launchctl("print", TARGET);
  console.log(`Servicio ${TARGET}: ${p.ok ? "cargado" : "no cargado"}`);
  if (p.ok) {
    for (const key of ["state", "pid", "last exit code", "runs"]) {
      const m = new RegExp(`^\\s*${key} = (.+)$`, "m").exec(p.out);
      if (m) console.log(`  ${key}: ${m[1]}`);
    }
  }
  console.log(`  plist: ${existsSync(PLIST) ? PLIST : "(no existe)"}`);
  if (existsSync(PLIST)) {
    const args = /<key>ProgramArguments<\/key>\s*<array>\s*<string>([^<]+)<\/string>/.exec(readFileSync(PLIST, "utf8"));
    if (args) console.log(`  node: ${args[1]}`);
  }
  console.log(`  log: ${LOG}`);
  const h = await health();
  if (!h) {
    console.log(`  http://127.0.0.1:${PORT}: no responde`);
    process.exitCode = 1;
    return;
  }
  const schema = h.schema as { summary?: string } | null;
  const waiting = h.waiting as { pablo?: number; orquestador?: number } | undefined;
  const notify = h.notifications as { reason?: string } | undefined;
  console.log(`  http://127.0.0.1:${PORT}: ${h.ok ? "en vivo" : "fuente no disponible"} · ${String(h.agents)} threads · arriba ${String(h.uptimeSec)} s`);
  if (waiting) console.log(`  te esperan: ${waiting.pablo ?? 0} · esperan a su orquestador: ${waiting.orquestador ?? 0}`);
  if (schema?.summary) console.log(`  esquema: ${schema.summary}`);
  if (notify?.reason) console.log(`  notificaciones: ${notify.reason}`);
}

const command = process.argv[2];
const actions: Record<string, () => Promise<void>> = { install, uninstall, status };
const action = command ? actions[command] : undefined;
if (!action) {
  console.error("Uso: node scripts/service.ts install|uninstall|status");
  process.exit(2);
}
action().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
});
