import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { linkedEnvironment } from "../src/data/environments.ts";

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

  it("enmascara la etiqueta y el error", () => {
    const env = linkedEnvironment(row({ label: "vps token=abcdefghijk", last_error: "401 Bearer abcdefghijklmnop" }), NOW);
    assert.equal(env.label, "vps token=•••");
    assert.equal(env.lastError, "401 Bearer •••");
  });
});
