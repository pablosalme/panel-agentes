import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { after, before, describe, it } from "node:test";
import { T3Source } from "../src/data/source.ts";
import { Notifier } from "../src/notify.ts";
import { Panel, type SseResponse } from "../src/panel.ts";
import { seed } from "./fixtures.ts";

/**
 * Servidor real (src/panel.ts) contra la BD inventada, en un puerto libre. Las peticiones van con
 * http.request para poder mandar rutas y cabeceras que fetch normalizaría.
 */
let dir = "";
let dbPath = "";
let panel: Panel;
const logs: string[] = [];

interface Reply {
  status: number;
  headers: Record<string, string | string[] | undefined>;
  body: string;
}

/** Abre /api/events y junta los sucesos SSE que lleguen. */
function sse(path: string): { events: { event: string; data: unknown }[]; close: () => void; ready: Promise<void> } {
  const events: { event: string; data: unknown }[] = [];
  let buffer = "";
  let close = () => {};
  const ready = new Promise<void>((resolve, reject) => {
    const req = request({ host: "127.0.0.1", port: panel.port, path, headers: { host: `127.0.0.1:${panel.port}` } }, (res) => {
      res.setEncoding("utf8");
      res.on("data", (chunk: string) => {
        buffer += chunk;
        let i = buffer.indexOf("\n\n");
        while (i >= 0) {
          const block = buffer.slice(0, i);
          buffer = buffer.slice(i + 2);
          const event = /^event: (.+)$/m.exec(block)?.[1];
          const data = /^data: (.+)$/m.exec(block)?.[1];
          if (event && data) events.push({ event, data: JSON.parse(data) });
          if (event === "snapshot") resolve();
          i = buffer.indexOf("\n\n");
        }
      });
    });
    req.on("error", reject);
    req.end();
    close = () => req.destroy();
  });
  return { events, close: () => close(), ready };
}

const tick = () => new Promise((r) => setTimeout(r, 50));

function raw(path: string, opts: { method?: string; host?: string } = {}): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const req = request(
      { host: "127.0.0.1", port: panel.port, path, method: opts.method ?? "GET", headers: { host: opts.host ?? `127.0.0.1:${panel.port}` } },
      (res) => {
        let body = "";
        res.setEncoding("utf8");
        res.on("data", (c: string) => {
          body += c;
        });
        res.on("end", () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body }));
      },
    );
    req.on("error", reject);
    req.end();
  });
}

describe("servidor HTTP (BD inventada)", () => {
  const rejections: unknown[] = [];
  const onRejection = (reason: unknown) => rejections.push(reason);

  before(async () => {
    dir = mkdtempSync(join(tmpdir(), "panel-agentes-server-"));
    dbPath = join(dir, "statev2.sqlite");
    const writer = new DatabaseSync(dbPath);
    writer.exec("PRAGMA journal_mode = WAL;");
    seed(writer);
    writer.close();
    process.env.T3_DB = dbPath;
    process.on("unhandledRejection", onRejection);
    panel = new Panel({
      source: new T3Source(dir, join(dir, "agentes")),
      publicDir: fileURLToPath(new URL("../public/", import.meta.url)),
      notifier: new Notifier(null),
      notifyConfig: { enabled: false, reason: "desactivadas en los tests" },
      log: (level, message) => logs.push(`${level} ${message}`),
    });
    await panel.listen(0);
  });

  after(async () => {
    await panel.close();
    process.off("unhandledRejection", onRejection);
    delete process.env.T3_DB;
    rmSync(dir, { recursive: true, force: true });
  });

  it("sirve el panel y sus estáticos con las cabeceras de seguridad", async () => {
    const index = await raw("/");
    assert.equal(index.status, 200);
    assert.match(String(index.headers["content-type"]), /text\/html/);
    const csp = String(index.headers["content-security-policy"]);
    assert.match(csp, /default-src 'self'/);
    assert.ok(!csp.includes("unsafe-inline"), "sin 'unsafe-inline'");
    assert.ok(!csp.includes("data:"), "sin data:");
    assert.equal(index.headers["cross-origin-resource-policy"], "same-origin");
    assert.equal(index.headers["x-content-type-options"], "nosniff");
    const js = await raw("/app.js");
    assert.equal(js.status, 200);
    assert.match(String(js.headers["content-type"]), /javascript/);
    assert.equal((await raw("/no-existe.css")).status, 404);
    assert.equal((await raw("/..%2f..%2fpackage.json")).status, 403, "no sale de public/");
  });

  it("rechaza un Host ajeno (DNS rebinding) con 421", async () => {
    const r = await raw("/api/health", { host: "evil.example:4517" });
    assert.equal(r.status, 421);
    assert.equal((await raw("/api/health", { host: `localhost:${panel.port}` })).status, 200);
  });

  it("solo acepta GET y HEAD (405)", async () => {
    const r = await raw("/api/health", { method: "POST" });
    assert.equal(r.status, 405);
    assert.equal(r.headers.allow, "GET, HEAD");
    assert.equal((await raw("/api/health", { method: "DELETE" })).status, 405);
    assert.equal((await raw("/api/health", { method: "HEAD" })).status, 200);
  });

  it("rutas mal formadas: 400 y el proceso sigue vivo", async () => {
    assert.equal((await raw("/%")).status, 400, "decodeURIComponent('%') ya no rechaza una promesa suelta");
    assert.equal((await raw("//")).status, 400, "new URL('//') ya no lanza dentro del listener");
    assert.equal((await raw("/%E0%A4%A")).status, 400);
    await new Promise((r) => setImmediate(r));
    assert.deepEqual(rejections, [], "sin promesas rechazadas sin capturar");
    const health = await raw("/api/health");
    assert.equal(health.status, 200, "sigue atendiendo");
    assert.equal(JSON.parse(health.body).ok, true);
  });

  it("parámetros de la API", async () => {
    assert.equal((await raw("/api/timeline")).status, 400, "falta thread");
    for (const bad of ["limit=abc", "limit=1.5", "limit=0", "limit=500", "before=-1", "before=1e3", "before=abc"]) {
      const r = await raw(`/api/timeline?thread=hijo-1&${bad}`);
      assert.equal(r.status, 400, bad);
    }
    assert.equal(panel.current.source.ok, true, "un error de parámetros no toca la fuente");
    assert.equal(panel.source.isOpen, false);
    const tl = await raw("/api/timeline?thread=hijo-1&limit=1");
    assert.equal(tl.status, 200);
    const body = JSON.parse(tl.body) as { items: unknown[]; hasMore: boolean };
    assert.equal(body.items.length, 1);
    assert.equal(body.hasMore, true);
    const snap = JSON.parse((await raw("/api/snapshot")).body) as { agents: { id: string }[] };
    assert.ok(snap.agents.some((a) => a.id === "orq"));
    assert.equal((await raw("/api/today")).status, 200);
  });

  it("los archivados solo van a quien los pide; los contadores, siempre", async () => {
    const base = JSON.parse((await raw("/api/snapshot")).body) as { agents: { id: string }[]; archivedTotal: number };
    assert.ok(!base.agents.some((a) => a.id === "viejo"), "sin «Ver archivados» no llegan");
    assert.equal(base.archivedTotal, 1);
    const full = JSON.parse((await raw("/api/snapshot?archived=1")).body) as { agents: { id: string }[] };
    assert.ok(full.agents.some((a) => a.id === "viejo"));
    const one = JSON.parse((await raw("/api/agents?ids=viejo,orq,no-existe")).body) as { agents: { id: string }[] };
    assert.deepEqual(one.agents.map((a) => a.id).sort(), ["orq", "viejo"], "el detalle de uno se pide aparte");
    assert.equal((await raw("/api/agents")).status, 400);
  });

  it("SSE: al archivar un thread, quien no ve archivados lo pierde y quien sí, lo actualiza", async () => {
    const a = sse("/api/events");
    const b = sse("/api/events?archived=1");
    await Promise.all([a.ready, b.ready]);
    const snapA = a.events[0].data as { agents: { id: string }[] };
    assert.ok(!snapA.agents.some((x) => x.id === "viejo"));
    const w = new DatabaseSync(dbPath);
    try {
      w.prepare("UPDATE orchestration_v2_projection_threads SET archived_at = ?, updated_at = ? WHERE thread_id = 'roto'").run("2030-05-01T09:00:00.000Z", "2030-05-01T09:30:00.000Z");
      panel.rebuild();
      await tick();
      const patchA = a.events.find((e) => e.event === "patch")?.data as { removes: string[]; upserts: { id: string }[]; archivedTotal?: number };
      const patchB = b.events.find((e) => e.event === "patch")?.data as { removes: string[]; upserts: { id: string; archived: boolean }[]; archivedTotal?: number };
      assert.deepEqual(patchA.removes, ["roto"]);
      assert.equal(patchA.archivedTotal, 2);
      assert.deepEqual(patchB.removes, []);
      assert.equal(patchB.upserts.find((x) => x.id === "roto")?.archived, true);
    } finally {
      w.prepare("UPDATE orchestration_v2_projection_threads SET archived_at = NULL WHERE thread_id = 'roto'").run();
      w.close();
      a.close();
      b.close();
    }
  });

  it("SSE: un cliente lento no acumula cambios; al drenar recibe un snapshot y si no drena se cierra", () => {
    const writes: string[] = [];
    let full = false;
    let drain: (() => void) | null = null;
    let destroyed = false;
    const fake = {
      write: (text: string) => {
        writes.push(text);
        return !full;
      },
      once: (event: string, cb: () => void) => {
        if (event === "drain") drain = cb;
        return fake;
      },
      on: () => fake,
      end: () => fake,
      destroy: () => {
        destroyed = true;
        return fake;
      },
    } as unknown as SseResponse;
    panel.addClient(fake, false);
    assert.match(writes[1], /^event: snapshot/);
    full = true;
    panel.rebuild(); // este write devuelve false: el cliente queda atascado
    const stalledAt = writes.length;
    panel.rebuild();
    panel.rebuild();
    assert.equal(writes.length, stalledAt, "atascado: no se le manda nada más");
    full = false;
    (drain as unknown as () => void)();
    assert.match(writes[writes.length - 1], /^event: snapshot/, "al drenar, un snapshot completo");
    panel.rebuild();
    assert.match(writes[writes.length - 1], /^event: (tick|patch)/, "y sigue recibiendo");
    // Un cliente que no drena se cierra (con slowClientMs 0, en el siguiente envío).
    const slow = new Panel({
      source: panel.source,
      publicDir: fileURLToPath(new URL("../public/", import.meta.url)),
      notifier: new Notifier(null),
      notifyConfig: { enabled: false, reason: "" },
      log: () => {},
      slowClientMs: 0,
    });
    full = true;
    slow.addClient(fake, false);
    slow.rebuild();
    assert.equal(destroyed, true);
    assert.equal(slow.clientCount, 0);
  });

  it("SSE: el informe del esquema solo viaja cuando cambia", () => {
    const writes: string[] = [];
    const fake = { write: (t: string) => writes.push(t) > 0, once: () => fake, on: () => fake, end: () => fake, destroy: () => fake } as unknown as SseResponse;
    panel.addClient(fake, false);
    assert.match(writes[1], /"schema":\{/, "el snapshot inicial lo lleva");
    panel.rebuild();
    const last = JSON.parse(writes[writes.length - 1].split("data: ")[1]) as { source: Record<string, unknown> };
    assert.equal("schema" in last.source, false, "sin cambios, el tick no lo repite");
  });

  it("un fallo al recalcular se registra y no se propaga", () => {
    const original = panel.source.snapshot;
    panel.source.snapshot = () => {
      throw new Error("fallo inventado");
    };
    try {
      assert.doesNotThrow(() => panel.poll());
      assert.ok(logs.some((l) => l.includes("fallo inventado")));
    } finally {
      panel.source.snapshot = original;
    }
  });
});
