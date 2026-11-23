import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { maskSecrets } from "../src/data/mask.ts";

// Todos los "secretos" de este fichero son inventados.
const cases: [string, string, string][] = [
  ["clave tipo sk-", "usa sk-ant-api03-AbCdEfGhIjKlMnOpQrStUv para probar", "AbCdEfGhIjKlMnOpQrStUv"],
  ["clave tipo sk-proj", "OPENAI=sk-proj-1234567890abcdefXYZ", "1234567890abcdefXYZ"],
  ["token de GitHub", "git clone https://ghp_ABCDEFGHIJKLMNOPQRSTUVWXYZ012345@github.com/x/y", "ABCDEFGHIJKLMNOPQRSTUVWXYZ012345"],
  ["PAT fino de GitHub", "github_pat_11ABCDEFG0123456789_abcdefghijklmnop", "11ABCDEFG0123456789"],
  ["Bearer", "Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.payload.firma123456", "eyJhbGciOiJIUzI1NiJ9"],
  ["JWT suelto", "token eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.c2lnbmF0dXJlLWZhbHNh", "eyJzdWIiOiIxMjM0NTY3ODkwIn0"],
  ["Slack", "xoxb-1234567890-abcdefghij", "1234567890-abcdefghij"],
  ["AWS", "AKIAABCDEFGHIJKLMNOP", "ABCDEFGHIJKLMNOP"],
  ["Google", "AIzaSyA-abcdefghijklmnopqrstuvwxyz0123", "abcdefghijklmnopqrstuvwxyz0123"],
  ["asignación password", "DB_PASSWORD=supersecreto123", "supersecreto123"],
  ["asignación api_key JSON", '{"api_key": "valor-inventado-99"}', "valor-inventado-99"],
  ["URL con credenciales", "postgres://usuario:clavefalsa@localhost:5432/db", "clavefalsa"],
  ["Stripe", "sk_live_abcdefghijklmnop", "abcdefghijklmnop"],
  ["clave privada", "-----BEGIN OPENSSH PRIVATE KEY-----\nAAAAB3NzaC1yc2EAAAADAQABAAABAQ\n-----END OPENSSH PRIVATE KEY-----", "AAAAB3NzaC1yc2EAAAADAQABAAABAQ"],
];

describe("maskSecrets", () => {
  for (const [name, input, secret] of cases) {
    it(`oculta ${name}`, () => {
      const out = maskSecrets(input);
      assert.ok(!out.includes(secret), `sigue apareciendo el secreto en: ${out}`);
      assert.ok(out.includes("•••"), `no hay marca de enmascarado en: ${out}`);
    });
  }

  it("deja el texto normal intacto", () => {
    const text = "Revisa src/data/model.ts y ejecuta npm test; el token de diseño es azul.";
    assert.equal(maskSecrets(text), text);
  });

  it("conserva el prefijo para reconocer el tipo", () => {
    assert.match(maskSecrets("clave sk-abcdefghijklmnopqrstu"), /sk-•••/);
    assert.match(maskSecrets("ghp_ABCDEFGHIJKLMNOPQRSTUVWXYZ012345"), /ghp_•••/);
  });

  it("acepta null y undefined", () => {
    assert.equal(maskSecrets(null), null);
    assert.equal(maskSecrets(undefined), null);
  });
});
