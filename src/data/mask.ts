/**
 * Enmascarado de lo que parezca un secreto antes de mandar texto al navegador.
 * Conserva un prefijo corto para que se reconozca el tipo (por ejemplo `sk-…`).
 */

const MASK = "•••";

interface Rule {
  re: RegExp;
  replace: (match: string, ...groups: string[]) => string;
}

const keep = (prefix: string) => `${prefix}${MASK}`;

const RULES: Rule[] = [
  // Bloques de clave privada PEM.
  {
    re: /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(-----END [A-Z ]*PRIVATE KEY-----|$)/g,
    replace: () => `-----BEGIN PRIVATE KEY-----${MASK}-----END PRIVATE KEY-----`,
  },
  // Cabeceras de autorización.
  { re: /\b(Bearer|Basic|Token)\s+[A-Za-z0-9._~+/=-]{8,}/g, replace: (_m, kind) => `${kind} ${MASK}` },
  // Claves de API conocidas.
  { re: /\bsk-(?:ant-|proj-|live-|test-)?[A-Za-z0-9_-]{12,}/g, replace: () => keep("sk-") },
  { re: /\bgh[pousr]_[A-Za-z0-9]{16,}/g, replace: (m) => keep(m.slice(0, 4)) },
  { re: /\bgithub_pat_[A-Za-z0-9_]{20,}/g, replace: () => keep("github_pat_") },
  { re: /\bglpat-[A-Za-z0-9_-]{16,}/g, replace: () => keep("glpat-") },
  { re: /\bxox[abposr]-[A-Za-z0-9-]{10,}/g, replace: (m) => keep(m.slice(0, 5)) },
  { re: /\bAKIA[0-9A-Z]{16}\b/g, replace: () => keep("AKIA") },
  { re: /\bAIza[0-9A-Za-z_-]{30,}/g, replace: () => keep("AIza") },
  { re: /\bnpm_[A-Za-z0-9]{30,}/g, replace: () => keep("npm_") },
  { re: /\b(?:rk|pk|sk|whsec)_(?:live|test)_[A-Za-z0-9]{10,}/g, replace: (m) => keep(`${m.split("_").slice(0, 2).join("_")}_`) },
  { re: /\bre_[A-Za-z0-9]{8,}_[A-Za-z0-9]{8,}/g, replace: () => keep("re_") },
  // JWT.
  { re: /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g, replace: () => keep("eyJ") },
  // URL con credenciales: esquema://usuario:clave@host
  { re: /\b([a-z][a-z0-9+.-]*:\/\/[^\s:/@]+):[^\s@/]+@/gi, replace: (_m, head) => `${head}:${MASK}@` },
  // asignaciones del tipo PASSWORD=..., api_key: "...", token=...
  {
    re: /\b([A-Za-z0-9_]*(?:password|passwd|secret|token|api[_-]?key|access[_-]?key|private[_-]?key|client[_-]?secret)[A-Za-z0-9_]*)(["']?\s*[:=]\s*["']?)([^\s"',;}]{6,})/gi,
    replace: (_m, key, sep) => `${key}${sep}${MASK}`,
  },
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
