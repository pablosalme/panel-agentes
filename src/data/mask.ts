/**
 * Enmascarado de lo que parezca un secreto antes de mandar texto al navegador.
 * Conserva un prefijo corto para que se reconozca el tipo (por ejemplo `sk-…`).
 *
 * Se enmascara SIEMPRE el texto completo y se recorta después (`oneLine`, `clip`): recortar
 * primero podía partir un secreto y dejar visible un trozo que ya no casaba con ninguna regla.
 * Por si el texto llega ya cortado de la BD, las reglas de prefijo también aceptan el fin de la
 * cadena como final del secreto, aunque sea más corto de lo normal.
 */

const MASK = "•••";

interface Rule {
  re: RegExp;
  replace: (match: string, ...groups: string[]) => string;
}

const keep = (prefix: string) => `${prefix}${MASK}`;

/**
 * Token con prefijo conocido: `min` caracteres o más, o cualquier cantidad si llega al final del
 * texto (un secreto cortado por un recorte de la BD).
 */
function prefixed(prefix: string, chars: string, min: number): RegExp {
  return new RegExp(`\\b${prefix}(?:${chars}{${min},}|${chars}+$)`, "g");
}

/** Valores que no son secretos aunque vayan tras `token=` o `password:`: números, booleanos y referencias. */
const NOT_SECRET = /^(?:[-+]?\d+(?:[.,]\d+)?|true|false|null|none|nil|undefined|yes|no|on|off|\*+|x+|•+|<[^>]*>|\$\{?[A-Za-z_][A-Za-z0-9_]*\}?|process\.env\.[A-Za-z0-9_]+|env\.[A-Za-z0-9_]+)$/i;

function looksSecret(value: string): boolean {
  return value.length > 0 && !NOT_SECRET.test(value.trim());
}

/**
 * Credencial de una cabecera Basic/Token: forma de base64 o de token (con dígitos, símbolos o
 * mayúsculas y minúsculas mezcladas). «Basic authentication» no lo es.
 */
function credentialShape(value: string): boolean {
  if (value.length < 8) return false;
  return /\d/.test(value) || /[+/=_.~-]/.test(value) || (/[a-z]/.test(value) && /[A-Z]/.test(value.slice(1)));
}

const KEY_WORDS = "password|passwd|passphrase|pwd|secret|token|api[_-]?key|apikey|access[_-]?key|private[_-]?key|client[_-]?secret|auth[_-]?token|session[_-]?(?:id|token|key)|credentials?|cookies?";

const RULES: Rule[] = [
  // Bloques de clave privada PEM (también si el texto acaba antes del END).
  {
    re: /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(-----END [A-Z ]*PRIVATE KEY-----|$)/g,
    replace: () => `-----BEGIN PRIVATE KEY-----${MASK}-----END PRIVATE KEY-----`,
  },
  // Claves de API conocidas.
  { re: prefixed("sk-(?:ant-|proj-|live-|test-)?", "[A-Za-z0-9_-]", 12), replace: () => keep("sk-") },
  { re: prefixed("gh[pousr]_", "[A-Za-z0-9]", 16), replace: (m) => keep(m.slice(0, 4)) },
  { re: prefixed("github_pat_", "[A-Za-z0-9_]", 20), replace: () => keep("github_pat_") },
  { re: prefixed("glpat-", "[A-Za-z0-9_-]", 16), replace: () => keep("glpat-") },
  { re: prefixed("xox[abposr]-", "[A-Za-z0-9-]", 10), replace: (m) => keep(m.slice(0, 5)) },
  { re: prefixed("xai-", "[A-Za-z0-9]", 20), replace: () => keep("xai-") },
  { re: prefixed("hf_", "[A-Za-z0-9]", 20), replace: () => keep("hf_") },
  { re: /\bAKIA(?:[0-9A-Z]{16}\b|[0-9A-Z]+$)/g, replace: () => keep("AKIA") },
  { re: prefixed("AIza", "[0-9A-Za-z_-]", 30), replace: () => keep("AIza") },
  { re: prefixed("npm_", "[A-Za-z0-9]", 30), replace: () => keep("npm_") },
  { re: /\b(?:rk|pk|sk|whsec)_(?:live|test)_(?:[A-Za-z0-9]{10,}|[A-Za-z0-9]+$)/g, replace: (m) => keep(`${m.split("_").slice(0, 2).join("_")}_`) },
  { re: /\bre_[A-Za-z0-9]{8,}_(?:[A-Za-z0-9]{8,}|[A-Za-z0-9]+$)/g, replace: () => keep("re_") },
  // JWT (también cortado tras la segunda parte).
  { re: /\beyJ[A-Za-z0-9_-]{8,}\.(?:eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}|eyJ[A-Za-z0-9_.-]*$)/g, replace: () => keep("eyJ") },
  // Cabeceras de autorización, en cualquier capitalización. Bearer siempre lleva un token; Basic y
  // Token solo si lo que sigue tiene forma de credencial («Basic authentication» no la tiene).
  { re: /\b(bearer)\s+[A-Za-z0-9._~+/=-]{8,}/gi, replace: (_m, kind) => `${kind} ${MASK}` },
  {
    re: /\b(basic|token)\s+([A-Za-z0-9._~+/=-]{8,})/gi,
    replace: (m, kind, value) => (credentialShape(value) ? `${kind} ${MASK}` : m),
  },
  // Cookies: el valor entero de la cabecera (Cookie: a=1; b=2) o de --cookie.
  { re: /\b((?:set-)?cookie\s*:\s*)[^\r\n]+/gi, replace: (_m, head) => `${head}${MASK}` },
  { re: /(--cookie[=\s]+)("[^"]*"|'[^']*'|\S+)/gi, replace: (_m, head) => `${head}${MASK}` },
  // URL con credenciales: esquema://usuario:clave@host
  { re: /\b([a-z][a-z0-9+.-]*:\/\/[^\s:/@]+):[^\s@/]+@/gi, replace: (_m, head) => `${head}:${MASK}@` },
  // curl -u usuario:clave / --user usuario:clave
  { re: /(\s(?:-u|--user)[=\s]+["']?[^\s:"']+):([^\s"']+)/g, replace: (m, head, value) => (looksSecret(value) ? `${head}:${MASK}` : m) },
  // Opciones de línea de comandos: --password VALOR, --token=VALOR, --api-key "VALOR".
  {
    re: /(--(?:password|passwd|pass|token|secret|api-?key|auth-token|access-token|client-secret)(?:=|\s+))("[^"]*"|'[^']*'|[^\s"'-][^\s"']*)/gi,
    replace: (m, head, value) => (looksSecret(value.replace(/^["']|["']$/g, "")) ? `${head}${MASK}` : m),
  },
  // -pVALOR pegado en mysql y compañía (mysql -uroot -psecreto) y sshpass -p VALOR. Solo en esos
  // comandos: en otros, -p es otra cosa (find -path, tar -pxf).
  { re: /(\b(?:mysql|mysqldump|mysqladmin|mariadb|mariadb-dump)\b[^\n|;&]*?\s-p)([^\s-]\S*)/g, replace: (_m, head) => `${head}${MASK}` },
  { re: /(\bsshpass\s+-p\s*)("[^"]*"|'[^']*'|\S+)/g, replace: (_m, head) => `${head}${MASK}` },
  // Asignaciones con el valor entre comillas, aunque lleve espacios: password: "mi clave".
  {
    re: new RegExp(`\\b([A-Za-z0-9_]*(?:${KEY_WORDS})[A-Za-z0-9_]*)(["']?\\s*[:=]\\s*)(["'])([^"'\\r\\n]{1,200})\\3`, "gi"),
    replace: (m, key, sep, quote, value) => (looksSecret(value) ? `${key}${sep}${quote}${MASK}${quote}` : m),
  },
  // Asignaciones sin comillas: PASSWORD=..., token=..., api_key: ... (con forma de secreto: no
  // números como `"max_tokens": 200000`, ni booleanos ni referencias a variables).
  {
    re: new RegExp(`\\b([A-Za-z0-9_]*(?:${KEY_WORDS})[A-Za-z0-9_]*)(["']?\\s*[:=]\\s*)([^\\s"',;}]{6,})`, "gi"),
    replace: (m, key, sep, value) => (looksSecret(value) ? `${key}${sep}${MASK}` : m),
  },
  // Direcciones internas: IPs privadas (RFC 1918), *.local, *.internal y localhost con puerto.
  {
    re: /\b(?:10\.\d{1,3}|172\.(?:1[6-9]|2\d|3[01])|192\.168)\.\d{1,3}\.\d{1,3}\b/g,
    replace: (m) => keep(`${m.split(".").slice(0, m.startsWith("10.") ? 1 : 2).join(".")}.`),
  },
  // Hosts *.local o *.internal sueltos o tras //, @ o =; no nombres de fichero (settings.local.json,
  // .env.local), que van tras / o . o siguen con una extensión.
  {
    re: /(?<=^|[\s@"'(=,]|\/\/)[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?(?:\.[A-Za-z0-9-]+)*\.(local|internal|lan|home\.arpa)\b(?!\.[A-Za-z0-9])/gi,
    replace: (_m, tld) => `${MASK}.${tld}`,
  },
  { re: /\b(localhost|127\.0\.0\.1|0\.0\.0\.0):\d{2,5}\b/gi, replace: (_m, host) => `${host}:${MASK}` },
];

export function maskSecrets(text: string): string;
export function maskSecrets(text: string | null | undefined): string | null;
export function maskSecrets(text: string | null | undefined): string | null {
  if (text === null || text === undefined) return null;
  let out = text;
  for (const rule of RULES) {
    out = out.replace(rule.re, rule.replace as (substring: string, ...args: string[]) => string);
  }
  return out;
}
