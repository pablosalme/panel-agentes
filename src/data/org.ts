/**
 * Estructura de orquestación de Pablo: qué threads son orquestadores, el General y el Supervisor,
 * y qué no cuadra con el mapa de `~/.agentes/orquestadores/general.md`.
 *
 * Todo es puro (sin E/S) para poder probarlo con datos inventados; la lectura de ficheros vive
 * en source.ts.
 */
import { maskSecrets } from "./mask.ts";
import type { Agent, MapEntry, MapRead, Org, OrgNode, OrgRole, OrgWarning, ScheduledTask } from "./types.ts";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** Ids con prefijo de T3: mcp:…, mcp:launch:…, import:proveedor:…, thread:…:… */
const PREFIXED_ID_RE = /^[a-z][a-z-]*(?::[A-Za-z0-9%._-]+)+$/;
const ORQ_TITLE_RE = /^Orquestador\s*·\s*(.+)$/u;

/** Normaliza un ámbito para compararlo: minúsculas y espacios colapsados. */
export function normScope(scope: string): string {
  return scope.trim().toLowerCase().replace(/\s+/g, " ");
}

/** Ámbito sacado del título «Orquestador · X», o null si no sigue ese formato. */
export function titleScope(title: string): string | null {
  const m = ORQ_TITLE_RE.exec(title.trim());
  return m ? m[1].trim() : null;
}

function looksLikeId(token: string): boolean {
  if (token.length < 8 || !/\d/.test(token)) return false;
  return UUID_RE.test(token) || PREFIXED_ID_RE.test(token);
}

/** Primer token con pinta de thread id dentro de un texto. */
export function findThreadId(text: string): string | null {
  for (const raw of text.replace(/[`*_]/g, " ").split(/[\s,;()[\]]+/)) {
    const token = raw.replace(/[.:]+$/, "");
    if (looksLikeId(token)) return token;
  }
  return null;
}

function cleanScope(text: string): string {
  return text
    .replace(/[`*_]/g, "")
    .replace(/\([^)]*\)/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

/** Si el fichero tiene una sección «Mapa…», solo se mira esa; si no, el fichero entero. */
function mapSection(lines: string[]): string[] {
  const start = lines.findIndex((l) => /^#{1,6}\s.*\bmapa\b/i.test(l.trim()));
  if (start < 0) return lines;
  const level = (/^(#+)/.exec(lines[start].trim())?.[1].length ?? 2);
  const out: string[] = [];
  for (const line of lines.slice(start + 1)) {
    const h = /^(#+)\s/.exec(line.trim());
    if (h && h[1].length <= level) break;
    out.push(line);
  }
  return out;
}

/**
 * Lee el mapa ámbito → thread de general.md. Tolerante: acepta filas de tabla Markdown
 * (`| ámbito | id … |`, con columnas extra o notas entre paréntesis) y viñetas
 * (`- ámbito: id`). Ignora cabeceras, separadores y filas sin id.
 */
export function parseMap(markdown: string): MapEntry[] {
  const entries: MapEntry[] = [];
  const seen = new Set<string>();
  for (const raw of mapSection(markdown.split(/\r?\n/))) {
    const line = raw.trim();
    let scopeText = "";
    let threadId: string | null = null;
    if (line.startsWith("|")) {
      const cells = line.replace(/^\|/, "").replace(/\|$/, "").split("|").map((c) => c.trim());
      if (cells.length < 2) continue;
      scopeText = cells[0];
      for (const cell of cells.slice(1)) {
        threadId = findThreadId(cell);
        if (threadId) break;
      }
    } else {
      const m = /^[-*+]\s+(.+?)\s*(?::|→|->|—|=)\s+(.+)$/u.exec(line);
      if (!m) continue;
      scopeText = m[1];
      threadId = findThreadId(m[2]);
    }
    const scope = cleanScope(scopeText);
    if (!scope || !threadId || seen.has(threadId) || findThreadId(scope)) continue;
    seen.add(threadId);
    const supervisor = /supervisor|no orquesta/i.test(scopeText);
    entries.push({ scope: supervisor ? "supervisor" : scope, threadId, role: supervisor ? "supervisor" : "orquestador" });
  }
  return entries;
}

/** Texto corto de la programación de una tarea («cada día 21:00», «una vez»…). */
export function describeSchedule(json: string | null): string {
  if (!json) return "";
  try {
    const s = JSON.parse(json) as Record<string, unknown>;
    const time = typeof s.timeOfDay === "string" ? s.timeOfDay : "";
    switch (s.type) {
      case "fixed_time":
        return time ? `cada día ${time}` : "cada día";
      case "once":
        return "una vez";
      case "interval":
        return typeof s.everyMinutes === "number" ? `cada ${s.everyMinutes} min` : "periódica";
      case "weekly":
        return time ? `semanal ${time}` : "semanal";
      default:
        return typeof s.type === "string" ? s.type : "";
    }
  } catch {
    return "";
  }
}

export interface ScheduledRow {
  task_id: string;
  title: string;
  enabled: number;
  thread_id: string | null;
  project_id: string;
  schedule_json: string | null;
  next_run_at: string | null;
  last_run_at: string | null;
  last_run_status: string | null;
}

export function scheduledTask(row: ScheduledRow): ScheduledTask {
  return {
    id: row.task_id,
    title: maskSecrets(row.title),
    enabled: row.enabled === 1,
    threadId: row.thread_id,
    projectId: row.project_id,
    schedule: describeSchedule(row.schedule_json),
    nextRunAt: row.next_run_at,
    lastRunAt: row.last_run_at,
    lastRunStatus: row.last_run_status,
  };
}

/**
 * Fecha del fichero de estado de un orquestador. `undefined` = no se pudo mirar (no se avisa);
 * `null` = no existe.
 */
export type StateDateFn = (scope: string, role: OrgRole, titleScope: string | null) => string | null | undefined;

/**
 * Cruza los threads de T3 con el mapa. Con mapa: manda el mapa y se avisa de lo que no cuadra.
 * Sin mapa (no existe o no se entiende): orquestadores por título «Orquestador · X» y Supervisor
 * por título.
 */
export function analyzeOrg(agents: Agent[], map: MapRead, scheduled: ScheduledTask[], stateDate: StateDateFn = () => undefined): Org {
  const byId = new Map(agents.map((a) => [a.id, a]));
  const nodes: OrgNode[] = [];
  const warnings: OrgWarning[] = [];
  const used = new Set<string>();
  const stateFor = (scope: string, role: OrgRole, a: Agent) => stateDate(scope, role, titleScope(a.title));

  if (map.ok) {
    map.entries.forEach((entry, i) => {
      const a = byId.get(entry.threadId);
      if (!a) {
        warnings.push({ kind: "map_missing", threadId: null, scope: entry.scope, text: `«${entry.scope}» está en el mapa, pero su thread no existe en T3` });
        return;
      }
      if (used.has(a.id)) return;
      used.add(a.id);
      const role: OrgRole = entry.role === "supervisor" ? "supervisor" : normScope(entry.scope) === "general" ? "general" : "orquestador";
      if (a.archived) {
        warnings.push({ kind: "map_archived", threadId: a.id, scope: entry.scope, text: `«${entry.scope}» está en el mapa, pero su thread está archivado` });
      }
      const fromTitle = titleScope(a.title);
      if (role !== "supervisor") {
        if (!fromTitle) {
          warnings.push({ kind: "scope_mismatch", threadId: a.id, scope: entry.scope, text: `«${entry.scope}» no se titula «Orquestador · ${entry.scope}» (se llama «${a.title}»)` });
        } else if (normScope(fromTitle) !== normScope(entry.scope)) {
          warnings.push({ kind: "scope_mismatch", threadId: a.id, scope: entry.scope, text: `El mapa lo llama «${entry.scope}» y el título, «${fromTitle}»` });
        }
      }
      const stateUpdatedAt = stateFor(entry.scope, role, a);
      nodes.push({ threadId: a.id, scope: entry.scope, role, inMap: true, order: i, stateUpdatedAt: stateUpdatedAt ?? null });
      if (!a.archived && stateUpdatedAt === null) {
        warnings.push({ kind: "no_state_file", threadId: a.id, scope: entry.scope, text: `«${entry.scope}» no tiene fichero de estado` });
      }
    });
  } else {
    warnings.push({
      kind: "map_unreadable",
      threadId: null,
      scope: null,
      text: `No se pudo leer el mapa de orquestadores${map.error ? ` (${map.error})` : ""}: se detectan por el título`,
    });
  }

  // Lo que parece orquestador o Supervisor por su título y no está en el mapa.
  let extra = 0;
  for (const a of agents) {
    if (used.has(a.id) || a.archived || a.parentId) continue;
    const fromTitle = titleScope(a.title);
    const isSupervisor = /^supervisor$/i.test(a.title.trim());
    if (!fromTitle && !isSupervisor) continue;
    used.add(a.id);
    const scope = fromTitle ?? "supervisor";
    const role: OrgRole = isSupervisor ? "supervisor" : normScope(scope) === "general" ? "general" : "orquestador";
    if (map.ok) {
      warnings.push({ kind: "not_in_map", threadId: a.id, scope, text: `«${a.title}» no está en el mapa de general.md` });
    }
    nodes.push({ threadId: a.id, scope, role, inMap: false, order: 1000 + extra, stateUpdatedAt: stateFor(scope, role, a) ?? null });
    extra += 1;
  }

  // Ámbitos repetidos (solo lo vivo). El pin no se avisa: Pablo desfija orquestadores a propósito
  // y el panel lo enseña como dato neutro (icono de pin en la ficha).
  const byScope = new Map<string, string[]>();
  for (const node of nodes) {
    const a = byId.get(node.threadId);
    if (!a || a.archived || node.role === "supervisor") continue;
    const key = normScope(node.scope);
    byScope.set(key, [...(byScope.get(key) ?? []), a.id]);
  }
  for (const [scope, ids] of byScope) {
    if (ids.length > 1) {
      warnings.push({ kind: "duplicate_scope", threadId: ids[1], scope, text: `Hay ${ids.length} orquestadores activos para «${scope}»` });
    }
  }

  for (const a of agents) {
    if (a.orphan && !a.archived) {
      warnings.push({ kind: "orphan", threadId: a.id, scope: null, text: `«${a.title}» es hijo de un thread que ya no existe` });
    }
  }

  nodes.sort((x, y) => x.order - y.order);
  // Los ámbitos salen del mapa (texto libre de general.md): también pasan por el enmascarado.
  return {
    map: { ok: map.ok, error: maskSecrets(map.error), entries: map.entries.length },
    nodes: nodes.map((n) => ({ ...n, scope: maskSecrets(n.scope) })),
    warnings: warnings.map((w) => ({ ...w, scope: maskSecrets(w.scope), text: maskSecrets(w.text) })),
    scheduled,
    environments: [],
  };
}
