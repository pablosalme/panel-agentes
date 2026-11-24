/**
 * Piezas puras del servicio de launchd (sin E/S), para probarlas: el plist y la elección de node.
 */
import { delimiter, join } from "node:path";

export const DEFAULT_LABEL = "com.pablosalme.panel-agentes";

/** Variables que, si están puestas al instalar, se copian al servicio. */
export const PASS_ENV = ["PANEL_PORT", "PANEL_NOTIFY", "PANEL_ESCALATE_MIN", "T3_DB", "T3_USERDATA", "PANEL_AGENTES_DIR"] as const;

export interface PlistOptions {
  label: string;
  node: string;
  server: string;
  cwd: string;
  log: string;
  env: Record<string, string>;
}

function xml(text: string): string {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&apos;");
}

const str = (text: string) => `<string>${xml(text)}</string>`;

/** Segundos mínimos entre dos arranques seguidos (launchd usa 10 por defecto). */
export const THROTTLE_SECONDS = 30;

/**
 * LaunchAgent de usuario: arranca al iniciar sesión (RunAtLoad) y se relanza solo si se cae con
 * error (KeepAlive con SuccessfulExit false, como mucho cada 30 s). Si el puerto está ocupado, el
 * servidor sale con 0 y no entra en un bucle de reinicios. La salida va a ~/Library/Logs/panel-agentes;
 * PANEL_LOG le dice al servidor qué fichero rotar al arrancar.
 */
export function buildPlist(o: PlistOptions): string {
  const env = { PATH: "/usr/bin:/bin:/usr/sbin:/sbin", PANEL_SERVICE: "1", PANEL_LOG: o.log, ...o.env };
  const envXml = Object.entries(env)
    .map(([k, v]) => `      <key>${xml(k)}</key>\n      ${str(v)}`)
    .join("\n");
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<!-- Generado por «npm run service:install» desde ${xml(o.cwd)}. No editar a mano: reinstalar. -->
<plist version="1.0">
  <dict>
    <key>Label</key>
    ${str(o.label)}
    <key>ProgramArguments</key>
    <array>
      ${str(o.node)}
      ${str(o.server)}
    </array>
    <key>WorkingDirectory</key>
    ${str(o.cwd)}
    <key>EnvironmentVariables</key>
    <dict>
${envXml}
    </dict>
    <key>RunAtLoad</key>
    <true/>
    <key>KeepAlive</key>
    <dict>
      <key>SuccessfulExit</key>
      <false/>
    </dict>
    <key>ThrottleInterval</key>
    <integer>${THROTTLE_SECONDS}</integer>
    <key>StandardOutPath</key>
    ${str(o.log)}
    <key>StandardErrorPath</key>
    ${str(o.log)}
  </dict>
</plist>
`;
}

/**
 * Ruta de node para el servicio: el primer `node` del PATH sin resolver enlaces (así
 * /opt/homebrew/bin/node sigue valiendo tras actualizar Homebrew), saltando los node_modules/.bin
 * que mete npm. Si no hay, el node que ejecuta esto.
 */
export function pickNode(pathEnv: string | undefined, exists: (file: string) => boolean, fallback: string): string {
  for (const dir of (pathEnv ?? "").split(delimiter)) {
    if (!dir || dir.includes("node_modules")) continue;
    const candidate = join(dir, "node");
    if (exists(candidate)) return candidate;
  }
  return fallback;
}

/** Puerto del servicio según su plist (PANEL_PORT); null si no lo fija (usa el de por defecto). */
export function portFromPlist(xmlText: string): number | null {
  const m = /<key>PANEL_PORT<\/key>\s*<string>(\d{1,5})<\/string>/.exec(xmlText);
  const port = m ? Number(m[1]) : Number.NaN;
  return Number.isInteger(port) && port >= 1 && port <= 65535 ? port : null;
}

/** Variables de entorno que se copian al servicio (solo las que estén puestas). */
export function serviceEnv(env: NodeJS.ProcessEnv): Record<string, string> {
  const out: Record<string, string> = {};
  for (const key of PASS_ENV) {
    const value = env[key];
    if (value !== undefined && value !== "") out[key] = value;
  }
  return out;
}
