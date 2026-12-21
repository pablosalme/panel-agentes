import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { it } from "node:test";
import { fileURLToPath } from "node:url";
import type { Snapshot } from "../src/data/types.ts";

it("la demo ignora las rutas de T3 y carga solo las nueve tareas simuladas", { timeout: 15_000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "demo-test-"));
  writeFileSync(join(dir, "environment-id"), "otro-entorno");
  const child = spawn(process.execPath, [fileURLToPath(new URL("../scripts/demo.ts", import.meta.url))], {
    env: { ...process.env, TMPDIR: dir, TMP: dir, TEMP: dir, T3_DB: join(dir, "no-abrir.sqlite"), T3_USERDATA: dir, PANEL_AGENTES_DIR: dir, PANEL_NOTIFY: "1" },
    stdio: ["ignore", "pipe", "inherit"],
  });
  const exit = once(child, "exit");
  const lines = createInterface({ input: child.stdout });
  try {
    const { value } = await lines[Symbol.asyncIterator]().next();
    const url = String(value).match(/http:\/\/127\.0\.0\.1:\d+\//)?.[0];
    assert.ok(url, "la demo debe arrancar en la interfaz local");
    const res = await fetch(new URL("api/snapshot", url), { signal: AbortSignal.timeout(5000) });
    assert.equal(res.status, 200);
    const snap = (await res.json()) as Snapshot;
    assert.equal(snap.source.ok, true);
    assert.equal(dirname(dirname(snap.source.dbPath)), dir);
    assert.equal(basename(snap.source.dbPath), "demo.sqlite");
    assert.equal(snap.source.environmentId, null);
    assert.equal(snap.panel?.notify.enabled, false);
    assert.equal(snap.org.map.entries, 3);
    assert.equal(snap.agents.length, 9);
    assert.ok(snap.agents.every(a => a.id.startsWith("demo:")));
    assert.equal(snap.agents.find(a => a.id === "demo:api-1")?.metrics.loop?.count, 9);
    assert.equal(snap.agents.filter(a => a.column === "error").length, 1);
    assert.equal(snap.agents.filter(a => a.column === "esperandote").length, 1);
  } finally {
    lines.close();
    child.kill("SIGTERM");
    await exit;
    const remaining = readdirSync(dir);
    rmSync(dir, { recursive: true, force: true });
    // Windows termina el proceso sin entregar la señal al manejador de Node.
    if (process.platform !== "win32") assert.deepEqual(remaining, ["environment-id"]);
  }
});
