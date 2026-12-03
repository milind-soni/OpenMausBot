import fs from "node:fs";
import path from "node:path";

export function writeDuckdbPackage(directory, name, version, files, scope = "@duckdb") {
  fs.mkdirSync(directory, { recursive: true });
  fs.writeFileSync(path.join(directory, "package.json"), JSON.stringify({ name: `${scope}/${name}`, version }));
  for (const [file, content] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(directory, file)), { recursive: true });
    fs.writeFileSync(path.join(directory, file), content);
  }
}

export function duckdbInstall(root, { version, rootVersion = version, platform = "linux", arch = "x64", resvgVersion, onePasswordVersion, rootOnePasswordVersion = onePasswordVersion, nativeFiles, resvgBinary = "node" }) {
  fs.writeFileSync(path.join(root, "package.json"), JSON.stringify({ dependencies: { "@duckdb/node-api": rootVersion, "@resvg/resvg-js": resvgVersion, "@1password/sdk": rootOnePasswordVersion } }));
  const nodeModules = path.join(root, "node_modules");
  const scope = path.join(nodeModules, "@duckdb");
  writeDuckdbPackage(path.join(scope, "node-api"), "node-api", version, { "lib/index.js": "module.exports = {};" });
  writeDuckdbPackage(path.join(scope, "node-bindings"), "node-bindings", version, { "duckdb.js": "module.exports = require('./x');" });
  const native = `node-bindings-${platform}-${arch}`;
  writeDuckdbPackage(path.join(scope, native), native, version, nativeFiles ?? { "duckdb.node": "node", [platform === "win32" ? "duckdb.dll" : platform === "darwin" ? "libduckdb.dylib" : "libduckdb.so"]: "lib" });
  const resvg = path.join(nodeModules, "@resvg");
  const target = { "darwin-arm64": "darwin-arm64", "darwin-x64": "darwin-x64", "win32-x64": "win32-x64-msvc", "linux-x64": "linux-x64-gnu", "linux-arm64": "linux-arm64-gnu" }[`${platform}-${arch}`];
  const resvgNative = `resvg-js-${target}`;
  writeDuckdbPackage(path.join(resvg, "resvg-js"), "resvg-js", resvgVersion, { "index.js": "module.exports = require('./js-binding.js');" }, "@resvg");
  writeDuckdbPackage(path.join(resvg, resvgNative), resvgNative, resvgVersion, { [`resvgjs.${target}.node`]: resvgBinary }, "@resvg");
  const onePassword = path.join(nodeModules, "@1password");
  writeDuckdbPackage(path.join(onePassword, "sdk"), "sdk", onePasswordVersion, { "dist/sdk.js": "module.exports = require('@1password/sdk-core');" }, "@1password");
  fs.writeFileSync(path.join(onePassword, "sdk", "package.json"), JSON.stringify({ name: "@1password/sdk", version: onePasswordVersion, dependencies: { "@1password/sdk-core": onePasswordVersion } }));
  writeDuckdbPackage(path.join(onePassword, "sdk-core"), "sdk-core", onePasswordVersion, { "nodejs/core.js": "module.exports = {};", "nodejs/core_bg.wasm": Buffer.from([0, 97, 115, 109]) }, "@1password");
  return nodeModules;
}
