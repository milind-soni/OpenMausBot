import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";
import { devIsolationProblem, devServerPort } from "./dev-isolation.mjs";

const appData = path.join(path.sep, "users", "me", "AppData", "Roaming");
const base = { packaged: false, appData, userData: path.join(appData, "..", "dev", "electron"), serverPort: 18899 };

test("a source checkout on its own profile and port may start", () => {
  assert.equal(devIsolationProblem(base), null);
});

test("a source checkout refuses the installed app's profile", () => {
  for (const name of ["openmausbot", "OpenMausBot"]) {
    assert.match(devIsolationProblem({ ...base, userData: path.join(appData, name) }), /installed app's/);
  }
});

test("a source checkout refuses each of the installed app's server ports", () => {
  for (const serverPort of [8799, 18799, 28799]) assert.match(devIsolationProblem({ ...base, serverPort }), /server/);
});

test("the packaged app is never refused", () => {
  assert.equal(devIsolationProblem({ ...base, packaged: true, userData: path.join(appData, "openmausbot"), serverPort: 8799 }), null);
});

test("the dev port comes from OMB_PORT and falls back to the installed app's, which is then refused", () => {
  assert.equal(devServerPort({ OMB_PORT: "18899" }), 18899);
  assert.equal(devServerPort({}), 8799);
});

test("a port a benchmark chose for itself is not the installed app's", () => {
  assert.equal(devIsolationProblem({ ...base, serverPort: 38799 }), null);
});
