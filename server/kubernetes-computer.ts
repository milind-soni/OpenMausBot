import { createHash, randomBytes } from "node:crypto";
import { readFile, mkdir } from "node:fs/promises";
import { join } from "node:path";

import { DATA_DIR } from "./config.ts";
import { writeFileAtomic } from "./atomic.ts";
import { mcpStdioServer } from "./mcp-gate-config.ts";
import { wholeScreenshot } from "./container-computer.ts";
import type {
  ContainerComputerStatus,
  ContainerExecResult,
  ContainerRuntimeStatus,
  LocalVmTarget,
} from "./container-computer.ts";

function requiredEnv(name: string): string {
  const value = process.env[name];
  if (!value) throw Object.assign(new Error(`${name} is required when OMB_COMPUTER_PROVIDER=kubernetes`), { status: 500 });
  return value;
}

function computerClass(): string {
  return requiredEnv("OMB_COMPUTER_CLASS");
}

function computerNamespace(): string {
  return requiredEnv("OMB_COMPUTER_NAMESPACE");
}

const CONTAINER_PREFIX = "omb-bot";

export function kubernetesResourceName(target: LocalVmTarget): string {
  return `${CONTAINER_PREFIX}-${target.label}`;
}

const TOKEN_DIR = join(DATA_DIR, "computer-gateway-tokens");

function tokenFilePath(label: string): string {
  return join(TOKEN_DIR, `${label}.json`);
}

interface StoredToken {
  token: string;
  createdAt: string;
}

async function ensureTokenDir(): Promise<void> {
  await mkdir(TOKEN_DIR, { recursive: true, mode: 0o700 });
}

/** 32 random bytes encoded as base64url is always 43 characters. */
const TOKEN_BASE64URL_LENGTH = 43;

function isValidToken(token: string): boolean {
  return typeof token === "string" && token.length === TOKEN_BASE64URL_LENGTH && /^[A-Za-z0-9\-_]+$/.test(token);
}

/** Per-target promise queue so concurrent calls for the same bot serialize token creation. */
const tokenQueues = new Map<string, Promise<string>>();

export async function resolveGatewayToken(target: LocalVmTarget): Promise<string> {
  const label = target.label;
  const filePath = tokenFilePath(label);

  // Enter the per-target queue: only one creation at a time per bot.
  const previous = tokenQueues.get(label);
  if (previous) {
    // Wait for the in-flight operation, then re-read the stored token.
    await previous;
    // Validate the stored token after the queue.
    try {
      const stored: StoredToken = JSON.parse(await readFile(filePath, "utf8"));
      if (isValidToken(stored.token)) {
        return stored.token;
      }
    } catch {
    }
    // If the stored token is invalid, fall through to create a new one.
  }

  const promise = resolveGatewayTokenInner(label, filePath);
  tokenQueues.set(label, promise);
  try {
    return await promise;
  } finally {
    // Clean up the queue entry only if it is still ours.
    if (tokenQueues.get(label) === promise) {
      tokenQueues.delete(label);
    }
  }
}

async function resolveGatewayTokenInner(_label: string, filePath: string): Promise<string> {
  await ensureTokenDir();

  try {
    const stored: StoredToken = JSON.parse(await readFile(filePath, "utf8"));
    if (isValidToken(stored.token)) {
      return stored.token;
    }
  } catch {
  }

  const raw = randomBytes(32).toString("base64url");
  const stored: StoredToken = { token: raw, createdAt: new Date().toISOString() };
  const data = JSON.stringify(stored);
  await writeFileAtomic(filePath, data, { mode: 0o600 });
  return raw;
}

export function tokenHash(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

interface K8sComputerSpec {
  classRef: string;
  owner: { kind: "bot"; id: string };
  desiredState: "Running" | "Stopped";
  persistence: { claimName: string };
  gatewayTokenHash: string;
}

interface K8sComputerStatus {
  phase: "Pending" | "Ready" | "Stopped" | "Failed" | "Terminating";
  observedGeneration?: number;
  podName?: string;
  endpoint?: string;
  conditions?: Array<{ type: string; status: string; reason?: string; message?: string }>;
}

interface K8sComputerCR {
  apiVersion: string;
  kind: string;
  metadata: {
    name: string;
    namespace: string;
    generation?: number;
    uid?: string;
    resourceVersion?: string;
  };
  spec: K8sComputerSpec;
  status?: K8sComputerStatus;
}

import * as k8s from "@kubernetes/client-node";

let _customObjectsApi: k8s.CustomObjectsApi | null = null;

function getCustomObjectsApi(): k8s.CustomObjectsApi {
  if (_customObjectsApi) return _customObjectsApi;
  const kc = new k8s.KubeConfig();
  kc.loadFromDefault();
  _customObjectsApi = kc.makeApiClient(k8s.CustomObjectsApi);
  return _customObjectsApi;
}

const GROUP = "mausbot.io";
const VERSION = "v1alpha1";
const PLURAL = "computers";

/**
 * Read the HTTP status from a @kubernetes/client-node error.
 * @kubernetes/client-node@2.0.2 ApiException stores it in `code`;
 * earlier versions used `statusCode`. Accept both.
 */
function k8sStatus(err: unknown): number | undefined {
  const e = err as { code?: number; statusCode?: number };
  return e.code ?? e.statusCode;
}

async function getCR(name: string): Promise<K8sComputerCR | null> {
  const api = getCustomObjectsApi();
  try {
    const res = await api.getNamespacedCustomObject({
      group: GROUP,
      version: VERSION,
      namespace: computerNamespace(),
      plural: PLURAL,
      name,
    });
    return res as unknown as K8sComputerCR;
  } catch (err: unknown) {
    const status = k8sStatus(err);
    if (status === 404) return null;
    const k8sErr = err as { response?: { body?: { message?: string } } };
    throw Object.assign(
      new Error(`Kubernetes API error reading CR ${name}: ${k8sErr.response?.body?.message ?? status ?? String(err)}`),
      { status: 502 },
    );
  }
}

async function createCR(spec: K8sComputerSpec, name: string): Promise<void> {
  const api = getCustomObjectsApi();
  const body: K8sComputerCR = {
    apiVersion: `${GROUP}/${VERSION}`,
    kind: "Computer",
    metadata: { name, namespace: computerNamespace() },
    spec,
  };
  try {
    await api.createNamespacedCustomObject({
      group: GROUP,
      version: VERSION,
      namespace: computerNamespace(),
      plural: PLURAL,
      body,
    });
  } catch (err: unknown) {
    const status = k8sStatus(err);
    const k8sErr = err as { response?: { body?: { message?: string } } };
    throw Object.assign(
      new Error(`Kubernetes API error creating CR ${name}: ${k8sErr.response?.body?.message ?? status ?? String(err)}`),
      { status: 502 },
    );
  }
}

async function patchCR(name: string, patch: Partial<K8sComputerSpec>): Promise<void> {
  const api = getCustomObjectsApi();
  try {
    await api.patchNamespacedCustomObject({
      group: GROUP,
      version: VERSION,
      namespace: computerNamespace(),
      plural: PLURAL,
      name,
      body: Object.entries(patch).map(([key, value]) => ({ op: "replace", path: `/spec/${key}`, value })),
    });
  } catch (err: unknown) {
    const status = k8sStatus(err);
    const k8sErr = err as { response?: { body?: { message?: string } } };
    throw Object.assign(
      new Error(`Kubernetes API error patching CR ${name}: ${k8sErr.response?.body?.message ?? status ?? String(err)}`),
      { status: 502 },
    );
  }
}

async function deleteCR(name: string): Promise<void> {
  const api = getCustomObjectsApi();
  try {
    await api.deleteNamespacedCustomObject({
      group: GROUP,
      version: VERSION,
      namespace: computerNamespace(),
      plural: PLURAL,
      name,
    });
  } catch (err: unknown) {
    const status = k8sStatus(err);
    if (status === 404) return;
    const k8sErr = err as { response?: { body?: { message?: string } } };
    throw Object.assign(
      new Error(`Kubernetes API error deleting CR ${name}: ${k8sErr.response?.body?.message ?? status ?? String(err)}`),
      { status: 502 },
    );
  }
}

async function gatewayFetch(
  endpoint: string,
  token: string,
  path: string,
  options: { method?: string; body?: unknown; timeout?: number } = {},
): Promise<Response> {
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), options.timeout ?? 30_000);
  try {
    const res = await fetch(`${endpoint}${path}`, {
      method: options.method ?? "GET",
      headers: {
        Authorization: `Bearer ${token}`,
        ...(options.body ? { "Content-Type": "application/json" } : {}),
      },
      body: options.body ? JSON.stringify(options.body) : undefined,
      signal: controller.signal,
    });
    return res;
  } finally {
    clearTimeout(timeoutId);
  }
}

interface CapabilitiesResponse {
  protocolVersion: number;
}

async function gatewayCapabilities(endpoint: string, token: string): Promise<CapabilitiesResponse | null> {
  try {
    const res = await gatewayFetch(endpoint, token, "/v1/capabilities", { timeout: 10_000 });
    if (!res.ok) return null;
    const body = (await res.json()) as CapabilitiesResponse;
    return body.protocolVersion === 1 ? body : null;
  } catch {
    return null;
  }
}

export async function kubernetesComputerStatus(
  target: LocalVmTarget,
  options: { probeDesktop?: boolean } = {},
): Promise<ContainerComputerStatus> {
  assertValidTarget(target);
  return readKubernetesComputerStatus(target, options);
}

async function readKubernetesComputerStatus(
  target: LocalVmTarget,
  options: { probeDesktop?: boolean } = {},
): Promise<ContainerComputerStatus> {
  const name = kubernetesResourceName(target);
  const cr = await getCR(name);

  const empty = emptyKubernetesStatus(target);
  if (!cr) return empty;

  const phase = cr.status?.phase ?? "Pending";
  const endpoint = cr.status?.endpoint ?? "";

  const container: "running" | "stopped" | "missing" =
    phase === "Ready" ? "running" :
    phase === "Stopped" ? "stopped" :
    "missing";

  const ready = phase === "Ready";
  const resumable = phase === "Stopped";

  const serviceHost = endpoint ? new URL(endpoint).hostname : "";
  const viewerUrl = serviceHost ? `http://${serviceHost}:6901/vnc.html` : "";

  let desktopError: string | null = null;
  if (phase === "Failed") {
    const failedCondition = cr.status?.conditions?.find((c) => c.type === "Ready" && c.status === "False");
    desktopError = failedCondition?.message ?? "Kubernetes Computer is in Failed phase";
  }

  let probeDesktopReady = ready;
  if (ready && endpoint && options.probeDesktop !== false) {
    const token = await resolveGatewayToken(target);
    const caps = await gatewayCapabilities(endpoint, token);
    probeDesktopReady = caps !== null;
    if (!probeDesktopReady) {
      desktopError = "Gateway capabilities probe failed";
    }
  }

  return {
    platform: process.platform,
    runtime: "kubernetes",
    available: ["kubernetes"],
    daemonUp: true,
    image: true,
    imageMatches: true,
    managed: true,
    container,
    network: "cluster",
    security: "hardened",
    persistence: "durable",
    desktopReady: probeDesktopReady,
    desktop_error: desktopError,
    resumable,
    create_supported: true,
    ready: probeDesktopReady && ready,
    problem: phase === "Pending" ? "Kubernetes Computer is provisioning" :
      phase === "Failed" ? (desktopError ?? "Kubernetes Computer failed") :
      !ready ? "Kubernetes Computer is not ready" :
      !probeDesktopReady ? "Desktop is not ready yet" :
      null,
    image_ref: "",
    image_id: null,
    base_image_ref: "",
    driver_version: "",
    container_name: name,
    target_key: target.key,
    workspace_path: "",
    workspace_guest_path: "/home/cua/workspace",
    viewer_port: 6901,
    viewer_url: viewerUrl,
    viewer_host: serviceHost || undefined,
    endpoint: endpoint || undefined,
  };
}

function emptyKubernetesStatus(target: LocalVmTarget): ContainerComputerStatus {
  return {
    platform: process.platform,
    runtime: "kubernetes",
    available: ["kubernetes"],
    daemonUp: true,
    image: true,
    imageMatches: true,
    managed: false,
    container: "missing",
    network: "cluster",
    security: "hardened",
    persistence: "durable",
    desktopReady: false,
    desktop_error: null,
    create_supported: true,
    resumable: false,
    ready: false,
    problem: null,
    image_ref: "",
    image_id: null,
    base_image_ref: "",
    driver_version: "",
    container_name: kubernetesResourceName(target),
    target_key: target.key,
    workspace_path: "",
    workspace_guest_path: "/home/cua/workspace",
    viewer_port: 6901,
    viewer_url: "",
  };
}

export type KubernetesAction = "run" | "start" | "stop" | "remove";

function assertValidTarget(target: LocalVmTarget): void {
  if (!target.botId) {
    throw Object.assign(
      new Error("Kubernetes provider requires a per-bot target with botId; shared/pool targets are not supported"),
      { status: 409 },
    );
  }
  if (!/^bot:[0-9a-f]{64}$/.test(target.key)) {
    throw Object.assign(
      new Error(`Kubernetes provider requires target key matching bot:<64 lowercase hex>, got: ${target.key}`),
      { status: 409 },
    );
  }
}

export async function kubernetesComputerAction(
  action: KubernetesAction,
  target: LocalVmTarget,
): Promise<ContainerComputerStatus> {
  assertValidTarget(target);

  const name = kubernetesResourceName(target);
  const cls = computerClass();

  if (action === "remove") {
    const cr = await getCR(name);
    if (!cr) return emptyKubernetesStatus(target);
    await deleteCR(name);
    return emptyKubernetesStatus(target);
  }

  if (action === "stop") {
    await patchCR(name, { desiredState: "Stopped" });
    return readKubernetesComputerStatus(target);
  }

  const token = await resolveGatewayToken(target);
  const tokenHashHex = tokenHash(token);
  const claimName = name;

  const spec: K8sComputerSpec = {
    classRef: cls,
    owner: { kind: "bot", id: target.botId! },
    desiredState: "Running",
    persistence: { claimName },
    gatewayTokenHash: tokenHashHex,
  };

  const existing = await getCR(name);
  if (existing) {
    await patchCR(name, {
      classRef: cls,
      gatewayTokenHash: tokenHashHex,
      desiredState: "Running",
    });
  } else {
    await createCR(spec, name);
  }

  return readKubernetesComputerStatus(target);
}

export async function kubernetesExec(
  target: LocalVmTarget,
  command: string,
  options: { timeoutSeconds?: number } = {},
): Promise<ContainerExecResult> {
  assertValidTarget(target);

  if (!command.trim()) throw Object.assign(new Error("command is required"), { status: 400 });
  if (command.length > 20_000) throw Object.assign(new Error("command is too long"), { status: 400 });

  const status = await readKubernetesComputerStatus(target);
  if (!status.ready || !status.desktopReady) {
    throw Object.assign(new Error(status.problem ?? "Kubernetes Computer is not ready"), { status: 409 });
  }

  const endpoint = status.endpoint;
  if (!endpoint) throw Object.assign(new Error("Kubernetes Computer has no endpoint"), { status: 502 });

  const token = await resolveGatewayToken(target);
  const seconds = Math.min(Math.max(Math.floor(options.timeoutSeconds ?? 60), 1), 300);

  const res = await gatewayFetch(endpoint, token, "/v1/exec", {
    method: "POST",
    body: { command, timeoutSeconds: seconds },
    timeout: (seconds + 20) * 1000,
  });

  if (!res.ok) {
    const text = await res.text().catch(() => "unknown error");
    throw Object.assign(new Error(`Gateway exec failed: ${text}`), { status: 502 });
  }

  const result = (await res.json()) as {
    exitCode: number;
    stdout: string;
    stderr: string;
    timedOut?: boolean;
  };

  return {
    exitCode: result.exitCode,
    stdout: result.stdout ?? "",
    stderr: result.stderr ?? "",
    timedOut: result.timedOut ?? false,
  };
}

export async function kubernetesScreenshot(target: LocalVmTarget): Promise<string> {
  assertValidTarget(target);

  const status = await readKubernetesComputerStatus(target);
  if (!status.ready || !status.desktopReady) {
    throw Object.assign(new Error(status.problem ?? "Kubernetes Computer is not ready"), { status: 409 });
  }

  const endpoint = status.endpoint;
  if (!endpoint) throw Object.assign(new Error("Kubernetes Computer has no endpoint"), { status: 502 });

  const token = await resolveGatewayToken(target);
  const res = await gatewayFetch(endpoint, token, "/v1/screenshot", {
    method: "POST",
    timeout: 30_000,
  });

  if (!res.ok) {
    throw Object.assign(new Error("Gateway screenshot failed"), { status: 502 });
  }

  const contentType = res.headers.get("content-type") ?? "";
  const isPng = contentType.includes("png");
  const isJpeg = contentType.includes("jpeg");

  if (!isPng && !isJpeg) {
    throw Object.assign(new Error("Gateway returned unexpected content type for screenshot"), { status: 502 });
  }

  const buffer = Buffer.from(await res.arrayBuffer());
  const checked = wholeScreenshot(buffer);
  if (!checked.ok) {
    throw Object.assign(new Error("Gateway returned an incomplete screenshot"), { status: 502 });
  }

  const format = checked.mime === "image/jpeg" ? "jpeg" : "png";
  return `data:image/${format};base64,${buffer.toString("base64")}`;
}

export interface KubernetesMcpDescriptor {
  command: string;
  args: string[];
  env: Record<string, string>;
}

export async function kubernetesMcp(target: LocalVmTarget): Promise<KubernetesMcpDescriptor> {
  assertValidTarget(target);

  const status = await readKubernetesComputerStatus(target);
  const endpoint = status.endpoint;
  if (!endpoint) {
    throw Object.assign(new Error("Kubernetes Computer has no endpoint; create or start it first"), { status: 409 });
  }

  const token = await resolveGatewayToken(target);
  const url = `${endpoint}/v1/mcp`;

  const spec = { type: "http", url, headers: { Authorization: `Bearer ${token}` } };
  const descriptor = mcpStdioServer(spec);
  if (!descriptor) {
    throw Object.assign(new Error("Failed to create MCP descriptor for Kubernetes Computer"), { status: 500 });
  }

  return descriptor as KubernetesMcpDescriptor;
}

export async function kubernetesComputerExists(target: LocalVmTarget): Promise<boolean> {
  assertValidTarget(target);
  const name = kubernetesResourceName(target);
  const cr = await getCR(name);
  return cr !== null;
}

export function kubernetesRuntimeStatus(): ContainerRuntimeStatus {
  return {
    runtime: "kubernetes",
    available: ["kubernetes"],
    daemonUp: true,
  };
}