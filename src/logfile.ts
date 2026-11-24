/**
 * Rotación simple del log del servicio. launchd abre `StandardOutPath` en modo añadir antes de
 * arrancar el proceso, así que renombrar el fichero no serviría (el proceso seguiría escribiendo
 * en el renombrado): se copia a `.1` y se vacía el original, que conserva su inodo.
 */
import { copyFileSync, statSync, truncateSync } from "node:fs";

/** Tamaño a partir del cual se rota al arrancar (5 MB). */
export const LOG_MAX_BYTES = 5 * 1024 * 1024;

/** Si `path` pasa de `maxBytes`, lo copia a `path.1` (sustituyendo el anterior) y lo vacía. Devuelve si rotó. */
export function rotateLog(path: string | undefined, maxBytes = LOG_MAX_BYTES): boolean {
  if (!path) return false;
  try {
    if (statSync(path).size <= maxBytes) return false;
    copyFileSync(path, `${path}.1`);
    truncateSync(path, 0);
    return true;
  } catch {
    return false;
  }
}
