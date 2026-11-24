import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { maskSecrets } from "../src/data/mask.ts";
import { oneLine, summarizeItem } from "../src/data/model.ts";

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
  ["--password VALOR", "pg_dump --password hunter22secreto --verbose", "hunter22secreto"],
  ["--token=VALOR", "npm publish --token=abc123def456", "abc123def456"],
  ["-pVALOR de mysql", "mysql -uroot -pSuperSecreto9 basedatos", "SuperSecreto9"],
  ["sshpass -p", "sshpass -p 'clave larga 1' ssh host", "clave larga 1"],
  ["curl -u usuario:clave", "curl -u admin:s3cr3tazo https://api.example.com", "s3cr3tazo"],
  ["authorization: bearer en minúsculas", "authorization: bearer abcdefghijklmnop1234", "abcdefghijklmnop1234"],
  ["Basic con credencial", "Authorization: Basic dXNlcjpjbGF2ZQ==", "dXNlcjpjbGF2ZQ=="],
  ["contraseña entre comillas con espacios", 'password: "mi clave con espacios"', "mi clave con espacios"],
  ["contraseña JSON con espacios", '{"db_password": "otra clave larga"}', "otra clave larga"],
  ["clave de xAI", "XAI_API_KEY xai-AbCdEfGhIjKlMnOpQrStUvWxYz0123456789", "AbCdEfGhIjKlMnOpQrStUvWxYz0123456789"],
  ["token de Hugging Face", "usa hf_AbCdEfGhIjKlMnOpQrStUvWxYz012 para bajar", "AbCdEfGhIjKlMnOpQrStUvWxYz012"],
  ["cabecera Cookie", "Cookie: session=abc123xyz; theme=dark", "abc123xyz"],
  ["Set-Cookie", "set-cookie: sid=zzz999yyy; HttpOnly", "zzz999yyy"],
  ["curl --cookie", 'curl --cookie "session=qwerty12345" https://x', "qwerty12345"],
  ["IP privada 192.168", "conecta a 192.168.1.20 por ssh", "1.20"],
  ["IP privada 10/8", "servidor en 10.0.0.5", "0.0.5"],
  ["IP privada 172.16/12", "proxy 172.20.30.40", "30.40"],
  ["host .local", "ssh usuario@mac-mini.local", "mac-mini"],
  ["host .internal", "GET http://metadata.google.internal/x", "metadata.google"],
  ["localhost con puerto", "abre http://localhost:4517/api", "4517"],
  ["secreto cortado al final del texto", "export ANTHROPIC=sk-ant-abc", "abc"],
  ["token de GitHub cortado al final", "remote https://ghp_ABCDEFGH", "ABCDEFGH"],
  ["JWT cortado tras la segunda parte", "token eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NT", "eyJzdWIiOiIxMjM0NT"],
];

// Texto normal que no debe tocarse (antes acababa como •••).
const untouched = [
  '"max_tokens": 200000',
  "input_tokens=123456 output_tokens=7890",
  "Usa Basic authentication en el proxy",
  "token expiration date",
  "find . -path '*/node_modules' -prune -print",
  "tar -pxzf copia.tgz",
  "edita .claude/settings.local.json y .env.local",
  "docker run -u 1000:1000 imagen",
  // biome-ignore lint/suspicious/noTemplateCurlyInString: es el texto literal que se quiere probar.
  "PASSWORD=${DB_PASSWORD}",
  "api_key: process.env.API_KEY",
  "token=true",
  "DNS público 8.8.8.8",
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

  for (const text of untouched) {
    it(`no toca «${text}»`, () => {
      assert.equal(maskSecrets(text), text);
    });
  }

  it("enmascarar antes de recortar: el secreto partido no se ve", () => {
    // Recortado a 140, el token quedaría en «ghp_ABCDEFGHIJ…»: muy corto para la regla de GitHub.
    const text = `${"x".repeat(124)} ghp_ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789`;
    const shown = oneLine(maskSecrets(text), 140);
    assert.ok(!shown.includes("ABCDEF"), shown);
    assert.match(shown, /ghp_•••$/);
    const item = summarizeItem({ type: "command_execution", status: "running", title: text, tool: null, input: null, text: null }, 140);
    assert.ok(!item.text.includes("ABCDEF"), item.text);
    assert.ok(!maskSecrets(oneLine(text, 140)).includes("•••"), "en el orden antiguo se escapaba");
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
