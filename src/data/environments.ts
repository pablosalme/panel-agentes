/**
 * Entornos enlazados de T3 (por ejemplo, una VPS) tal y como los guarda la BD local.
 *
 * La tabla `peer_environment_links` solo tiene el enlace: etiqueta, permisos, fechas, último
 * contacto y último error. Los threads de ese entorno viven en su propia BD; verlos exigiría
 * conectarse a él con el secreto del enlace, y el panel no lo hace. Nunca se leen `secret_name`
 * ni `urls_json` (nombre del secreto y direcciones, que pueden ser IPs internas). Del último error
 * solo sale su categoría: el texto de T3 puede llevar la IP, el host o la URL del entorno.
 */
import { maskSecrets } from "./mask.ts";
import { oneLine } from "./model.ts";
import type { LinkedEnvironment } from "./types.ts";

export interface EnvironmentRow {
  environment_id: string;
  label: string | null;
  access: string | null;
  linked_at: string | null;
  expires_at: string | null;
  last_reached_at: string | null;
  last_error: string | null;
  fenced: number | null;
}

/** Sin contacto en este tiempo, el enlace se da por «sin contacto reciente» (ms). */
const STALE_MS = 24 * 3600_000;

/** Categoría del último error de un enlace, sin su texto (que puede llevar direcciones). */
export function errorCategory(error: string): string {
  if (/time[ds]?[ -]?out|ETIMEDOUT|deadline|tard[oó] demasiado/i.test(error)) return "tiempo de espera agotado";
  if (/\b40[13]\b|unauthori[sz]ed|forbidden|auth|credential|token|secret|expired|caducad|denied|permission/i.test(error)) return "autenticación rechazada";
  if (/ECONNREFUSED|ECONNRESET|EHOSTUNREACH|ENETUNREACH|ENOTFOUND|EAI_AGAIN|refused|reset|unreachable|getaddrinfo|socket|network|rechaz/i.test(error)) return "conexión rechazada o inalcanzable";
  return "error desconocido";
}

export function linkedEnvironment(row: EnvironmentRow, nowMs = Date.now()): LinkedEnvironment {
  const expires = row.expires_at ? Date.parse(row.expires_at) : Number.NaN;
  const reached = row.last_reached_at ? Date.parse(row.last_reached_at) : Number.NaN;
  let state: LinkedEnvironment["state"] = "ok";
  if (row.fenced) state = "aislado";
  else if (Number.isFinite(expires) && expires <= nowMs) state = "caducado";
  else if (row.last_error) state = "error";
  else if (!Number.isFinite(reached) || nowMs - reached > STALE_MS) state = "sin-contacto";
  return {
    id: row.environment_id,
    label: oneLine(maskSecrets(row.label), 60) || "(sin nombre)",
    access: row.access ? oneLine(maskSecrets(row.access), 30) : null,
    linkedAt: row.linked_at,
    expiresAt: row.expires_at,
    lastReachedAt: row.last_reached_at,
    lastError: row.last_error ? errorCategory(row.last_error) : null,
    fenced: Boolean(row.fenced),
    state,
  };
}
