import { readFile } from "node:fs/promises";
import { request } from "node:https";

const SERVICE_ACCOUNT = "/var/run/secrets/kubernetes.io/serviceaccount";

export interface ProjectActivityReporter {
  report(): void;
}

interface ReporterOptions {
  now?: () => number;
  minimumIntervalMs?: number;
  patch: (activityAt: string) => Promise<void>;
  onError?: (error: unknown) => void;
}

export function createProjectActivityReporter(options: ReporterOptions): ProjectActivityReporter {
  const now = options.now ?? Date.now;
  const minimumIntervalMs = options.minimumIntervalMs ?? 30_000;
  let lastAttempt = Number.NEGATIVE_INFINITY;
  let pending = false;
  return {
    report() {
      const at = now();
      if (pending || at - lastAttempt < minimumIntervalMs) return;
      lastAttempt = at;
      pending = true;
      void options.patch(new Date(at).toISOString()).catch(error => options.onError?.(error)).finally(() => { pending = false; });
    },
  };
}

export function projectActivityReporterFromEnv(env: NodeJS.ProcessEnv = process.env): ProjectActivityReporter | undefined {
  const name = env.OMB_PROJECT_COMPUTER_NAME;
  const namespace = env.OMB_PROJECT_COMPUTER_NAMESPACE;
  if (!name || !namespace) return undefined;
  return createProjectActivityReporter({
    patch: activityAt => patchKubernetesActivity(name, namespace, activityAt, env),
    onError: error => console.error("Project activity update failed:", error instanceof Error ? error.message : String(error)),
  });
}

async function patchKubernetesActivity(name: string, namespace: string, activityAt: string, env: NodeJS.ProcessEnv): Promise<void> {
  const host = env.KUBERNETES_SERVICE_HOST;
  if (!host) throw new Error("KUBERNETES_SERVICE_HOST is not set");
  const port = env.KUBERNETES_SERVICE_PORT_HTTPS ?? env.KUBERNETES_SERVICE_PORT ?? "443";
  const [token, ca] = await Promise.all([
    readFile(`${SERVICE_ACCOUNT}/token`, "utf8"),
    readFile(`${SERVICE_ACCOUNT}/ca.crt`),
  ]);
  const body = JSON.stringify([{ op: "add", path: "/status/lastActivityAt", value: activityAt }]);
  const url = new URL(`https://${host.includes(":") ? `[${host}]` : host}:${port}/apis/mausbot.io/v1alpha1/namespaces/${encodeURIComponent(namespace)}/computers/${encodeURIComponent(name)}/status`);
  await new Promise<void>((resolve, reject) => {
    const req = request(url, {
      method: "PATCH",
      ca,
      headers: {
        authorization: `Bearer ${token.trim()}`,
        "content-type": "application/json-patch+json",
        "content-length": Buffer.byteLength(body),
      },
    }, res => {
      res.resume();
      res.on("end", () => {
        if (res.statusCode !== undefined && res.statusCode >= 200 && res.statusCode < 300) resolve();
        else reject(new Error(`Kubernetes activity patch returned ${res.statusCode ?? "no status"}`));
      });
    });
    req.on("error", reject);
    req.end(body);
  });
}
