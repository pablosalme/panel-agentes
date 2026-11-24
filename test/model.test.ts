import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  agentKind,
  buildTree,
  classifyWait,
  classifyWaits,
  cloneAgent,
  countArchived,
  DEFAULT_ESCALATE_MIN,
  deriveStatus,
  escalateMinFromEnv,
  familyOf,
  oneLine,
  pendingChildrenCount,
  rowToAgent,
  shortToolName,
  statusToColumn,
  summarizeItem,
  visibleIds,
  waitRank,
} from "../src/data/model.ts";
import type { ThreadRow } from "../src/data/types.ts";

/** Fila inventada con valores neutros; cada test cambia lo que necesita. */
function row(overrides: Partial<ThreadRow> = {}): ThreadRow {
  return {
    thread_id: "t-1",
    project_id: "p-1",
    title: "Thread de prueba",
    default_provider: "claudeAgent",
    provider_instance_id: "claudeAgent",
    created_at: "2030-01-01T10:00:00.000Z",
    updated_at: "2030-01-01T10:05:00.000Z",
    archived_at: null,
    model: "modelo-x",
    parent_thread_id: null,
    relationship: null,
    root_thread_id: "t-1",
    side_chat: null,
    creation_source: "web",
    created_by: "user",
    pinned_at: null,
    settled_override: null,
    settled_at: null,
    snoozed_until: null,
    branch: null,
    worktree_path: null,
    runtime_mode: "full-access",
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
    item_count: 3,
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
    project_title: "Proyecto inventado",
    workspace_root: "/tmp/inventado",
    ...overrides,
  };
}

describe("deriveStatus", () => {
  it("sin runs es idle", () => {
    assert.equal(deriveStatus(row()), "idle");
  });

  it("un run activo manda sobre el último presentado", () => {
    assert.equal(deriveStatus(row({ activity_status: "running", presented_status: "running", has_active_run: 1 })), "running");
    assert.equal(deriveStatus(row({ activity_status: "starting", presented_status: "completed" })), "starting");
  });

  it("usa el estado del último run cuando no hay nada activo", () => {
    assert.equal(deriveStatus(row({ presented_status: "completed" })), "completed");
    assert.equal(deriveStatus(row({ presented_status: "cancelled" })), "cancelled");
    assert.equal(deriveStatus(row({ presented_status: "queued" })), "queued");
  });

  it("un run acabado con hijos en marcha queda 'waiting'", () => {
    assert.equal(deriveStatus(row({ presented_status: "completed", bg_subagents: 2 })), "waiting");
    assert.equal(
      deriveStatus(row({ presented_status: "completed", provider_bg_tasks_json: JSON.stringify([{ kind: "subagent" }]) })),
      "waiting",
    );
  });

  it("comandos y monitores en segundo plano no retienen la finalización", () => {
    assert.equal(deriveStatus(row({ presented_status: "completed", bg_commands: 1 })), "completed");
    assert.equal(
      deriveStatus(row({ presented_status: "completed", provider_bg_tasks_json: JSON.stringify([{ kind: "monitor" }]) })),
      "completed",
    );
    assert.equal(
      deriveStatus(row({ presented_status: "completed", provider_bg_tasks_json: JSON.stringify([{ kind: "monitor", awaited: true }]) })),
      "waiting",
    );
  });

  it("un fallo se queda en failed aunque haya hijos", () => {
    assert.equal(deriveStatus(row({ presented_status: "failed", bg_subagents: 1 })), "failed");
  });

  it("subagente nativo sin runs: manda el ítem subagent del padre", () => {
    const sub = { relationship: "subagent", creation_source: "provider", parent_thread_id: "p" } as const;
    assert.equal(deriveStatus(row({ ...sub, subagent_status: "running" })), "running");
    assert.equal(deriveStatus(row({ ...sub, subagent_status: "pending" })), "starting");
    assert.equal(deriveStatus(row({ ...sub, subagent_status: "completed" })), "completed");
    assert.equal(deriveStatus(row({ ...sub, subagent_status: "failed" })), "failed");
    assert.equal(deriveStatus(row({ ...sub, subagent_status: "interrupted" })), "interrupted");
    assert.equal(deriveStatus(row({ ...sub })), "idle", "sin ítem ni runs sigue inactivo");
    assert.equal(deriveStatus(row({ ...sub, subagent_status: "running", presented_status: "completed" })), "completed", "si tiene runs, mandan los runs");
  });

  it("subagente nativo: duración, actividad y desde cuándo, del ítem", () => {
    const base = { relationship: "subagent", creation_source: "provider", parent_thread_id: "p", subagent_started_at: "2030-01-01T10:01:00.000Z", subagent_updated_at: "2030-01-01T10:09:00.000Z" };
    const live = rowToAgent(row({ ...base, subagent_status: "running" }), Date.parse("2030-01-01T10:10:00.000Z"));
    assert.equal(live.column, "trabajando");
    assert.equal(live.statusSince, "2030-01-01T10:01:00.000Z");
    assert.equal(live.activityStartedAt, "2030-01-01T10:01:00.000Z");
    assert.equal(live.lastActivityAt, "2030-01-01T10:09:00.000Z");
    assert.deepEqual([live.metrics.runs, live.metrics.firstStartedAt, live.metrics.lastCompletedAt, live.metrics.busyDoneMs], [1, "2030-01-01T10:01:00.000Z", null, 0]);
    const done = rowToAgent(row({ ...base, subagent_status: "completed", subagent_completed_at: "2030-01-01T10:04:00.000Z" }));
    assert.equal(done.column, "hecho");
    assert.equal(done.statusSince, "2030-01-01T10:04:00.000Z");
    assert.equal(done.activityStartedAt, null);
    assert.equal(done.metrics.busyDoneMs, 180_000);
  });

  it("estados desconocidos caen en idle", () => {
    assert.equal(deriveStatus(row({ presented_status: "rarísimo" })), "idle");
  });

  it("no cuenta hijos pendientes si hay un run vivo", () => {
    assert.equal(pendingChildrenCount(row({ presented_status: "running", has_active_run: 1, bg_subagents: 3 })), 0);
  });
});

describe("statusToColumn", () => {
  const cases: [Parameters<typeof statusToColumn>[0], string][] = [
    ["queued", "cola"],
    ["preparing", "cola"],
    ["starting", "cola"],
    ["running", "trabajando"],
    ["waiting", "trabajando"],
    ["idle", "pausa"],
    ["interrupted", "pausa"],
    ["rolled_back", "pausa"],
    ["completed", "hecho"],
    ["failed", "error"],
    ["cancelled", "error"],
  ];
  for (const [status, column] of cases) {
    it(`${status} → ${column}`, () => assert.equal(statusToColumn(status, false), column));
  }

  it("lo que espera a Pablo va a 'esperandote' sea cual sea el estado", () => {
    assert.equal(statusToColumn("running", true), "esperandote");
    assert.equal(statusToColumn("completed", true), "esperandote");
  });

  it("un completado pospuesto va a pausa", () => {
    assert.equal(statusToColumn("completed", false, true), "pausa");
  });
});

describe("agentKind", () => {
  it("distingue orquestador, principal, hijo y subagente", () => {
    assert.equal(agentKind({ thread_id: "a", title: "Orquestador · demo", relationship: null, creation_source: "web" }), "orquestador");
    assert.equal(agentKind({ thread_id: "a", title: "Otra cosa", relationship: null, creation_source: "web" }), "principal");
    assert.equal(
      agentKind({ thread_id: "thread:delegated-task:x", title: "Tarea", relationship: "subagent", creation_source: "mcp" }),
      "hijo",
    );
    assert.equal(agentKind({ thread_id: "thread:abc", title: "Explorar", relationship: "subagent", creation_source: "provider" }), "subagente");
  });
});

describe("rowToAgent", () => {
  it("marca la espera a Pablo y la pone en su columna", () => {
    const agent = rowToAgent(
      row({ activity_status: "running", has_active_run: 1, pending_request_kind: "user_input", pending_request_at: "2030-01-01T10:06:00.000Z" }),
    );
    assert.equal(agent.column, "esperandote");
    assert.deepEqual(agent.waitingOnUser, {
      kind: "pregunta",
      rawKind: "user_input",
      since: "2030-01-01T10:06:00.000Z",
      requestId: null,
      for: "pablo",
      reason: "",
    });
  });

  it("guarda el id de la petición o, si solo hay tarjeta, el de la tarjeta", () => {
    const req = rowToAgent(row({ pending_request_kind: "command", pending_request_at: "2030-01-01T10:06:00.000Z", pending_request_id: "req-1", waiting_card_type: "approval_request", waiting_card_id: "card-1" }));
    assert.equal(req.waitingOnUser?.requestId, "req-1");
    assert.equal(req.waitingOnUser?.kind, "aprobación de comando");
    const card = rowToAgent(row({ waiting_card_type: "secret_request", waiting_card_at: "2030-01-01T10:07:00.000Z", waiting_card_id: "card-2" }));
    assert.equal(card.waitingOnUser?.requestId, "card-2");
    assert.equal(card.waitingOnUser?.since, "2030-01-01T10:07:00.000Z");
  });

  it("resume la última herramienta en una línea", () => {
    const agent = rowToAgent(
      row({
        activity_status: "running",
        last_item_type: "dynamic_tool",
        last_item_status: "running",
        last_item_tool: "mcp__servidor__leer_cosa",
        last_item_input: JSON.stringify({ path: "/tmp/fichero-inventado.txt" }),
      }),
    );
    assert.equal(agent.now?.text, "leer_cosa: /tmp/fichero-inventado.txt");
    assert.equal(agent.now?.icon, "tool");
  });

  it("lee los PR y la actividad más reciente", () => {
    const agent = rowToAgent(
      row({
        pull_requests_json: JSON.stringify([{ number: 7, url: "https://example.invalid/pr/7", repository: "org/repo", state: "open" }]),
        last_item_updated_at: "2030-01-01T11:00:00.000Z",
      }),
    );
    assert.equal(agent.pullRequests.length, 1);
    assert.equal(agent.pullRequests[0]?.number, 7);
    assert.equal(agent.lastActivityAt, "2030-01-01T11:00:00.000Z");
  });

  it("enmascara secretos en el título y en la actividad", () => {
    const agent = rowToAgent(
      row({
        title: "Probar con sk-abcdefghijklmnopqrstuvwx",
        last_item_type: "command_execution",
        last_item_input: "curl -H 'Authorization: Bearer abcdef1234567890abcdef' https://example.invalid",
      }),
    );
    assert.ok(!agent.title.includes("abcdefghijklmnop"));
    assert.ok(!agent.now?.text.includes("abcdef1234567890"));
  });
});

describe("buildTree", () => {
  const agents = () =>
    buildTree(
      [
        row({ thread_id: "orq", title: "Orquestador · demo", presented_status: "completed", bg_subagents: 1 }),
        row({ thread_id: "h1", parent_thread_id: "orq", relationship: "subagent", creation_source: "mcp", activity_status: "running", created_at: "2030-01-01T10:01:00.000Z" }),
        row({ thread_id: "h2", parent_thread_id: "orq", relationship: "subagent", creation_source: "mcp", presented_status: "completed", created_at: "2030-01-01T10:02:00.000Z" }),
        row({ thread_id: "s1", parent_thread_id: "h1", relationship: "subagent", creation_source: "provider", activity_status: "running" }),
        row({ thread_id: "huerfano", parent_thread_id: "no-existe", relationship: "subagent", creation_source: "mcp" }),
        row({ thread_id: "suelto" }),
      ].map((r) => rowToAgent(r)),
    );

  it("enlaza padres e hijos y cuenta los activos", () => {
    const byId = new Map(agents().map((a) => [a.id, a]));
    assert.deepEqual(byId.get("orq")?.childIds, ["h1", "h2"]);
    assert.equal(byId.get("orq")?.activeChildren, 1);
    assert.equal(byId.get("orq")?.status, "waiting");
    assert.deepEqual(byId.get("h1")?.childIds, ["s1"]);
    assert.equal(byId.get("s1")?.kind, "subagente");
    assert.equal(byId.get("h1")?.kind, "hijo");
  });

  it("un hijo cuyo padre no existe queda como raíz", () => {
    const byId = new Map(agents().map((a) => [a.id, a]));
    assert.equal(byId.get("huerfano")?.parentId, null);
    assert.equal(byId.get("huerfano")?.orphan, true, "se marca como hijo suelto");
    assert.equal(byId.get("suelto")?.orphan, false, "un thread de nivel superior no es huérfano");
    assert.equal(byId.get("h1")?.orphan, false);
  });

  it("la familia incluye ancestros y descendientes, no a los hermanos ajenos", () => {
    const byId = new Map(agents().map((a) => [a.id, a]));
    assert.deepEqual([...familyOf(byId, "h1")].sort(), ["h1", "orq", "s1"]);
    assert.deepEqual([...familyOf(byId, "orq")].sort(), ["h1", "h2", "orq", "s1"]);
    assert.deepEqual([...familyOf(byId, "suelto")], ["suelto"]);
  });

  it("no se cuelga con ciclos", () => {
    const cyc = buildTree(
      [
        row({ thread_id: "a", parent_thread_id: "b", relationship: "subagent" }),
        row({ thread_id: "b", parent_thread_id: "a", relationship: "subagent" }),
      ].map((r) => rowToAgent(r)),
    );
    const byId = new Map(cyc.map((a) => [a.id, a]));
    assert.deepEqual([...familyOf(byId, "a")].sort(), ["a", "b"]);
  });
});

describe("archivados", () => {
  const arch = { archived_at: "2030-01-01T00:00:00.000Z" };
  const kid = (id: string, parent: string, extra: Partial<ThreadRow> = {}) => rowToAgent(row({ thread_id: id, parent_thread_id: parent, relationship: "subagent", creation_source: "mcp", ...extra }));
  const tree = () =>
    buildTree([
      rowToAgent(row({ thread_id: "orq", title: "Orquestador · a" })),
      kid("h-vivo", "orq"),
      kid("h-arch", "orq", arch),
      kid("n-arch", "h-vivo", arch),
      kid("n-vivo-bajo-arch", "h-arch"),
      rowToAgent(row({ thread_id: "otro-orq", title: "Orquestador · b", parent_thread_id: "orq", relationship: "subagent" })),
      kid("de-otro", "otro-orq", arch),
      rowToAgent(row({ thread_id: "suelto-arch", ...arch })),
    ]);

  it("countArchived: hijos directos y descendientes sin cruzar a otro orquestador", () => {
    const agents = countArchived(tree(), new Set(["orq", "otro-orq"]));
    const by = new Map(agents.map((a) => [a.id, a]));
    assert.equal(by.get("orq")?.archivedKids, 1);
    assert.equal(by.get("orq")?.archivedBelow, 2, "h-arch y n-arch; no el de otro orquestador");
    assert.equal(by.get("otro-orq")?.archivedBelow, 1);
    assert.equal(by.get("h-vivo")?.archivedKids, 1);
  });

  it("visibleIds: los vivos y sus antepasados archivados, nada más", () => {
    const ids = visibleIds(tree());
    assert.deepEqual([...ids].sort(), ["h-arch", "h-vivo", "n-vivo-bajo-arch", "orq", "otro-orq"]);
  });

  it("cloneAgent: lo que cambia un recálculo no toca la copia en caché", () => {
    const base = rowToAgent(row({ thread_id: "x", parent_thread_id: "no-existe", relationship: "subagent", pending_request_kind: "user_input", pending_request_at: "2030-01-01T10:00:00.000Z" }));
    const copy = cloneAgent(base);
    buildTree([copy]);
    classifyWaits([copy], new Set());
    copy.metrics.runs = 9;
    assert.equal(base.parentId, "no-existe");
    assert.equal(base.metrics.runs, 0);
    assert.equal(copy.orphan, true);
    assert.equal(base.waitingOnUser?.reason, "");
  });
});

describe("resúmenes", () => {
  it("oneLine colapsa espacios y recorta", () => {
    assert.equal(oneLine("  hola\n\n  mundo  "), "hola mundo");
    assert.equal(oneLine("x".repeat(20), 10), `${"x".repeat(9)}…`);
  });

  it("oneLine quita el Markdown", () => {
    assert.equal(oneLine("**[Orquestador · x]** 1 en curso: [enlace](https://example.invalid) y `código`\n- punto"), "[Orquestador · x] 1 en curso: enlace y código punto");
  });

  it("shortToolName quita el prefijo mcp", () => {
    assert.equal(shortToolName("mcp__t3-code__t3_thread_list"), "t3_thread_list");
    assert.equal(shortToolName("Read"), "Read");
  });

  it("summarizeItem pone etiquetas legibles", () => {
    assert.deepEqual(summarizeItem({ type: "reasoning", status: "running", title: "Thinking", tool: null, input: null, text: "Pienso en algo" }), {
      icon: "brain",
      label: "Pensando",
      text: "Pienso en algo",
    });
    assert.equal(summarizeItem({ type: "command_execution", status: "running", title: null, tool: null, input: "ls -la", text: null }).text, "ls -la");
  });
});

describe("¿A quién espera? (classifyWait)", () => {
  const hijo = { kind: "hijo" as const, parentId: "orq", orphan: false };
  const raiz = { kind: "principal" as const, parentId: null, orphan: false };

  it("la pregunta de un hijo la contesta su orquestador", () => {
    assert.equal(classifyWait("user_input", hijo, false).for, "orquestador");
    assert.equal(classifyWait("user_input_request", { ...hijo, kind: "subagente" as const }, false).for, "orquestador");
  });

  it("aprobaciones de herramientas, secretos y enlaces son siempre de Pablo, también en un hijo", () => {
    for (const kind of ["approval", "approval_request", "command", "file_change", "secret_request", "link_request"]) {
      assert.equal(classifyWait(kind, hijo, false).for, "pablo", kind);
    }
    assert.match(classifyWait("command", hijo, false).reason, /solo la puedes dar tú/);
  });

  it("lo de un thread de nivel superior, un orquestador o un hijo huérfano es de Pablo", () => {
    assert.equal(classifyWait("user_input", raiz, false).for, "pablo");
    assert.equal(classifyWait("user_input", { ...raiz, kind: "orquestador" as const }, false).for, "pablo");
    assert.equal(classifyWait("user_input", hijo, true).for, "pablo", "orquestador por el mapa aunque cuelgue de otro");
    const huerfano = classifyWait("user_input", { kind: "hijo", parentId: null, orphan: true }, false);
    assert.equal(huerfano.for, "pablo");
    assert.match(huerfano.reason, /padre ya no existe/);
  });

  it("un tipo desconocido avisa a Pablo por si acaso", () => {
    assert.equal(classifyWait("algo_nuevo", hijo, false).for, "pablo");
  });

  it("classifyWaits usa padres reales y los orquestadores del mapa", () => {
    const agents = buildTree([
      rowToAgent(row({ thread_id: "orq", title: "Orquestador · x" })),
      rowToAgent(row({ thread_id: "h1", parent_thread_id: "orq", relationship: "subagent", creation_source: "mcp", pending_request_kind: "user_input", pending_request_at: "2030-01-01T10:06:00.000Z" })),
      rowToAgent(row({ thread_id: "h2", parent_thread_id: "no-existe", relationship: "subagent", creation_source: "mcp", pending_request_kind: "user_input", pending_request_at: "2030-01-01T10:06:00.000Z" })),
      rowToAgent(row({ thread_id: "mapa", title: "Sin título de orquestador", pending_request_kind: "user_input", pending_request_at: "2030-01-01T10:06:00.000Z" })),
    ]);
    classifyWaits(agents, new Set(["orq", "mapa"]));
    const by = new Map(agents.map((a) => [a.id, a.waitingOnUser?.for]));
    assert.equal(by.get("h1"), "orquestador");
    assert.equal(by.get("h2"), "pablo");
    assert.equal(by.get("mapa"), "pablo");
    assert.equal(agents.find((a) => a.id === "h1")?.column, "esperandote", "sigue en la columna de esperas");
  });

  it("escala a Pablo si el padre está archivado o le espera a él", () => {
    assert.equal(classifyWait("user_input", hijo, false, { parent: { archived: true, waitingOnUser: null } }).for, "pablo");
    assert.match(classifyWait("user_input", hijo, false, { parent: { archived: true, waitingOnUser: null } }).reason, /archivado/);
    const parado = { archived: false, waitingOnUser: { kind: "aprobación", rawKind: "approval", since: "", requestId: null, for: "pablo" as const, reason: "" } };
    assert.equal(classifyWait("user_input", hijo, false, { parent: parado }).for, "pablo");
    const esperaOrq = { ...parado, waitingOnUser: { ...parado.waitingOnUser, for: "orquestador" as const } };
    assert.equal(classifyWait("user_input", hijo, false, { parent: esperaOrq }).for, "orquestador", "si el padre espera a su propio orquestador, no");
  });

  it("escala a Pablo una pregunta sin contestar pasado el límite", () => {
    const ctx = { parent: { archived: false, waitingOnUser: null }, escalateAfterMs: 10 * 60_000 };
    assert.equal(classifyWait("user_input", hijo, false, { ...ctx, waitedMs: 9 * 60_000 }).for, "orquestador");
    const tarde = classifyWait("user_input", hijo, false, { ...ctx, waitedMs: 10 * 60_000 });
    assert.equal(tarde.for, "pablo");
    assert.match(tarde.reason, /10 min/);
  });

  it("classifyWaits: padre archivado, padre que te espera, minutos y PANEL_ESCALATE_MIN", () => {
    const now = Date.parse("2030-01-01T10:20:00.000Z");
    const ask = (id: string, parent: string, at: string, extra: Partial<ThreadRow> = {}) =>
      rowToAgent(row({ thread_id: id, parent_thread_id: parent, relationship: "subagent", creation_source: "mcp", pending_request_kind: "user_input", pending_request_id: `q-${id}`, pending_request_at: at, ...extra }), now);
    const agents = buildTree([
      rowToAgent(row({ thread_id: "orq", title: "Orquestador · x", pending_request_kind: "approval", pending_request_at: "2030-01-01T10:15:00.000Z" }), now),
      rowToAgent(row({ thread_id: "orq2", title: "Orquestador · y" }), now),
      rowToAgent(row({ thread_id: "arch", title: "Hijo archivado", archived_at: "2030-01-01T10:00:00.000Z", parent_thread_id: "orq2", relationship: "subagent", creation_source: "mcp" }), now),
      ask("bajo-parado", "orq", "2030-01-01T10:18:00.000Z"),
      ask("bajo-archivado", "arch", "2030-01-01T10:18:00.000Z"),
      ask("reciente", "orq2", "2030-01-01T10:15:00.000Z"),
      ask("vieja", "orq2", "2030-01-01T10:05:00.000Z"),
    ]);
    classifyWaits(agents, new Set(["orq", "orq2"]), { nowMs: now });
    const by = new Map(agents.map((a) => [a.id, a.waitingOnUser?.for]));
    assert.equal(by.get("bajo-parado"), "pablo", "su orquestador está parado esperando a Pablo");
    assert.equal(by.get("bajo-archivado"), "pablo", "su padre está archivado");
    assert.equal(by.get("reciente"), "orquestador", "5 min: sigue siendo de su orquestador");
    assert.equal(by.get("vieja"), "pablo", "15 min sin contestar (límite por defecto: 10)");
    classifyWaits(agents, new Set(["orq", "orq2"]), { nowMs: now, escalateMin: 20 });
    assert.equal(agents.find((a) => a.id === "vieja")?.waitingOnUser?.for, "orquestador", "con PANEL_ESCALATE_MIN=20, todavía no");
  });

  it("PANEL_ESCALATE_MIN: entre 1 y 1440; si no, 10", () => {
    assert.equal(escalateMinFromEnv({}), DEFAULT_ESCALATE_MIN);
    assert.equal(escalateMinFromEnv({ PANEL_ESCALATE_MIN: "30" }), 30);
    assert.equal(escalateMinFromEnv({ PANEL_ESCALATE_MIN: "0" }), 10);
    assert.equal(escalateMinFromEnv({ PANEL_ESCALATE_MIN: "abc" }), 10);
  });

  it("rawKind y los PRs también salen enmascarados", () => {
    const a = rowToAgent(
      row({
        pending_request_kind: "raro sk-ant-abcdefghijklmnopqrst",
        pending_request_at: "2030-01-01T10:06:00.000Z",
        pull_requests_json: JSON.stringify([{ number: 7, url: "https://usuario:clavefalsa@example.invalid/pr/7", repository: "org/repo ghp_ABCDEFGHIJKLMNOPQRSTUVWX", state: "open" }]),
      }),
    );
    assert.ok(!JSON.stringify(a).includes("abcdefghijklmnop"));
    assert.ok(!JSON.stringify(a).includes("clavefalsa"));
    assert.ok(!JSON.stringify(a).includes("ABCDEFGHIJKLMNOP"));
    assert.equal(a.pullRequests[0].number, 7);
    assert.equal(a.waitingOnUser?.for, "pablo", "un tipo desconocido sigue siendo de Pablo");
  });

  it("con varias peticiones manda la más restrictiva: aprobación o secreto antes que pregunta", () => {
    assert.ok(waitRank("approval") < waitRank("user_input"));
    assert.ok(waitRank("secret_request") < waitRank("user_input_request"));
    const both = rowToAgent(
      row({ parent_thread_id: "orq", relationship: "subagent", creation_source: "mcp", pending_request_kind: "user_input", pending_request_at: "2030-01-01T10:06:00.000Z", pending_request_id: "q1", waiting_card_type: "secret_request", waiting_card_at: "2030-01-01T10:01:00.000Z", waiting_card_id: "c1" }),
    );
    assert.equal(both.waitingOnUser?.rawKind, "secret_request");
    assert.equal(both.waitingOnUser?.requestId, "c1");
    const tie = rowToAgent(row({ pending_request_kind: "approval", pending_request_id: "q2", pending_request_at: "2030-01-01T10:06:00.000Z", waiting_card_type: "approval_request", waiting_card_id: "c2", waiting_card_at: "2030-01-01T10:07:00.000Z" }));
    assert.equal(tie.waitingOnUser?.requestId, "q2", "a igualdad, la petición de T3");
  });
});
