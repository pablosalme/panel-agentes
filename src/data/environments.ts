/**
 * Entornos enlazados de T3 (por ejemplo, una VPS) tal y como los guarda la BD local.
 *
 * La tabla `peer_environment_links` solo tiene el enlace: etiqueta, permisos, fechas, último
 * contacto y último error. Los threads de ese entorno viven en su propia BD; verlos exigiría
 * conectarse a él con el secreto del enlace, y el panel no lo hace. Nunca se leen `secret_name`
 * ni `urls_json` (nombre del secreto y direcciones, que pueden ser IPs internas).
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
    label: maskSecrets(oneLine(row.label, 60)) || "(sin nombre)",
    access: row.access ? maskSecrets(oneLine(row.access, 30)) : null,
    linkedAt: row.linked_at,
    expiresAt: row.expires_at,
    lastReachedAt: row.last_reached_at,
    lastError: row.last_error ? maskSecrets(oneLine(row.last_error, 200)) : null,
    fenced: Boolean(row.fenced),
    state,
  };
}
