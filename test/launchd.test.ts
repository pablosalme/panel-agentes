import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildPlist, pickNode, portFromPlist, serviceEnv } from "../scripts/launchd.ts";
import { rotateLog } from "../src/logfile.ts";

describe("servicio de launchd", () => {
  const plist = buildPlist({
    label: "com.ejemplo.panel",
    node: "/opt/ejemplo/bin/node",
    server: "/ruta/con <raro> & 'comillas'/src/server.ts",
    cwd: "/ruta/repo",
    log: "/ruta/logs/panel.log",
    env: { PANEL_NOTIFY: "0" },
  });

  it("arranca al iniciar sesión y solo se relanza si se cae con error, como mucho cada 30 s", () => {
    assert.match(plist, /<key>RunAtLoad<\/key>\s*<true\/>/);
    assert.match(plist, /<key>KeepAlive<\/key>\s*<dict>\s*<key>SuccessfulExit<\/key>\s*<false\/>\s*<\/dict>/, "salir con 0 (puerto ocupado) no provoca un bucle");
    assert.match(plist, /<key>ThrottleInterval<\/key>\s*<integer>30<\/integer>/);
    assert.match(plist, /<key>PANEL_SERVICE<\/key>\s*<string>1<\/string>/);
    assert.match(plist, /<key>PANEL_LOG<\/key>\s*<string>\/ruta\/logs\/panel\.log<\/string>/);
    assert.match(plist, /<key>Label<\/key>\s*<string>com\.ejemplo\.panel<\/string>/);
    assert.match(plist, /<key>StandardOutPath<\/key>\s*<string>\/ruta\/logs\/panel\.log<\/string>/);
    assert.match(plist, /<key>PANEL_NOTIFY<\/key>\s*<string>0<\/string>/);
  });

  it("usa la ruta absoluta de node y escapa el XML", () => {
    assert.match(plist, /<array>\s*<string>\/opt\/ejemplo\/bin\/node<\/string>/);
    assert.ok(plist.includes("/ruta/con &lt;raro&gt; &amp; &apos;comillas&apos;/src/server.ts"));
    assert.ok(!plist.includes("<raro>"));
  });

  it("elige el primer node del PATH sin entrar en node_modules", () => {
    const has = new Set(["/repo/node_modules/.bin/node", "/opt/homebrew/bin/node", "/usr/local/bin/node"]);
    assert.equal(pickNode("/repo/node_modules/.bin:/opt/homebrew/bin:/usr/local/bin", (f) => has.has(f), "/x/node"), "/opt/homebrew/bin/node");
    assert.equal(pickNode("/nada", () => false, "/x/node"), "/x/node");
  });

  it("service:status lee el puerto del plist", () => {
    assert.equal(portFromPlist(buildPlist({ label: "x", node: "/n", server: "/s", cwd: "/c", log: "/l", env: { PANEL_PORT: "4600" } })), 4600);
    assert.equal(portFromPlist(plist), null, "sin PANEL_PORT, el de por defecto");
  });

  it("solo copia al servicio las variables del panel que estén puestas", () => {
    assert.deepEqual(serviceEnv({ PANEL_NOTIFY: "0", HOME: "/h", SECRETO: "x", T3_DB: "" }), { PANEL_NOTIFY: "0" });
  });
});

describe("rotación del log", () => {
  it("al pasar del límite copia a .1 y vacía el original (mismo inodo, que launchd tiene abierto)", () => {
    const dir = mkdtempSync(join(tmpdir(), "panel-agentes-log-"));
    try {
      const log = join(dir, "panel.log");
      writeFileSync(log, "x".repeat(100));
      assert.equal(rotateLog(log, 200), false, "por debajo del límite no rota");
      writeFileSync(log, "y".repeat(300));
      const ino = statSync(log).ino;
      assert.equal(rotateLog(log, 200), true);
      assert.equal(readFileSync(`${log}.1`, "utf8"), "y".repeat(300));
      assert.equal(statSync(log).size, 0);
      assert.equal(statSync(log).ino, ino, "no se renombra: el proceso sigue escribiendo en el mismo fichero");
      assert.equal(rotateLog(undefined), false, "a mano (sin PANEL_LOG) no hace nada");
      assert.equal(rotateLog(join(dir, "no-existe.log"), 1), false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
