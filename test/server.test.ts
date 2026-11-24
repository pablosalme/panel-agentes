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
import { Panel } from "../src/panel.ts";
import { seed } from "./fixtures.ts";

/**
 * Servidor real (src/panel.ts) contra la BD inventada, en un puerto libre. Las peticiones van con
 * http.request para poder mandar rutas y cabeceras que fetch normalizaría.
 */
let dir = "";
let panel: Panel;
const logs: string[] = [];

interface Reply {
  status: number;
  headers: Record<string, string | string[] | undefined>;
  body: string;
}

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
    const dbPath = join(dir, "statev2.sqlite");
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
    assert.match(String(index.headers["content-security-policy"]), /default-src 'self'/);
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
    const tl = await raw("/api/timeline?thread=hijo-1&limit=1");
    assert.equal(tl.status, 200);
    const body = JSON.parse(tl.body) as { items: unknown[]; hasMore: boolean };
    assert.equal(body.items.length, 1);
    assert.equal(body.hasMore, true);
    const snap = JSON.parse((await raw("/api/snapshot")).body) as { agents: { id: string }[] };
    assert.ok(snap.agents.some((a) => a.id === "orq"));
    assert.equal((await raw("/api/today")).status, 200);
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
