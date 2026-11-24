import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { errorCategory, linkedEnvironment } from "../src/data/environments.ts";

const NOW = Date.parse("2030-01-02T12:00:00.000Z");
const row = (extra = {}) => ({
  environment_id: "env-1",
  label: "vps inventada",
  access: "full",
  linked_at: "2030-01-01T00:00:00.000Z",
  expires_at: "2031-01-01T00:00:00.000Z",
  last_reached_at: "2030-01-02T11:00:00.000Z",
  last_error: null,
  fenced: 0,
  ...extra,
});

describe("entornos enlazados", () => {
  it("estado según contacto, error, caducidad y aislamiento", () => {
    assert.equal(linkedEnvironment(row(), NOW).state, "ok");
    assert.equal(linkedEnvironment(row({ last_reached_at: "2029-12-30T00:00:00.000Z" }), NOW).state, "sin-contacto");
    assert.equal(linkedEnvironment(row({ last_reached_at: null }), NOW).state, "sin-contacto");
    assert.equal(linkedEnvironment(row({ last_error: "ECONNREFUSED" }), NOW).state, "error");
    assert.equal(linkedEnvironment(row({ expires_at: "2030-01-01T00:00:00.000Z" }), NOW).state, "caducado");
    assert.equal(linkedEnvironment(row({ fenced: 1, last_error: "x" }), NOW).state, "aislado");
  });

  it("enmascara la etiqueta y del error solo manda la categoría", () => {
    const env = linkedEnvironment(row({ label: "vps token=abcdefghijk", last_error: "401 Bearer abcdefghijklmnop" }), NOW);
    assert.equal(env.label, "vps token=•••");
    assert.equal(env.lastError, "autenticación rechazada");
  });

  it("el error no enseña IP, host ni URL del entorno", () => {
    const cases: [string, string][] = [
      ["connect ECONNREFUSED 10.99.99.99:3773", "conexión rechazada o inalcanzable"],
      ["getaddrinfo ENOTFOUND vps.interna.example", "conexión rechazada o inalcanzable"],
      ["Request to https://203.0.113.7:3773/rpc timed out after 10000ms", "tiempo de espera agotado"],
      ["403 Forbidden from https://vps.example.com", "autenticación rechazada"],
      ["algo raro en wss://vps.example.com:3773", "error desconocido"],
    ];
    for (const [raw, category] of cases) {
      const env = linkedEnvironment(row({ last_error: raw }), NOW);
      assert.equal(env.lastError, category, raw);
      assert.equal(errorCategory(raw), category);
      for (const leak of ["10.99", "203.0.113", "vps.", "3773"]) assert.ok(!JSON.stringify(env).includes(leak), `${leak} en ${raw}`);
    }
  });
});
