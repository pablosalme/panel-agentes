import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { buildPlist, pickNode, serviceEnv } from "../scripts/launchd.ts";

describe("servicio de launchd", () => {
  const plist = buildPlist({
    label: "com.ejemplo.panel",
    node: "/opt/ejemplo/bin/node",
    server: "/ruta/con <raro> & 'comillas'/src/server.ts",
    cwd: "/ruta/repo",
    log: "/ruta/logs/panel.log",
    env: { PANEL_NOTIFY: "0" },
  });

  it("arranca al iniciar sesión y se relanza si se cae", () => {
    assert.match(plist, /<key>RunAtLoad<\/key>\s*<true\/>/);
    assert.match(plist, /<key>KeepAlive<\/key>\s*<true\/>/);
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

  it("solo copia al servicio las variables del panel que estén puestas", () => {
    assert.deepEqual(serviceEnv({ PANEL_NOTIFY: "0", HOME: "/h", SECRETO: "x", T3_DB: "" }), { PANEL_NOTIFY: "0" });
  });
});
