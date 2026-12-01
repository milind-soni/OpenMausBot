#!/usr/bin/env node
import { execSync } from "node:child_process";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import * as yaml from "yaml";

const __dirname = dirname(fileURLToPath(import.meta.url));
const chartDir = __dirname;

let passed = 0;
let failed = 0;

function assert(condition, msg) {
  if (condition) {
    passed++;
  } else {
    failed++;
    console.error(`  FAIL: ${msg}`);
  }
}

function helm(args) {
  const cmd = `helm ${args.join(" ")}`;
  try {
    return execSync(cmd, { encoding: "utf-8", cwd: chartDir, maxBuffer: 16 * 1024 * 1024 });
  } catch (e) {
    return { stdout: e.stdout || "", stderr: e.stderr || "", status: e.status, error: e };
  }
}

function parseManifests(stdout) {
  const docs = [];
  for (const raw of stdout.split("---\n")) {
    const trimmed = raw.trim();
    if (!trimmed) continue;
    try {
      const doc = yaml.parse(trimmed);
      if (doc && doc.kind) docs.push(doc);
    } catch {
    }
  }
  return docs;
}

console.log("--- helm lint (default render) ---");
const lintDefault = helm(["lint", chartDir, "--set", "publicURL=https://maus.example.com"]);
if (typeof lintDefault === "string") {
  assert(lintDefault.includes("1 chart(s) linted"), "helm lint passes for default values");
  console.log(`  ${lintDefault.split("\n").filter(l => l.includes("linted")).join(", ")}`);
} else {
  assert(false, `helm lint failed: ${lintDefault.stderr}`);
}

console.log("--- helm lint (ingress enabled) ---");
const lintIngress = helm([
  "lint", chartDir,
  "--set", "publicURL=https://maus.example.com",
  "--set", "ingress.enabled=true",
  "--set", "ingress.className=nginx",
  "--set", "ingress.tls.secretName=omb-tls",
]);
if (typeof lintIngress === "string") {
  assert(lintIngress.includes("1 chart(s) linted"), "helm lint passes with ingress enabled");
} else {
  assert(false, `helm lint (ingress) failed: ${lintIngress.stderr}`);
}

console.log("--- negative: missing publicURL ---");
const missingURL = helm(["template", "test-omb", chartDir]);
if (typeof missingURL === "object" && missingURL.status) {
  assert(missingURL.stderr.includes("publicURL is required"), "fails with missing publicURL");
} else {
  assert(false, "expected failure for missing publicURL");
}

console.log("--- negative: HTTP publicURL ---");
const httpURL = helm(["template", "test-omb", chartDir, "--set", "publicURL=http://maus.example.com"]);
if (typeof httpURL === "object" && httpURL.status) {
  assert(httpURL.stderr.includes("publicURL must start with https://"), "fails with HTTP publicURL");
} else {
  assert(false, "expected failure for HTTP publicURL");
}

console.log("--- negative: publicURL with path ---");
const pathURL = helm(["template", "test-omb", chartDir, "--set", "publicURL=https://maus.example.com/somepath"]);
if (typeof pathURL === "object" && pathURL.status) {
  assert(pathURL.stderr.includes("publicURL must not contain a path"), "fails with publicURL containing a path");
} else {
  assert(false, "expected failure for publicURL with path");
}

console.log("--- negative: publicURL with query string ---");
const queryURL = helm(["template", "test-omb", chartDir, "--set", "publicURL=https://maus.example.com?foo=bar"]);
if (typeof queryURL === "object" && queryURL.status) {
  assert(queryURL.stderr.includes("publicURL must not contain a path"), "fails with publicURL containing query string");
} else {
  assert(false, "expected failure for publicURL with query string");
}

console.log("--- negative: publicURL with fragment ---");
const fragURL = helm(["template", "test-omb", chartDir, "--set", "publicURL=https://maus.example.com#section"]);
if (typeof fragURL === "object" && fragURL.status) {
  assert(fragURL.stderr.includes("publicURL must not contain a path"), "fails with publicURL containing fragment");
} else {
  assert(false, "expected failure for publicURL with fragment");
}

console.log("--- negative: https:// with no host ---");
const noHostURL = helm(["template", "test-omb", chartDir, "--set", "publicURL=https://"]);
if (typeof noHostURL === "object" && noHostURL.status) {
  assert(noHostURL.stderr.includes("non-empty host"), "fails with https:// and no host");
} else {
  assert(false, "expected failure for https:// with no host");
}

console.log("--- negative: publicURL with port ---");
const portURL = helm(["template", "test-omb", chartDir, "--set", "publicURL=https://maus.example.com:8443"]);
if (typeof portURL === "object" && portURL.status) {
  assert(portURL.stderr.includes("must not contain a port"), "fails with publicURL containing a port");
} else {
  assert(false, "expected failure for publicURL with port");
}

console.log("--- default render invariants ---");
const defaultOut = helm(["template", "test-omb", chartDir, "--set", "publicURL=https://maus.example.com"]);
assert(typeof defaultOut === "string", "helm template produces output");
if (typeof defaultOut !== "string") process.exit(1);

const defaultDocs = parseManifests(defaultOut);

const kinds = defaultDocs.map((d) => d.kind);
assert(kinds.includes("Deployment"), "Deployment exists");
assert(kinds.includes("Service"), "Service exists");
assert(kinds.includes("PersistentVolumeClaim"), "PVC exists");
assert(kinds.includes("ConfigMap"), "ConfigMap exists");
assert(!kinds.includes("Ingress"), "Ingress is absent when disabled");

const deploy = defaultDocs.find((d) => d.kind === "Deployment");
assert(deploy, "Deployment found");
assert(deploy.spec.replicas === 1, "replicas = 1");
assert(deploy.spec.strategy?.type === "Recreate", "strategy = Recreate");
assert(deploy.spec.selector.matchLabels["app.kubernetes.io/name"] === "openmausbot", "selector label present");

const podSpec = deploy.spec.template.spec;
assert(podSpec.automountServiceAccountToken === false, "automountServiceAccountToken = false");

const volNames = podSpec.volumes.map((v) => v.name);
assert(volNames.includes("data"), "data volume exists");
assert(volNames.includes("edge"), "edge volume exists");
assert(volNames.includes("caddy-config"), "caddy-config volume exists");

const dataVol = podSpec.volumes.find((v) => v.name === "data");
assert(dataVol.persistentVolumeClaim, "data volume is PVC");
assert(dataVol.persistentVolumeClaim.claimName, "data PVC has claimName");

const edgeVol = podSpec.volumes.find((v) => v.name === "edge");
assert(edgeVol.emptyDir?.medium === "Memory", "edge volume is Memory emptyDir");
assert(edgeVol.emptyDir?.sizeLimit === "1Mi", "edge volume sizeLimit = 1Mi");

const caddyConfigVol = podSpec.volumes.find((v) => v.name === "caddy-config");
assert(caddyConfigVol.configMap, "caddy-config is ConfigMap");
assert(caddyConfigVol.configMap.defaultMode === 0o444 || caddyConfigVol.configMap.defaultMode === 444,
  "caddy-config defaultMode = 0444");

const containerNames = podSpec.containers.map((c) => c.name);
assert(containerNames.includes("harness"), "harness container exists");
assert(containerNames.includes("caddy"), "caddy container exists");

const harness = podSpec.containers.find((c) => c.name === "harness");
const caddy = podSpec.containers.find((c) => c.name === "caddy");

assert(harness.image.startsWith("ghcr.io/milind-soni/openmausbot:"), "harness image repository");
assert(harness.image.endsWith(":latest"), "harness image tag default = latest");

const harnessEnv = Object.fromEntries((harness.env || []).map((e) => [e.name, e.value]));
assert(harnessEnv.OMB_PORT === "8799", "OMB_PORT = 8799");
assert(harnessEnv.OMB_WEBHOOK_PORT === "8800", "OMB_WEBHOOK_PORT = 8800");
assert(harnessEnv.OMB_TUNNEL_SOCKET === "/run/openmausbot/http.sock", "OMB_TUNNEL_SOCKET set");
assert(harnessEnv.OMB_WEBHOOK_SOCKET === "/run/openmausbot/hooks.sock", "OMB_WEBHOOK_SOCKET set");
assert(harnessEnv.OMB_PUBLIC_URL === "https://maus.example.com", "OMB_PUBLIC_URL set");
assert(harnessEnv.OMB_WEBHOOK_PUBLIC_URL === "https://maus.example.com", "OMB_WEBHOOK_PUBLIC_URL set");
assert(harnessEnv.OMB_SERVER_NAME === "maus.example.com", "OMB_SERVER_NAME derived from publicURL");
assert(harnessEnv.OMB_TURNS_MAX_RUNNING === "5", "OMB_TURNS_MAX_RUNNING defaults to 5");

const harnessPorts = harness.ports.map((p) => p.containerPort);
assert(harnessPorts.includes(8799), "harness port 8799");
assert(harnessPorts.includes(8800), "harness port 8800");

const harnessMounts = harness.volumeMounts.map((v) => v.name);
assert(harnessMounts.includes("data"), "harness mounts /data");
assert(harnessMounts.includes("edge"), "harness mounts /run/openmausbot");

assert(harness.livenessProbe?.httpGet?.path === "/api/health", "harness liveness probe path");
assert(harness.livenessProbe?.httpGet?.port === 8799, "harness liveness probe port");
assert(harness.readinessProbe?.httpGet?.path === "/api/health", "harness readiness probe path");
assert(harness.readinessProbe?.httpGet?.port === 8799, "harness readiness probe port");

assert(String(harness.resources?.requests?.cpu) === "1", "harness CPU request = 1");
assert(harness.resources?.requests?.memory === "2Gi", "harness memory request = 2Gi");
assert(String(harness.resources?.limits?.cpu) === "4", "harness CPU limit = 4");
assert(harness.resources?.limits?.memory === "4Gi", "harness memory limit = 4Gi");

assert(caddy.image === "caddy:2.10.2", "caddy image = caddy:2.10.2");

const caddyPorts = caddy.ports.map((p) => p.containerPort);
assert(caddyPorts.includes(8080), "caddy port 8080");

const caddyMounts = caddy.volumeMounts.map((v) => v.name);
assert(caddyMounts.includes("edge"), "caddy mounts edge");
assert(caddyMounts.includes("caddy-config"), "caddy mounts caddy-config");
const edgeMount = caddy.volumeMounts.find((v) => v.name === "edge");
assert(edgeMount.readOnly === true, "caddy edge mount is readOnly");

assert(caddy.livenessProbe?.httpGet?.path === "/api/health", "caddy liveness probe path");
assert(caddy.livenessProbe?.httpGet?.port === 8080, "caddy liveness probe port");
assert(caddy.readinessProbe?.httpGet?.path === "/api/health", "caddy readiness probe path");
assert(caddy.readinessProbe?.httpGet?.port === 8080, "caddy readiness probe port");

assert(caddy.resources?.requests?.cpu === "50m", "caddy CPU request = 50m");
assert(caddy.resources?.requests?.memory === "64Mi", "caddy memory request = 64Mi");
assert(caddy.resources?.limits?.cpu === "200m", "caddy CPU limit = 200m");
assert(caddy.resources?.limits?.memory === "128Mi", "caddy memory limit = 128Mi");

const svc = defaultDocs.find((d) => d.kind === "Service");
assert(svc, "Service found");
assert(svc.spec.type === "ClusterIP", "Service type = ClusterIP");
assert(svc.spec.ports.length === 1, "Service has 1 port");
assert(svc.spec.ports[0].port === 8080, "Service port = 8080");
assert(svc.spec.ports[0].targetPort === 8080, "Service targetPort = 8080");

const pvc = defaultDocs.find((d) => d.kind === "PersistentVolumeClaim");
assert(pvc, "PVC found");
assert(pvc.spec.accessModes.includes("ReadWriteOnce"), "PVC accessMode = ReadWriteOnce");
assert(pvc.spec.resources.requests.storage === "10Gi", "PVC storage = 10Gi");

const cm = defaultDocs.find((d) => d.kind === "ConfigMap");
assert(cm, "ConfigMap found");
assert(cm.data?.Caddyfile, "ConfigMap has Caddyfile key");
const caddyfile = cm.data.Caddyfile;
assert(caddyfile.includes(":8080"), "Caddyfile listens on :8080");
assert(caddyfile.includes("unix//run/openmausbot/http.sock"), "Caddyfile proxies http.sock");
assert(caddyfile.includes("unix//run/openmausbot/hooks.sock"), "Caddyfile proxies hooks.sock");
assert(caddyfile.includes("flush_interval -1"), "Caddyfile disables SSE buffering");
assert(caddyfile.includes("header_up -Accept-Encoding"), "Caddyfile removes Accept-Encoding");
assert(caddyfile.includes("encode zstd gzip"), "Caddyfile enables compression");

console.log("--- ingress-enabled render invariants ---");
const ingressOut = helm([
  "template", "test-omb", chartDir,
  "--set", "publicURL=https://maus.example.com",
  "--set", "ingress.enabled=true",
  "--set", "ingress.className=nginx",
  "--set", "ingress.tls.secretName=omb-tls",
]);
assert(typeof ingressOut === "string", "helm template (ingress) produces output");
if (typeof ingressOut !== "string") process.exit(1);

const ingressDocs = parseManifests(ingressOut);
const ingressKinds = ingressDocs.map((d) => d.kind);
assert(ingressKinds.includes("Ingress"), "Ingress exists when enabled");

const ing = ingressDocs.find((d) => d.kind === "Ingress");
assert(ing, "Ingress found");
assert(ing.spec.ingressClassName === "nginx", "Ingress class = nginx");
assert(ing.spec.rules[0].host === "maus.example.com", "Ingress host from publicURL");
assert(ing.spec.rules[0].http.paths[0].path === "/", "Ingress path = /");
assert(ing.spec.rules[0].http.paths[0].pathType === "Prefix", "Ingress pathType = Prefix");
assert(ing.spec.rules[0].http.paths[0].backend.service.port.number === 8080, "Ingress backend port = 8080");
assert(ing.spec.tls?.[0]?.hosts?.[0] === "maus.example.com", "TLS host matches");
assert(ing.spec.tls?.[0]?.secretName === "omb-tls", "TLS secretName set");

console.log("--- negative: ingress enabled without className ---");
const noClass = helm(["template", "test-omb", chartDir, "--set", "publicURL=https://maus.example.com", "--set", "ingress.enabled=true", "--set", "ingress.tls.secretName=omb-tls"]);
if (typeof noClass === "object" && noClass.status) {
  assert(noClass.stderr.includes("ingress.className is required"), "fails when ingress.className missing");
} else {
  assert(false, "expected failure for ingress without className");
}

console.log("--- negative: ingress enabled without tls.secretName ---");
const noTLS = helm(["template", "test-omb", chartDir, "--set", "publicURL=https://maus.example.com", "--set", "ingress.enabled=true", "--set", "ingress.className=nginx"]);
if (typeof noTLS === "object" && noTLS.status) {
  assert(noTLS.stderr.includes("ingress.tls.secretName is required"), "fails when ingress.tls.secretName missing");
} else {
  assert(false, "expected failure for ingress without tls.secretName");
}

console.log("");
console.log(`=== Results: ${passed} passed, ${failed} failed ===`);
if (failed > 0) process.exit(1);