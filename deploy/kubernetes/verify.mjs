#!/usr/bin/env node
import { execSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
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
assert(podSpec.securityContext?.fsGroup === 1000, "fsGroup = 1000 for the maus user's PVC");
const harnessContainer = podSpec.containers.find((c) => c.name === "harness");
assert(harnessContainer.livenessProbe.httpGet.port === 8080, "harness liveness uses the Caddy edge port");
assert(harnessContainer.readinessProbe.httpGet.port === 8080, "harness readiness uses the Caddy edge port");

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
assert(!defaultDocs.some((d) => d.kind === "Secret"), "default render creates no Secret");
assert(!("PERSONAL_LITELLM_AUTOMATION_ENABLED" in harnessEnv), "personal automation is disabled by default");
assert(!("WONDERWORK_INTERNAL_URL" in harnessEnv), "WonderWork origin absent when disabled");
assert(!("WONDERWORK_MAUSBOT_SERVICE_SECRET" in harnessEnv), "WonderWork service secret absent when disabled");
assert(!("NODE_EXTRA_CA_CERTS" in harnessEnv), "WonderWork CA trust absent when disabled");
assert(!(caddy.env || []).some((e) => e.name.startsWith("WONDERWORK_") || e.name === "NODE_EXTRA_CA_CERTS"), "no WonderWork environment or CA trust in Caddy when disabled");
assert(!volNames.includes("wonderwork-broker-ca"), "no WonderWork CA volume when disabled");
assert(!defaultDocs.some((d) => d.kind === "Certificate"), "default render creates no Certificate");
assert(defaultDocs.filter((d) => d.kind === "ConfigMap").every((d) => d.metadata.name.endsWith("-caddy")), "default render creates only the Caddy ConfigMap");
const disabledOidcEnvNames = [
  "OMB_ENTRA_OIDC_ENABLED",
  "OMB_ENTRA_OIDC_ISSUER",
  "OMB_ENTRA_OIDC_TENANT_ID",
  "OMB_ENTRA_OIDC_CLIENT_ID",
  "OMB_ENTRA_OIDC_CLIENT_PRIVATE_KEY_FILE",
  "OMB_ENTRA_OIDC_CLIENT_CERTIFICATE_FILE",
  "OMB_ENTRA_OIDC_USERS_FILE",
  "OMB_EMAIL_OTP_ENABLED",
  "OMB_SIGNIN_EMAILS",
  "OMB_SIGNIN_MEMBER_EMAILS",
];
for (const name of disabledOidcEnvNames) {
  assert(!(name in harnessEnv), `${name} absent when Entra OIDC is disabled`);
}
assert(!volNames.includes("entra-oidc-client"), "no Entra client Secret volume when disabled");
assert(!volNames.includes("entra-oidc-users"), "no Entra users ConfigMap volume when disabled");

const harnessPorts = harness.ports.map((p) => p.containerPort);
assert(harnessPorts.includes(8799), "harness port 8799");
assert(harnessPorts.includes(8800), "harness port 8800");

const harnessMounts = harness.volumeMounts.map((v) => v.name);
assert(harnessMounts.includes("data"), "harness mounts /data");
assert(harnessMounts.includes("edge"), "harness mounts /run/openmausbot");
assert(!harnessMounts.includes("entra-oidc-client"), "no Entra client mount in harness when disabled");
assert(!harnessMounts.includes("entra-oidc-users"), "no Entra users mount in harness when disabled");
assert(!harnessMounts.includes("wonderwork-broker-ca"), "no WonderWork CA mount in harness when disabled");

assert(harness.livenessProbe?.httpGet?.path === "/api/health", "harness liveness probe path");
assert(harness.livenessProbe?.httpGet?.port === 8080, "harness liveness probe port");
assert(harness.readinessProbe?.httpGet?.path === "/api/health", "harness readiness probe path");
assert(harness.readinessProbe?.httpGet?.port === 8080, "harness readiness probe port");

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
assert(!caddyMounts.includes("entra-oidc-client"), "no Entra client mount in Caddy when disabled");
assert(!caddyMounts.includes("entra-oidc-users"), "no Entra users mount in Caddy when disabled");
assert(!caddyMounts.includes("wonderwork-broker-ca"), "no WonderWork CA mount in Caddy when disabled");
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
const mainProxyBlock = caddyfile.match(/handle\s*\{\s*reverse_proxy unix\/\/run\/openmausbot\/http\.sock\s*\{([^}]*)\}/)?.[1] || "";
const webhookProxyBlock = caddyfile.match(/handle \/hooks\/\*\s*\{([^}]*)\}/)?.[1] || "";
const forwardedProtoDirective = /^\s*header_up X-Forwarded-Proto https\s*$/gm;
assert((caddyfile.match(forwardedProtoDirective) || []).length === 1, "Caddyfile has exactly one HTTPS forwarded-proto directive");
assert((mainProxyBlock.match(/^\s*header_up X-Forwarded-Proto https\s*$/gm) || []).length === 1,
  "main application proxy sets X-Forwarded-Proto to https exactly once");
assert(!webhookProxyBlock.includes("header_up X-Forwarded-Proto https"), "webhook proxy does not override X-Forwarded-Proto");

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

console.log("--- ingress TLS disabled for load-balancer termination ---");
const noIngressTLS = helm(["template", "test-omb", chartDir, "--set", "publicURL=https://maus.example.com", "--set", "ingress.enabled=true", "--set", "ingress.className=nginx", "--set", "ingress.tls.enabled=false"]);
assert(typeof noIngressTLS === "string", "helm template (TLS disabled) produces output");
if (typeof noIngressTLS !== "string") process.exit(1);
const noIngressTLSDoc = parseManifests(noIngressTLS).find((d) => d.kind === "Ingress");
assert(noIngressTLSDoc, "Ingress found with TLS disabled");
assert(noIngressTLSDoc.spec.tls === undefined, "TLS block omitted when disabled");

console.log("--- common labels/annotations: default render (no commonLabels set) ---");
const noCommonOut = helm(["template", "test-omb", chartDir, "--set", "publicURL=https://maus.example.com"]);
assert(typeof noCommonOut === "string", "helm template (no common) produces output");
if (typeof noCommonOut !== "string") process.exit(1);
const noCommonDocs = parseManifests(noCommonOut);
for (const doc of noCommonDocs) {
  const labels = doc.metadata?.labels || {};
  assert(labels["helm.sh/chart"] === "openmausbot-0.1.0", `${doc.kind} ${doc.metadata.name} has helm.sh/chart label`);
  assert(labels["app.kubernetes.io/name"] === "openmausbot", `${doc.kind} ${doc.metadata.name} has app.kubernetes.io/name`);
  assert(labels["app.kubernetes.io/instance"] === "test-omb", `${doc.kind} ${doc.metadata.name} has app.kubernetes.io/instance`);
}

console.log("--- common labels/annotations: with commonLabels and commonAnnotations ---");
const commonOut = helm([
  "template", "test-omb", chartDir,
  "--set", "publicURL=https://maus.example.com",
  "--set", "commonLabels.team=infra",
  "--set", "commonLabels.environment=prod",
  "--set", "commonAnnotations.owner=platform-team",
  "--set", "commonAnnotations.scanned=true",
]);
assert(typeof commonOut === "string", "helm template (common) produces output");
if (typeof commonOut !== "string") process.exit(1);
const commonDocs = parseManifests(commonOut);
for (const doc of commonDocs) {
  const labels = doc.metadata?.labels || {};
  assert(labels.team === "infra", `${doc.kind} ${doc.metadata.name} has common label team=infra`);
  assert(labels.environment === "prod", `${doc.kind} ${doc.metadata.name} has common label environment=prod`);
  assert(labels["helm.sh/chart"] === "openmausbot-0.1.0", `${doc.kind} ${doc.metadata.name} preserves helm.sh/chart`);
  const annotations = doc.metadata?.annotations || {};
  assert(annotations.owner === "platform-team", `${doc.kind} ${doc.metadata.name} has common annotation owner`);
  assert(annotations.scanned === true, `${doc.kind} ${doc.metadata.name} has common annotation scanned`);
}

console.log("--- common labels/annotations: ingress override ---");
const ingressOverrideOut = helm([
  "template", "test-omb", chartDir,
  "--set", "publicURL=https://maus.example.com",
  "--set", "commonAnnotations.owner=platform-team",
  "--set", "commonAnnotations.nginx-ingress-kubernetes-io/ssl-redirect=false",
  "--set", "ingress.enabled=true",
  "--set", "ingress.className=nginx",
  "--set", "ingress.tls.secretName=omb-tls",
  "--set", "ingress.annotations.nginx-ingress-kubernetes-io/ssl-redirect=true",
  "--set", "ingress.annotations.nginx-ingress-kubernetes-io/proxy-buffering=off",
]);
assert(typeof ingressOverrideOut === "string", "helm template (ingress override) produces output");
if (typeof ingressOverrideOut !== "string") process.exit(1);
const ingressOverrideDocs = parseManifests(ingressOverrideOut);
const ingOverride = ingressOverrideDocs.find((d) => d.kind === "Ingress");
assert(ingOverride, "Ingress found in override render");
const ingAnns = ingOverride.metadata.annotations || {};
assert(ingAnns["nginx-ingress-kubernetes-io/ssl-redirect"] === true, "ingress-specific annotation wins over commonAnnotation (ssl-redirect=true)");
assert(ingAnns["nginx-ingress-kubernetes-io/proxy-buffering"] === "off", "ingress-specific annotation present (proxy-buffering=off)");
assert(ingAnns.owner === "platform-team", "commonAnnotation owner is preserved on ingress");

console.log("--- common labels/annotations: computer provider RBAC ---");
const commonRbacOut = helm([
  "template", "test-omb", chartDir,
  "--namespace", "default",
  "--set", "publicURL=https://maus.example.com",
  "--set", "commonLabels.team=infra",
  "--set", "commonAnnotations.owner=platform-team",
  "--set", "computerProvider.enabled=true",
  "--set", "computerProvider.className=linux-desktop-standard",
]);
assert(typeof commonRbacOut === "string", "helm template (common RBAC) produces output");
if (typeof commonRbacOut !== "string") process.exit(1);
const commonRbacDocs = parseManifests(commonRbacOut);
for (const doc of commonRbacDocs) {
  if (["ServiceAccount", "Role", "RoleBinding"].includes(doc.kind)) {
    const labels = doc.metadata?.labels || {};
    assert(labels.team === "infra", `${doc.kind} ${doc.metadata.name} has common label team=infra`);
    assert(labels["helm.sh/chart"] === "openmausbot-0.1.0", `${doc.kind} ${doc.metadata.name} has helm.sh/chart`);
    const annotations = doc.metadata?.annotations || {};
    assert(annotations.owner === "platform-team", `${doc.kind} ${doc.metadata.name} has common annotation owner`);
  }
}

console.log("--- helm lint (computer provider enabled) ---");
const lintProvider = helm([
  "lint", chartDir,
  "--set", "publicURL=https://maus.example.com",
  "--set", "computerProvider.enabled=true",
  "--set", "computerProvider.className=linux-desktop-standard",
]);
if (typeof lintProvider === "string") {
  assert(lintProvider.includes("1 chart(s) linted"), "helm lint passes with computerProvider enabled");
} else {
  assert(false, `helm lint (computerProvider) failed: ${lintProvider.stderr}`);
}

console.log("--- negative: computerProvider enabled without className ---");
const noClassName = helm([
  "template", "test-omb", chartDir,
  "--set", "publicURL=https://maus.example.com",
  "--set", "computerProvider.enabled=true",
]);
if (typeof noClassName === "object" && noClassName.status) {
  assert(noClassName.stderr.includes("computerProvider.className is required"), "fails when computerProvider.className missing");
} else {
  assert(false, "expected failure for computerProvider without className");
}

console.log("--- baseline: computerProvider disabled (default) ---");
const baselineOut = helm(["template", "test-omb", chartDir, "--set", "publicURL=https://maus.example.com"]);
assert(typeof baselineOut === "string", "helm template (baseline) produces output");
if (typeof baselineOut !== "string") process.exit(1);

const baselineDocs = parseManifests(baselineOut);
const baselineKinds = baselineDocs.map((d) => d.kind);
assert(!baselineKinds.includes("ServiceAccount"), "no ServiceAccount in baseline");
assert(!baselineKinds.includes("Role"), "no Role in baseline");
assert(!baselineKinds.includes("RoleBinding"), "no RoleBinding in baseline");

const baselineDeploy = baselineDocs.find((d) => d.kind === "Deployment");
assert(baselineDeploy, "Deployment found in baseline");
const baselinePodSpec = baselineDeploy.spec.template.spec;
assert(!baselinePodSpec.serviceAccountName, "no serviceAccountName in baseline");
assert(baselinePodSpec.automountServiceAccountToken === false, "automountServiceAccountToken = false in baseline");

const baselineHarness = baselinePodSpec.containers.find((c) => c.name === "harness");
const baselineEnv = Object.fromEntries((baselineHarness.env || []).map((e) => [e.name, e.value]));
assert(!("OMB_COMPUTER_PROVIDER" in baselineEnv), "no OMB_COMPUTER_PROVIDER in baseline");
assert(!("OMB_COMPUTER_NAMESPACE" in baselineEnv), "no OMB_COMPUTER_NAMESPACE in baseline");
assert(!("OMB_COMPUTER_CLASS" in baselineEnv), "no OMB_COMPUTER_CLASS in baseline");

console.log("--- enabled render: computerProvider enabled ---");
const enabledOut = helm([
  "template", "test-omb", chartDir,
  "--namespace", "default",
  "--set", "publicURL=https://maus.example.com",
  "--set", "computerProvider.enabled=true",
  "--set", "computerProvider.className=linux-desktop-standard",
]);
assert(typeof enabledOut === "string", "helm template (enabled) produces output");
if (typeof enabledOut !== "string") process.exit(1);

const enabledDocs = parseManifests(enabledOut);
const enabledKinds = enabledDocs.map((d) => d.kind);
assert(enabledKinds.includes("ServiceAccount"), "ServiceAccount exists when enabled");
assert(enabledKinds.includes("Role"), "Role exists when enabled");
assert(enabledKinds.includes("RoleBinding"), "RoleBinding exists when enabled");

const sa = enabledDocs.find((d) => d.kind === "ServiceAccount");
assert(sa, "ServiceAccount found");
assert(sa.metadata.name.endsWith("-computer-provider"), "ServiceAccount name suffix");

const role = enabledDocs.find((d) => d.kind === "Role");
assert(role, "Role found");
assert(role.metadata.name.endsWith("-computer-provider"), "Role name suffix");

const roleRules = role.rules;
assert(roleRules.length === 3, "Role has exactly 3 rule entries");
const projectsRule = roleRules.find((r) => r.resources?.includes("projects"));
assert(projectsRule, "Role has rule for projects");
assert(projectsRule.verbs.length === 1 && projectsRule.verbs[0] === "get", "projects is read-only");

const computerClassesRule = roleRules.find((r) => r.resources?.includes("computerclasses"));
assert(computerClassesRule, "Role has rule for computerclasses");
assert(computerClassesRule.apiGroups.includes("mausbot.io"), "computerclasses apiGroup = mausbot.io");
assert(computerClassesRule.verbs.length === 3, "computerclasses has 3 verbs");
assert(computerClassesRule.verbs.includes("get"), "computerclasses verb: get");
assert(computerClassesRule.verbs.includes("list"), "computerclasses verb: list");
assert(computerClassesRule.verbs.includes("watch"), "computerclasses verb: watch");
assert(!computerClassesRule.verbs.includes("create"), "computerclasses no create");
assert(!computerClassesRule.verbs.includes("update"), "computerclasses no update");
assert(!computerClassesRule.verbs.includes("patch"), "computerclasses no patch");
assert(!computerClassesRule.verbs.includes("delete"), "computerclasses no delete");

const computersRule = roleRules.find((r) => r.resources?.includes("computers"));
assert(computersRule, "Role has rule for computers");
assert(computersRule.apiGroups.includes("mausbot.io"), "computers apiGroup = mausbot.io");
assert(computersRule.verbs.length === 7, "computers has 7 verbs");
assert(computersRule.verbs.includes("get"), "computers verb: get");
assert(computersRule.verbs.includes("list"), "computers verb: list");
assert(computersRule.verbs.includes("watch"), "computers verb: watch");
assert(computersRule.verbs.includes("create"), "computers verb: create");
assert(computersRule.verbs.includes("update"), "computers verb: update");
assert(computersRule.verbs.includes("patch"), "computers verb: patch");
assert(computersRule.verbs.includes("delete"), "computers verb: delete");

// Forbidden: no computers/status, no Pods, no Secrets, no pods/exec, no ClusterRole/ClusterRoleBinding
assert(!roleRules.some((r) => r.resources?.includes("computers/status")), "no computers/status in Role");
assert(!roleRules.some((r) => r.resources?.includes("pods")), "no pods in Role");
assert(!roleRules.some((r) => r.resources?.includes("secrets")), "no secrets in Role");
assert(!roleRules.some((r) => r.resources?.includes("pods/exec")), "no pods/exec in Role");
assert(!roleRules.some((r) => r.resources?.includes("persistentvolumeclaims")), "no PVCs in API Role");
assert(!roleRules.some((r) => r.apiGroups?.includes("")), "no core apiGroup in Role");

const rb = enabledDocs.find((d) => d.kind === "RoleBinding");
assert(rb, "RoleBinding found");
assert(rb.roleRef.kind === "Role", "RoleBinding references a Role (not ClusterRole)");
assert(rb.roleRef.name.endsWith("-computer-provider"), "RoleBinding roleRef name suffix");
assert(rb.subjects[0].kind === "ServiceAccount", "RoleBinding subject is ServiceAccount");
assert(rb.subjects[0].name.endsWith("-computer-provider"), "RoleBinding subject name suffix");

const enabledDeploy = enabledDocs.find((d) => d.kind === "Deployment");
assert(enabledDeploy, "Deployment found when enabled");
const enabledPodSpec = enabledDeploy.spec.template.spec;
assert(enabledPodSpec.serviceAccountName?.endsWith("-computer-provider"), "serviceAccountName set when enabled");
assert(enabledPodSpec.automountServiceAccountToken === true, "automountServiceAccountToken = true when enabled");

const enabledHarness = enabledPodSpec.containers.find((c) => c.name === "harness");
const enabledEnv = Object.fromEntries((enabledHarness.env || []).map((e) => [e.name, e.value]));
assert(enabledEnv.OMB_COMPUTER_PROVIDER === "kubernetes", "OMB_COMPUTER_PROVIDER = kubernetes");
assert(enabledEnv.OMB_COMPUTER_NAMESPACE === "default", "OMB_COMPUTER_NAMESPACE = default (test release namespace)");
assert(enabledEnv.OMB_COMPUTER_CLASS === "linux-desktop-standard", "OMB_COMPUTER_CLASS set from className");

console.log("--- Project workspace admission render invariants ---");
const projectOut = helm([
  "template", "test-omb", chartDir,
  "--include-crds",
  "--namespace", "default",
  "--set", "publicURL=https://maus.example.com",
  "--set", "computerProvider.enabled=true",
  "--set", "computerProvider.className=linux-desktop-standard",
  "--set", "projectWorkspaces.enabled=true",
  "--set", "projectWorkspaces.forgejo.origin=https://forgejo.example.com",
  "--set", "projectWorkspaces.forgejo.serviceSecretName=forgejo-admin",
  "--set", "projectWorkspaces.forgejo.serviceSecretKey=token",
  "--set", "projectWorkspaces.forgejo.workspaceClaimName=project-alpha",
  "--set", "entraOidc.enabled=true",
  "--set", "entraOidc.issuer=https://login.microsoftonline.com/test-tenant/v2.0",
  "--set", "entraOidc.tenantId=test-tenant",
  "--set", "entraOidc.clientId=test-client",
  "--set", "entraOidc.clientSecretName=entra-client",
  "--set", "emailOtp.enabled=false",
]);
assert(typeof projectOut === "string", "Project workspace render succeeds");
if (typeof projectOut !== "string") process.exit(1);
const projectDocs = parseManifests(projectOut);
const admission = projectDocs.find((d) => d.kind === "ValidatingWebhookConfiguration");
assert(admission, "Project Computer validating webhook exists");
assert(admission.webhooks[0].failurePolicy === "Fail", "Project admission fails closed");
assert(admission.webhooks[0].clientConfig.url === "https://maus.example.com/api/project-admission/computers", "Project admission uses the public HTTPS API");
assert(admission.webhooks[0].rules[0].operations.join(",") === "CREATE,UPDATE", "Project admission covers create and update");
assert(projectDocs.some((d) => d.kind === "CustomResourceDefinition" && d.metadata.name === "projects.mausbot.io"), "Project CRD is installed");
const projectDeploy = projectDocs.find((d) => d.kind === "Deployment");
const projectHarness = projectDeploy.spec.template.spec.containers.find((c) => c.name === "harness");
const projectEnv = Object.fromEntries(projectHarness.env.map((e) => [e.name, e.value]));
assert(projectEnv.OMB_PROJECT_WORKSPACES_ENABLED === "true", "Project workspace API is enabled");
assert(projectEnv.OMB_PROJECT_API_SERVICE_ACCOUNT.endsWith("-computer-provider"), "Admission pins the API service account");
assert(projectEnv.OMB_PROJECT_CONTROLLER_SERVICE_ACCOUNT === "system:serviceaccount:default:computer-controller", "Admission pins the combined Project reconciliation controller");
assert(projectEnv.OMB_LEGACY_CONTROLLER_SERVICE_ACCOUNT === "system:serviceaccount:default:legacy-computer-controller", "Admission pins the isolated legacy controller");
assert(projectEnv.OMB_FORGEJO_ORIGIN === "https://forgejo.example.com", "Forgejo origin is explicit");
assert(projectEnv.OMB_FORGEJO_WORKSPACE_ROOT === "/var/lib/openmausbot/project", "Forgejo uses the Project volume mount");
assert(projectHarness.env.find((e) => e.name === "OMB_FORGEJO_SERVICE_TOKEN").valueFrom.secretKeyRef.name === "forgejo-admin", "Forgejo administration token comes from an external Secret");
assert(projectDeploy.spec.template.spec.volumes.find((v) => v.name === "project-workspace").persistentVolumeClaim.claimName === "project-alpha", "API mounts the existing Project RWX claim");
assert(projectHarness.volumeMounts.some((v) => v.name === "project-workspace" && v.mountPath === "/var/lib/openmausbot/project"), "Harness mounts the Project workspace");
assert(projectHarness.securityContext?.runAsUser === 1000, "Project harness runs as the EFS UID");
assert(projectHarness.securityContext?.runAsGroup === 1000, "Project harness runs as the EFS GID");
assert(!projectDeploy.spec.template.spec.containers.find((c) => c.name === "caddy").volumeMounts.some((v) => v.name === "project-workspace"), "Caddy cannot read Project workspaces");

console.log("--- WonderWork broker enabled render invariants ---");
const wonderworkArgs = [
  "--set", "publicURL=https://maus.example.com",
  "--set", "wonderworkBroker.enabled=true",
  "--set-string", "wonderworkBroker.url=http://wonderwork:8000",
  "--set-string", "wonderworkBroker.serviceSecretName=wonderwork-mausbot-service",
  "--set-string", "wonderworkBroker.serviceSecretKey=service-secret",
];
const wonderworkOut = helm(["template", "test-omb", chartDir, ...wonderworkArgs]);
assert(typeof wonderworkOut === "string", "helm template produces output with WonderWork broker enabled");
if (typeof wonderworkOut !== "string") process.exit(1);
const wonderworkDocs = parseManifests(wonderworkOut);
const wonderworkDeploy = wonderworkDocs.find((d) => d.kind === "Deployment");
const wonderworkHarness = wonderworkDeploy.spec.template.spec.containers.find((c) => c.name === "harness");
const wonderworkCaddy = wonderworkDeploy.spec.template.spec.containers.find((c) => c.name === "caddy");
const wonderworkEnv = Object.fromEntries((wonderworkHarness.env || []).map((e) => [e.name, e]));
assert(!("PERSONAL_LITELLM_AUTOMATION_ENABLED" in wonderworkEnv), "broker enablement does not implicitly enable personal automation");
const automationOut = helm(["template", "test-omb", chartDir, ...wonderworkArgs, "--set", "personalLiteLLM.automationEnabled=true"]);
const automationDeploy = parseManifests(automationOut).find((d) => d.kind === "Deployment");
const automationHarness = automationDeploy.spec.template.spec.containers.find((c) => c.name === "harness");
const automationEnv = Object.fromEntries((automationHarness.env || []).map((e) => [e.name, e]));
assert(automationEnv.PERSONAL_LITELLM_AUTOMATION_ENABLED?.value === "true", "explicit personal automation flag has harness wiring only");
assert(!Object.keys(automationEnv).some((name) => /MODEL|API_KEY/.test(name) && name.startsWith("PERSONAL_LITELLM")), "personal automation wiring carries no model or key");
assert(wonderworkEnv.WONDERWORK_INTERNAL_URL?.value === "http://wonderwork:8000", "WonderWork origin has the exact enabled value");
assert(wonderworkEnv.WONDERWORK_INTERNAL_URL?.valueFrom === undefined, "WonderWork origin is a plain value");
assert(JSON.stringify(wonderworkEnv.WONDERWORK_MAUSBOT_SERVICE_SECRET?.valueFrom) === JSON.stringify({
  secretKeyRef: { name: "wonderwork-mausbot-service", key: "service-secret" },
}), "WonderWork service secret uses the exact secretKeyRef");
assert(wonderworkEnv.WONDERWORK_MAUSBOT_SERVICE_SECRET?.value === undefined, "WonderWork service secret has no inline value");
assert(JSON.stringify(Object.keys(wonderworkEnv).filter((name) => name.startsWith("WONDERWORK_")).sort()) === JSON.stringify([
  "WONDERWORK_INTERNAL_URL",
  "WONDERWORK_MAUSBOT_SERVICE_SECRET",
]), "enabled render has exactly the contracted WonderWork environment names");
assert(!("NODE_EXTRA_CA_CERTS" in wonderworkEnv), "WonderWork render has no CA trust environment");
const wonderworkPodSpec = wonderworkDeploy.spec.template.spec;
assert(!wonderworkPodSpec.volumes.some((v) => v.name === "wonderwork-broker-ca"), "WonderWork render has no CA volume");
assert(!(wonderworkHarness.volumeMounts || []).some((v) => v.name === "wonderwork-broker-ca"), "WonderWork render has no CA mount in the harness");
assert(!(wonderworkCaddy.env || []).some((e) => e.name.startsWith("WONDERWORK_") || e.name === "NODE_EXTRA_CA_CERTS"), "no WonderWork environment or CA trust in Caddy when enabled");
assert(!(wonderworkCaddy.volumeMounts || []).some((v) => v.name === "wonderwork-broker-ca"), "no WonderWork CA mount in Caddy when enabled");
assert(!wonderworkDocs.some((d) => d.kind === "Secret"), "WonderWork render creates no Secret");
assert(!wonderworkDocs.some((d) => d.kind === "Certificate"), "WonderWork render creates no Certificate");
assert(wonderworkDocs.filter((d) => d.kind === "ConfigMap").every((d) => d.metadata.name.endsWith("-caddy")), "WonderWork render creates only the Caddy ConfigMap");

console.log("--- negative: every required WonderWork broker value ---");
for (const field of ["url", "serviceSecretName", "serviceSecretKey"]) {
  const missing = helm([
    "template", "test-omb", chartDir,
    ...wonderworkArgs,
    "--set-string", `wonderworkBroker.${field}=`,
  ]);
  if (typeof missing === "object" && missing.status) {
    assert(missing.stderr.includes(`wonderworkBroker.${field} is required`), `fails when wonderworkBroker.${field} is missing`);
  } else {
    assert(false, `expected failure for missing wonderworkBroker.${field}`);
  }
}

console.log("--- negative: non-exact WonderWork broker URLs ---");
for (const url of [
  "https://wonderwork:8443",
  "http://wonderwork:8443",
  "https://wonderwork:8000",
  "http://other-wonderwork:8000",
  "http://wonderwork:8000/",
]) {
  const wrongWonderworkURL = helm([
    "template", "test-omb", chartDir,
    ...wonderworkArgs,
    "--set-string", `wonderworkBroker.url=${url}`,
  ]);
  if (typeof wrongWonderworkURL === "object" && wrongWonderworkURL.status) {
    assert(wrongWonderworkURL.stderr.includes("wonderworkBroker.url must be exactly http://wonderwork:8000"), `fails for non-exact WonderWork URL ${url}`);
  } else {
    assert(false, `expected failure for non-exact WonderWork URL ${url}`);
  }
}

console.log("--- Entra OIDC enabled render invariants ---");
const entraArgs = [
  "--set", "publicURL=https://maus.example.com",
  "--set", "entraOidc.enabled=true",
  "--set-string", "entraOidc.issuer=https://login.microsoftonline.com/test-tenant/v2.0",
  "--set-string", "entraOidc.tenantId=test-tenant",
  "--set-string", "entraOidc.clientId=test-client",
  "--set-string", "entraOidc.clientSecretName=test-entra-client-v1",
  "--set", "emailOtp.enabled=false",
];
const entraOut = helm(["template", "test-omb", chartDir, ...entraArgs]);
assert(typeof entraOut === "string", "helm template produces output with Entra OIDC enabled");
if (typeof entraOut !== "string") process.exit(1);
const entraDocs = parseManifests(entraOut);
const entraDeploy = entraDocs.find((d) => d.kind === "Deployment");
assert(entraDeploy, "Deployment found with Entra OIDC enabled");
const entraPodSpec = entraDeploy.spec.template.spec;
const entraHarness = entraPodSpec.containers.find((c) => c.name === "harness");
const entraCaddy = entraPodSpec.containers.find((c) => c.name === "caddy");
const entraEnv = Object.fromEntries((entraHarness.env || []).map((e) => [e.name, e.value]));
const expectedEntraEnv = {
  OMB_ENTRA_OIDC_ENABLED: "true",
  OMB_ENTRA_OIDC_ISSUER: "https://login.microsoftonline.com/test-tenant/v2.0",
  OMB_ENTRA_OIDC_TENANT_ID: "test-tenant",
  OMB_ENTRA_OIDC_CLIENT_ID: "test-client",
  OMB_ENTRA_OIDC_CLIENT_PRIVATE_KEY_FILE: "/var/run/secrets/openmausbot/entra/client-key.pem",
  OMB_ENTRA_OIDC_CLIENT_CERTIFICATE_FILE: "/var/run/secrets/openmausbot/entra/client-cert.pem",
  OMB_EMAIL_OTP_ENABLED: "false",
};
for (const [name, value] of Object.entries(expectedEntraEnv)) {
  assert(entraEnv[name] === value, `${name} has the exact enabled value`);
}
const actualEntraEnvNames = Object.keys(entraEnv).filter((name) =>
  name.startsWith("OMB_ENTRA_OIDC_") || name === "OMB_EMAIL_OTP_ENABLED"
).sort();
assert(JSON.stringify(actualEntraEnvNames) === JSON.stringify(Object.keys(expectedEntraEnv).sort()),
  "enabled render has exactly the contracted Entra and email OTP environment names");
assert(entraEnv.OMB_PUBLIC_URL === "https://maus.example.com", "publicURL remains the callback origin");
assert(!Object.keys(entraEnv).some((name) => name.includes("CALLBACK")), "no callback URL environment setting");
assert(!("OMB_SIGNIN_EMAILS" in entraEnv), "no OMB_SIGNIN_EMAILS when enabled");
assert(!("OMB_SIGNIN_MEMBER_EMAILS" in entraEnv), "no OMB_SIGNIN_MEMBER_EMAILS when enabled");
assert((entraHarness.env || []).every((e) => e.valueFrom === undefined), "no environment valueFrom or secretKeyRef");
assert(!entraOut.includes("secretKeyRef"), "render contains no secretKeyRef");
assert(!entraDocs.some((d) => d.kind === "Secret"), "chart creates no inline Secret");

const entraClientVolume = entraPodSpec.volumes.find((v) => v.name === "entra-oidc-client");
assert(entraClientVolume?.secret?.secretName === "test-entra-client-v1", "external client Secret name");
assert(entraClientVolume.secret.defaultMode === 0o440 || entraClientVolume.secret.defaultMode === 440,
  "client Secret defaultMode = 0440");
assert(entraClientVolume.secret.items.length === 2, "client Secret projects exactly two items");
assert(JSON.stringify(entraClientVolume.secret.items) === JSON.stringify([
  { key: "client-key.pem", path: "client-key.pem", mode: 440 },
  { key: "client-cert.pem", path: "client-cert.pem", mode: 440 },
]), "client Secret projects only the key and certificate with mode 0440");
assert(!entraPodSpec.volumes.some((v) => v.name === "entra-oidc-users"),
  "no Entra users ConfigMap volume when enabled");
assert(!Object.keys(entraEnv).includes("OMB_ENTRA_OIDC_USERS_FILE"),
  "no users file environment setting when enabled");

const entraHarnessMounts = entraHarness.volumeMounts || [];
const entraClientMount = entraHarnessMounts.find((v) => v.name === "entra-oidc-client");
assert(entraClientMount?.mountPath === "/var/run/secrets/openmausbot/entra" && entraClientMount.readOnly === true,
  "harness client mount path and readOnly");
assert(!entraHarnessMounts.some((v) => v.name === "entra-oidc-users"),
  "no Entra users mount in harness when enabled");
const entraCaddyMounts = entraCaddy.volumeMounts || [];
assert(!entraCaddyMounts.some((v) => v.name.startsWith("entra-oidc-")), "no Entra mounts in Caddy when enabled");
assert(entraDeploy.spec.replicas === 1 && entraDeploy.spec.strategy?.type === "Recreate",
  "Entra render preserves one replica and Recreate");
const entraPvc = entraDocs.find((d) => d.kind === "PersistentVolumeClaim");
assert(entraPvc.spec.accessModes.includes("ReadWriteOnce"), "Entra render preserves RWO storage");

console.log("--- negative: every required Entra OIDC value ---");
for (const field of ["issuer", "tenantId", "clientId", "clientSecretName"]) {
  const missing = helm([
    "template", "test-omb", chartDir,
    ...entraArgs,
    "--set-string", `entraOidc.${field}=`,
  ]);
  if (typeof missing === "object" && missing.status) {
    assert(missing.stderr.includes(`entraOidc.${field} is required`), `fails when entraOidc.${field} is missing`);
  } else {
    assert(false, `expected failure for missing entraOidc.${field}`);
  }
}

console.log("--- negative: Entra issuer and tenant mismatch ---");
const issuerMismatch = helm([
  "template", "test-omb", chartDir,
  ...entraArgs,
  "--set-string", "entraOidc.issuer=https://login.microsoftonline.com/other-tenant/v2.0",
]);
if (typeof issuerMismatch === "object" && issuerMismatch.status) {
  assert(issuerMismatch.stderr.includes("tenant must match entraOidc.tenantId"), "fails when issuer tenant differs from tenantId");
} else {
  assert(false, "expected failure for issuer and tenant mismatch");
}
const issuerForm = helm([
  "template", "test-omb", chartDir,
  ...entraArgs,
  "--set-string", "entraOidc.issuer=https://login.microsoftonline.com/test-tenant/v2.0/",
]);
if (typeof issuerForm === "object" && issuerForm.status) {
  assert(issuerForm.stderr.includes("entraOidc.issuer must be exactly"), "fails when issuer has a trailing slash");
} else {
  assert(false, "expected failure for non-exact issuer form");
}

console.log("--- negative: Entra with non-HTTPS publicURL ---");
const entraHttp = helm([
  "template", "test-omb", chartDir,
  ...entraArgs,
  "--set", "publicURL=http://maus.example.com",
]);
if (typeof entraHttp === "object" && entraHttp.status) {
  assert(entraHttp.stderr.includes("publicURL must start with https://"), "fails for non-HTTPS publicURL with Entra enabled");
} else {
  assert(false, "expected failure for Entra with non-HTTPS publicURL");
}

console.log("--- negative: Entra with email OTP enabled ---");
const entraEmailOtp = helm([
  "template", "test-omb", chartDir,
  ...entraArgs,
  "--set", "emailOtp.enabled=true",
]);
if (typeof entraEmailOtp === "object" && entraEmailOtp.status) {
  assert(entraEmailOtp.stderr.includes("emailOtp.enabled must be false"), "fails when email OTP remains enabled");
} else {
  assert(false, "expected failure for Entra with email OTP enabled");
}

console.log("--- image.digest support ---");
const digestOut = helm([
  "template", "test-omb", chartDir,
  "--set", "publicURL=https://maus.example.com",
  "--set", "image.digest=sha256:abc123def456",
]);
assert(typeof digestOut === "string", "helm template (digest) produces output");
if (typeof digestOut !== "string") process.exit(1);
const digestDocs = parseManifests(digestOut);
const digestDeploy = digestDocs.find((d) => d.kind === "Deployment");
assert(digestDeploy, "Deployment found with digest");
const digestHarness = digestDeploy.spec.template.spec.containers.find((c) => c.name === "harness");
assert(digestHarness.image === "ghcr.io/milind-soni/openmausbot@sha256:abc123def456",
  "harness image uses repository@digest when image.digest is set");
assert(!digestHarness.image.includes(":latest"), "harness image does not include :tag when digest is set");

// Verify digest does not appear as image.tag
const digestTagOut = helm([
  "template", "test-omb", chartDir,
  "--set", "publicURL=https://maus.example.com",
  "--set", "image.tag=sha256:abc123def456",
]);
assert(typeof digestTagOut === "string", "helm template (digest-as-tag) produces output");
if (typeof digestTagOut !== "string") process.exit(1);
const digestTagDocs = parseManifests(digestTagOut);
const digestTagDeploy = digestTagDocs.find((d) => d.kind === "Deployment");
assert(digestTagDeploy, "Deployment found with digest-as-tag");
const digestTagHarness = digestTagDeploy.spec.template.spec.containers.find((c) => c.name === "harness");
assert(digestTagHarness.image === "ghcr.io/milind-soni/openmausbot:sha256:abc123def456",
  "digest passed as image.tag renders as repository:tag (not repository@digest)");

console.log("--- fixture kustomization render ---");
const fixtureDir = resolve(chartDir, "fixture");
const kustomizationTmpl = readFileSync(resolve(fixtureDir, "kustomization.yaml.tmpl"), "utf-8");
const renderedKustomization = kustomizationTmpl.replace(
  "${CONTROLLER_IMAGE_DIGEST}",
  "sha256:feedfacecafebabedeadbeefc0ffee1234567890abcdef1234567890abcdef12",
);
const kustomization = yaml.parse(renderedKustomization);
assert(kustomization.apiVersion === "kustomize.config.k8s.io/v1beta1", "kustomization apiVersion");
assert(kustomization.kind === "Kustomization", "kustomization kind");
assert(kustomization.namespace === "omb-computer-fixture", "kustomization namespace = omb-computer-fixture");

const resources = kustomization.resources || [];
assert(resources.length === 8, "kustomization has exactly 8 resources");
assert(resources.some((r) => r.endsWith("service_account.yaml")), "includes service_account.yaml");
assert(resources.some((r) => r.endsWith("role.yaml")), "includes role.yaml");
assert(resources.some((r) => r.endsWith("role_binding.yaml")), "includes role_binding.yaml");
assert(resources.some((r) => r.endsWith("legacy_service_account.yaml")), "includes isolated legacy service account");
assert(resources.some((r) => r.endsWith("legacy_role.yaml")), "includes isolated legacy Role");
assert(resources.some((r) => r.endsWith("legacy_role_binding.yaml")), "includes isolated legacy RoleBinding");
assert(resources.some((r) => r.endsWith("legacy_deployment.yaml")), "includes isolated legacy Deployment");
assert(resources.some((r) => r.endsWith("deployment.yaml")), "includes deployment.yaml");
const legacyServiceAccount = yaml.parse(readFileSync(resolve(chartDir, "../../packages/computer-controller/config/legacy_service_account.yaml"), "utf8"));
const legacyDeployment = yaml.parse(readFileSync(resolve(chartDir, "../../packages/computer-controller/config/legacy_deployment.yaml"), "utf8"));
assert(legacyServiceAccount.automountServiceAccountToken === true, "legacy ServiceAccount automounts its startup token");
assert(legacyDeployment.spec.template.spec.automountServiceAccountToken === true, "legacy Deployment automounts its startup token");
assert(legacyDeployment.spec.template.spec.serviceAccountName === "legacy-computer-controller", "legacy Deployment uses its isolated RBAC identity");
assert(!resources.some((r) => r.includes("computerclasses")), "does NOT include CRDs");
assert(!resources.some((r) => r.includes("computers")), "does NOT include Computer CRDs");

const images = kustomization.images || [];
assert(images.length === 1, "kustomization has exactly 1 image override");
assert(images[0].name === "ghcr.io/openmausbot/computer-controller", "image name matches controller");
assert(images[0].newName === "620712484131.dkr.ecr.us-east-1.amazonaws.com/syst/openmausbot/controller",
  "image newName is ECR repository");
assert(images[0].digest === "sha256:feedfacecafebabedeadbeefc0ffee1234567890abcdef1234567890abcdef12",
  "image digest is pinned from envsubst");

console.log("--- fixture computerclasses render ---");
const computerClassesTmpl = readFileSync(resolve(fixtureDir, "computerclasses.yaml.tmpl"), "utf-8");
const renderedClasses = computerClassesTmpl
  .replace("${STORAGE_CLASS_NAME}", "gp3")
  .replace("${QUAL_BUCKET}", "qual-bucket")
  .replace("${QUAL_PREFIX}", "qual/prefix")
  .replace("${IRSA_ROLE_ARN}", "arn:aws:iam::123456789012:role/qual-role");
const classDocs = renderedClasses.split("---\n")
  .map((raw) => raw.trim())
  .filter(Boolean)
  .map((raw) => {
    try { return yaml.parse(raw); } catch { return null; }
  })
  .filter(Boolean);

assert(classDocs.length === 2, "computerclasses.yaml.tmpl produces 2 documents");

const s3Class = classDocs.find((d) => d.kind === "ComputerClass" && d.metadata.name === "linux-desktop-s3");
assert(s3Class, "S3 ComputerClass found");
assert(s3Class.metadata.namespace === "omb-computer-fixture", "S3 ComputerClass namespace");
assert(s3Class.spec.persistence.mode === "S3", "S3 ComputerClass mode = S3");
assert(s3Class.spec.persistence.s3.bucket === "qual-bucket", "S3 ComputerClass bucket from envsubst");
assert(s3Class.spec.persistence.s3.prefix === "qual/prefix", "S3 ComputerClass prefix from envsubst");
assert(s3Class.spec.persistence.s3.region === "us-east-1", "S3 ComputerClass region = us-east-1");
assert(s3Class.spec.persistence.s3.serviceAccountName === "omb-computer-fixture-s3",
  "S3 ComputerClass serviceAccountName");

const s3Sa = classDocs.find((d) => d.kind === "ServiceAccount");
assert(s3Sa, "S3 ServiceAccount found");
assert(s3Sa.metadata.name === "omb-computer-fixture-s3", "S3 ServiceAccount name");
assert(s3Sa.metadata.namespace === "omb-computer-fixture", "S3 ServiceAccount namespace");
assert(s3Sa.metadata.annotations["eks.amazonaws.com/role-arn"] === "arn:aws:iam::123456789012:role/qual-role",
  "S3 ServiceAccount IRSA annotation from envsubst");

// Verify gateway image digest is hardcoded (not templated)
const gatewayImage = "620712484131.dkr.ecr.us-east-1.amazonaws.com/syst/openmausbot/gateway@sha256:0375409b6f5f5e5fd46050450de0a7c7db725139d8eb4b7f72aa6dfed650a006";
assert(s3Class.spec.image === gatewayImage, "S3 ComputerClass gateway image is hardcoded");

console.log("");
console.log(`=== Results: ${passed} passed, ${failed} failed ===`);
if (failed > 0) process.exit(1);