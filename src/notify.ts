/**
 * Notificaciones de macOS cuando aparece algo nuevo que espera a Pablo.
 *
 * Se mandan desde el servidor (no desde el navegador) porque el panel corre como servicio de
 * launchd: avisa aunque no haya ninguna pestaña abierta, y como hay un único emisor no se repiten
 * por tener varias pestañas. Se usa `osascript` con `execFile` y el texto como argumentos
 * (`on run argv`), así que nunca se interpola texto en el código AppleScript ni en un shell.
 *
 * Desactivar: `PANEL_NOTIFY=0` (también al instalar el servicio: `PANEL_NOTIFY=0 npm run service:install`).
 */
import { execFile } from "node:child_process";
import { maskSecrets } from "./data/mask.ts";
import type { Agent } from "./data/types.ts";

export interface Notice {
  /** Clave de la petición (thread + id de la petición): no se notifica dos veces la misma. */
  keys: string[];
  threadIds: string[];
  title: string;
  subtitle: string;
  message: string;
}

export type Sender = (notice: Notice) => void;

/** Tras arrancar, solo se avisa de lo que lleva esperando menos de esto (ms). */
const FRESH_ON_START_MS = 2 * 60_000;
/** Un mismo thread no vuelve a avisar antes de esto, aunque cambie el id de la petición (ms). */
const SAME_THREAD_MS = 60_000;
/** Con más avisos a la vez que esto, se agrupan en uno. */
const GROUP_OVER = 3;

/** Quita los caracteres de control (un byte nulo hace lanzar a execFile) y colapsa espacios. */
export function cleanText(text: string): string {
  // biome-ignore lint/suspicious/noControlCharactersInRegex: se buscan justo los caracteres de control.
  return text.replace(/[\u0000-\u001f\u007f-\u009f]+/g, " ").replace(/\s+/g, " ").trim();
}

function clip(text: string, max: number): string {
  const flat = cleanText(text);
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

function keyOf(a: Agent): string {
  const w = a.waitingOnUser;
  return `${a.id}|${w?.requestId ?? w?.since ?? ""}`;
}

/** Peticiones pendientes que solo puede resolver Pablo (los archivados no cuentan). */
export function waitsForPablo(agents: Iterable<Agent>): Agent[] {
  return [...agents].filter((a) => a.waitingOnUser?.for === "pablo" && !a.archived);
}

export class Notifier {
  private seen = new Set<string>();
  private lastByThread = new Map<string, number>();
  private primed = false;
  private readonly send: Sender | null;
  private readonly now: () => number;

  /** `send` null = desactivadas: calcula los avisos (para el log) pero no los manda. */
  constructor(send: Sender | null, now: () => number = Date.now) {
    this.send = send;
    this.now = now;
  }

  get enabled(): boolean {
    return this.send !== null;
  }

  /**
   * Compara con lo ya visto y devuelve (y manda, si está activado) los avisos nuevos. La primera
   * llamada solo avisa de lo muy reciente: al reiniciar el servicio no repite lo que ya esperaba.
   */
  update(agents: Iterable<Agent>): Notice[] {
    const now = this.now();
    const pending = waitsForPablo(agents);
    const keys = new Set(pending.map(keyOf));
    for (const key of this.seen) if (!keys.has(key)) this.seen.delete(key);

    let fresh = pending.filter((a) => !this.seen.has(keyOf(a)));
    if (!this.primed) {
      // Al arrancar, lo que ya esperaba de antes se da por visto sin avisar.
      this.primed = true;
      fresh = fresh.filter((a) => {
        const since = Date.parse(a.waitingOnUser?.since ?? "");
        const recent = Number.isFinite(since) && now - since <= FRESH_ON_START_MS;
        if (!recent) this.seen.add(keyOf(a));
        return recent;
      });
    }
    // Lo que frena el límite por thread no se marca como visto: avisa cuando pase el minuto.
    fresh = fresh.filter((a) => now - (this.lastByThread.get(a.id) ?? Number.NEGATIVE_INFINITY) >= SAME_THREAD_MS);
    for (const a of fresh) {
      this.seen.add(keyOf(a));
      this.lastByThread.set(a.id, now);
    }
    for (const [id, at] of this.lastByThread) if (now - at > 10 * SAME_THREAD_MS) this.lastByThread.delete(id);
    if (!fresh.length) return [];

    const notices: Notice[] =
      fresh.length > GROUP_OVER
        ? [
            {
              keys: fresh.map(keyOf),
              threadIds: fresh.map((a) => a.id),
              title: "Panel de agentes",
              subtitle: `${fresh.length} cosas nuevas te esperan`,
              message: clip(maskSecrets(fresh.map((a) => `«${a.title}»`).join(", ")), 200),
            },
          ]
        : fresh.map((a) => ({
            keys: [keyOf(a)],
            threadIds: [a.id],
            title: "Panel de agentes",
            subtitle: clip(maskSecrets(a.projectTitle), 60),
            message: clip(maskSecrets(`«${a.title}» te espera: ${a.waitingOnUser?.kind ?? "petición"}`), 200),
          }));
    // Todo lo que sale hacia macOS va enmascarado (antes de recortar) y sin caracteres de control.
    const safe = notices.map((n) => ({ ...n, title: cleanText(maskSecrets(n.title)), subtitle: cleanText(maskSecrets(n.subtitle)), message: cleanText(maskSecrets(n.message)) }));
    if (this.send) for (const n of safe) this.send(n);
    return safe;
  }
}

/** Firma de execFile que usa el emisor (inyectable en los tests para no mandar notificaciones de verdad). */
export type ExecFileFn = (file: string, args: string[], options: { timeout: number }, callback: (error: Error | null) => void) => unknown;

/** Envía la notificación con osascript. El texto va como argv: nada se interpola en AppleScript. */
export function osascriptSender(onError: (message: string) => void, exec: ExecFileFn = execFile): Sender {
  const script = ["on run argv", "display notification (item 1 of argv) with title (item 2 of argv) subtitle (item 3 of argv)", "end run"];
  return (n) => {
    const args = [...script.flatMap((line) => ["-e", line]), cleanText(n.message), cleanText(n.title), cleanText(n.subtitle)];
    try {
      exec("/usr/bin/osascript", args, { timeout: 10_000 }, (error) => {
        if (error) onError(`No se pudo mandar la notificación: ${error.message}`);
      });
    } catch (error) {
      // execFile lanza en síncrono con argumentos no válidos: se registra y el servidor sigue.
      onError(`No se pudo mandar la notificación: ${error instanceof Error ? error.message : String(error)}`);
    }
  };
}

/** ¿Notificaciones activadas? Por defecto sí en macOS; `PANEL_NOTIFY=0` (u «off», «no», «false») las apaga. */
export function notifyEnabledFromEnv(env = process.env, platform = process.platform): { enabled: boolean; reason: string } {
  const raw = (env.PANEL_NOTIFY ?? "").trim().toLowerCase();
  if (["0", "off", "no", "false"].includes(raw)) return { enabled: false, reason: "desactivadas con PANEL_NOTIFY=0" };
  if (platform !== "darwin") return { enabled: false, reason: "solo en macOS" };
  return { enabled: true, reason: "activadas; se desactivan con PANEL_NOTIFY=0" };
}
