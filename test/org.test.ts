import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { buildTree, rowToAgent } from "../src/data/model.ts";
import { analyzeOrg, describeSchedule, findThreadId, parseMap, titleScope } from "../src/data/org.ts";
import type { Agent, MapRead, ThreadRow } from "../src/data/types.ts";

/** Ids y textos inventados; ninguno es real. */
const ID = {
  general: "aaaaaaaa-0000-4000-8000-000000000001",
  web: "mcp:launch:00000000000000000000000000000000000000000000000000000000000000a2",
  blog: "mcp:00000000-0000-4000-8000-0000000000b3",
  sup: "mcp:launch:00000000000000000000000000000000000000000000000000000000000000c4",
  viejo: "import:claudeAgent:00000000-0000-4000-8000-0000000000d5",
};

const MAPA = `# Orquestador · general

Thread: ${ID.general} (sin proyecto)

## Mapa de orquestadores (2030-01-01)

| Ámbito | Thread id | Notas |
|---|---|---|
| general | ${ID.general} | |
| marca/web | \`${ID.web}\` (worktree t3/rama-1; tiene tarea programada) | |
| marca/blog | ${ID.blog} (alta 2030-01-02) | |
| supervisor (no orquesta) | ${ID.sup} (alta 2030-01-03) | |
| fila sin id | pendiente | |

## Archivados

- ${ID.viejo} (Orquestador · marca/viejo): retirado.

| otra tabla | ${ID.viejo} |
`;

function agent(id: string, title: string, extra: Partial<ThreadRow> = {}): Agent {
  return rowToAgent({
    thread_id: id,
    project_id: "p",
    title,
    default_provider: "claudeAgent",
    provider_instance_id: null,
    created_at: "2030-01-01T00:00:00.000Z",
    updated_at: "2030-01-01T00:00:00.000Z",
    archived_at: null,
    model: null,
    parent_thread_id: null,
    relationship: null,
    root_thread_id: null,
    side_chat: null,
    creation_source: "web",
    created_by: "user",
    pinned_at: "2030-01-01T00:00:00.000Z",
    settled_override: null,
    settled_at: null,
    snoozed_until: null,
    branch: null,
    worktree_path: null,
    runtime_mode: null,
    active_provider_thread_id: null,
    activity_status: null,
    activity_started_at: null,
    presented_status: null,
    presented_requested_at: null,
    presented_started_at: null,
    presented_completed_at: null,
    has_active_run: 0,
    pending_request_kind: null,
    pending_request_at: null,
    pending_request_id: null,
    waiting_card_type: null,
    waiting_card_at: null,
    waiting_card_id: null,
    bg_subagents: 0,
    bg_tools: 0,
    bg_commands: 0,
    provider_bg_tasks_json: null,
    item_count: 0,
    last_item_type: null,
    last_item_status: null,
    last_item_title: null,
    last_item_tool: null,
    last_item_input: null,
    last_item_text: null,
    last_item_updated_at: null,
    subagent_status: null,
    subagent_started_at: null,
    subagent_completed_at: null,
    subagent_updated_at: null,
    last_error_message: null,
    pull_requests_json: null,
    project_title: "Proyecto",
    workspace_root: null,
    ...extra,
  });
}

const mapRead = (text: string): MapRead => {
  const entries = parseMap(text);
  return { ok: entries.length > 0, path: "/inventado/general.md", error: entries.length ? null : "vacío", entries };
};

describe("parseMap", () => {
  it("lee la tabla del mapa con notas, columnas extra y el Supervisor", () => {
    assert.deepEqual(parseMap(MAPA), [
      { scope: "general", threadId: ID.general, role: "orquestador" },
      { scope: "marca/web", threadId: ID.web, role: "orquestador" },
      { scope: "marca/blog", threadId: ID.blog, role: "orquestador" },
      { scope: "supervisor", threadId: ID.sup, role: "supervisor" },
    ]);
  });

  it("solo mira la sección del mapa si existe", () => {
    assert.ok(!parseMap(MAPA).some((e) => e.threadId === ID.viejo));
  });

  it("acepta viñetas y ficheros sin sección «Mapa»", () => {
    const text = `- general: ${ID.general}\n- marca/web → \`${ID.web}\`\n* texto sin id: nada\n`;
    assert.deepEqual(
      parseMap(text).map((e) => [e.scope, e.threadId]),
      [
        ["general", ID.general],
        ["marca/web", ID.web],
      ],
    );
  });

  it("con un formato que no entiende devuelve una lista vacía", () => {
    assert.deepEqual(parseMap("Nada de tablas aquí.\n\n| a | b |\n|---|---|\n| x | y |"), []);
    assert.deepEqual(parseMap(""), []);
  });
});

describe("piezas", () => {
  it("findThreadId reconoce ids de T3 y no rutas ni ramas", () => {
    assert.equal(findThreadId(`(${ID.general})`), ID.general);
    assert.equal(findThreadId(`id: \`${ID.web}\`;`), ID.web);
    assert.equal(findThreadId("worktree t3/rama-1 y 2030-01-02"), null);
    assert.equal(findThreadId("Thread id"), null);
  });

  it("titleScope saca el ámbito del título", () => {
    assert.equal(titleScope("Orquestador · marca/web"), "marca/web");
    assert.equal(titleScope("  Orquestador·lab "), "lab");
    assert.equal(titleScope("Supervisor"), null);
  });

  it("describeSchedule", () => {
    assert.equal(describeSchedule('{"type":"fixed_time","timeOfDay":"21:00"}'), "cada día 21:00");
    assert.equal(describeSchedule('{"type":"once","runAt":"2030-01-01T09:00:00Z"}'), "una vez");
    assert.equal(describeSchedule("no es json"), "");
  });
});

describe("analyzeOrg", () => {
  const base = () =>
    buildTree([
      agent(ID.general, "Orquestador · general"),
      agent(ID.web, "Orquestador · marca/web", { pinned_at: null }),
      agent(ID.blog, "Orquestador · blog"),
      agent(ID.sup, "Supervisor", { pinned_at: null }),
      agent("t-suelto", "Orquestador · nuevo"),
      agent("t-hijo", "Hijo", { parent_thread_id: ID.web, relationship: "subagent", creation_source: "mcp" }),
      agent("t-huerfano", "Hijo perdido", { parent_thread_id: "no-existe", relationship: "subagent", creation_source: "mcp" }),
      agent("t-arch", "Orquestador · retirado", { archived_at: "2030-01-01T00:00:00.000Z", pinned_at: null }),
    ]);

  it("con mapa: roles, orden del mapa y avisos de lo que no cuadra", () => {
    const org = analyzeOrg(base(), mapRead(MAPA), [], (scope) => (scope === "marca/blog" ? null : "2030-01-01T00:00:00.000Z"));
    assert.deepEqual(
      org.nodes.map((n) => [n.scope, n.role, n.inMap]),
      [
        ["general", "general", true],
        ["marca/web", "orquestador", true],
        ["marca/blog", "orquestador", true],
        ["supervisor", "supervisor", true],
        ["nuevo", "orquestador", false],
      ],
    );
    const byKind = (k: string) => org.warnings.filter((w) => w.kind === k).map((w) => w.threadId);
    assert.deepEqual(byKind("not_pinned"), [], "estar sin fijar no es un aviso de configuración");
    assert.deepEqual(byKind("scope_mismatch"), [ID.blog]);
    assert.deepEqual(byKind("not_in_map"), ["t-suelto"], "lo archivado no se avisa");
    assert.deepEqual(byKind("no_state_file"), [ID.blog]);
    assert.deepEqual(byKind("orphan"), ["t-huerfano"]);
  });

  it("avisa de ids del mapa que no existen o están archivados, y de ámbitos repetidos", () => {
    const agents = buildTree([
      agent(ID.general, "Orquestador · general"),
      agent(ID.web, "Orquestador · marca/web", { archived_at: "2030-01-01T00:00:00.000Z" }),
      agent("t-dup", "Orquestador · general"),
    ]);
    const org = analyzeOrg(agents, mapRead(MAPA), []);
    const kinds = org.warnings.map((w) => `${w.kind}:${w.scope}`);
    assert.ok(kinds.includes("map_archived:marca/web"));
    assert.ok(kinds.includes("map_missing:marca/blog"));
    assert.ok(kinds.includes("map_missing:supervisor"));
    assert.ok(kinds.includes("duplicate_scope:general"));
    assert.ok(!org.warnings.some((w) => w.kind === "no_state_file"), "sin poder mirar ficheros no se avisa");
  });

  it("sin mapa: detecta por el título y avisa de que no lo pudo leer", () => {
    const org = analyzeOrg(base(), { ok: false, path: "/x", error: "no existe", entries: [] }, []);
    assert.equal(org.map.ok, false);
    assert.equal(org.warnings[0].kind, "map_unreadable");
    assert.deepEqual(
      org.nodes.map((n) => [n.threadId, n.role]),
      [
        [ID.general, "general"],
        [ID.web, "orquestador"],
        [ID.blog, "orquestador"],
        [ID.sup, "supervisor"],
        ["t-suelto", "orquestador"],
      ],
    );
    assert.ok(!org.warnings.some((w) => w.kind === "not_in_map"), "sin mapa no tiene sentido avisar de que falta en él");
  });

  it("un orquestador desfijado no genera avisos y conserva el dato del pin", () => {
    const agents = buildTree([agent(ID.general, "Orquestador · general", { pinned_at: null }), agent(ID.web, "Orquestador · marca/web")]);
    const org = analyzeOrg(agents, mapRead(MAPA), [], () => "2030-01-01T00:00:00.000Z");
    assert.ok(!org.warnings.some((w) => w.threadId === ID.general), "sin avisos para el desfijado");
    assert.equal(agents.find((a) => a.id === ID.general)?.pinned, false);
    assert.equal(agents.find((a) => a.id === ID.web)?.pinned, true);
  });

  it("los ámbitos del mapa y los textos de los avisos pasan por el enmascarado", () => {
    const agents = buildTree([agent(ID.web, "Orquestador · web")]);
    const map = mapRead(`## Mapa\n\n| Ámbito | Thread |\n|---|---|\n| web token=abc123secreto | ${ID.web} |\n`);
    const org = analyzeOrg(agents, map, []);
    const json = JSON.stringify(org);
    assert.ok(!json.includes("abc123secreto"), json);
    assert.match(org.nodes[0].scope, /token=•••/);
  });
});
