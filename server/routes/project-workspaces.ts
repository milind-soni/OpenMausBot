import * as k8s from "@kubernetes/client-node";
import { z } from "zod";
import { personKey } from "../person-key.ts";
import { resolveGatewayToken, tokenHash } from "../kubernetes-computer.ts";
import { admissionResponse, projectAdmissionOptionsFromEnv } from "../project-admission.ts";
import { createForgejoClient, ForgejoError } from "../forgejo/client.ts";
import { createProjectForgejoLifecycle } from "../project-forgejo.ts";
import {
  KubernetesProjectWorkspaceStore,
  ProjectWorkspaceError,
  ProjectWorkspaceService,
  projectComputerResponse,
  type ProjectCaller,
} from "../project-workspaces.ts";
import { PASS, type RouteHandler } from "./table.ts";

const createSchema = z.object({ task: z.string().regex(/^[a-z0-9](?:[-a-z0-9]{0,62}[a-z0-9])?$/) }).strict();
const commitSchema = z.object({
  message: z.string().max(1000).regex(/^[^\0\r\n]*\S[^\0\r\n]*$/),
  author: z.object({ name: z.string().max(200).regex(/^[^\0\r\n]*\S[^\0\r\n]*$/), email: z.string().email().max(320) }).strict().optional(),
}).strict();
const cleanupSchema = z.object({}).strict();

function forgejoCredential(req: Parameters<RouteHandler>[0]["req"]): string | undefined {
  const value = req.headers["x-omb-forgejo-credential"];
  return typeof value === "string" ? value : undefined;
}

function forgejoFailure(error: ForgejoError): { status: number; message: string } {
  const status = error.code === "missing-credentials" ? 400
    : error.code === "credentials-revoked" || error.code === "invalid-service-auth" ? 502
      : error.code === "unauthorized-user" || error.code === "permission-denied" || error.code === "unauthorized-client" ? 403
        : error.code === "non-fast-forward" ? 409
          : error.code === "not-found" ? 404
            : error.code === "timeout" || error.code === "service-unavailable" ? 503 : 502;
  return { status, message: error.message };
}

export function projectWorkspacesEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.OMB_PROJECT_WORKSPACES_ENABLED === "true";
}

function caller(auth: Parameters<RouteHandler>[0]["auth"]): ProjectCaller {
  if (auth.kind !== "session") return { person: "" };
  return {
    person: personKey(auth.session),
    authMethod: auth.session.authMethod,
    entraGroups: auth.session.entraGroups,
  };
}

export function createProjectWorkspaceRoutes(deps?: { service: ProjectWorkspaceService }): RouteHandler {
  let service = deps?.service;
  const ensureService = () => {
    if (service) return service;
    const namespace = process.env.OMB_COMPUTER_NAMESPACE;
    const classRef = process.env.OMB_COMPUTER_CLASS;
    const forgejoOrigin = process.env.OMB_FORGEJO_ORIGIN;
    const forgejoServiceToken = process.env.OMB_FORGEJO_SERVICE_TOKEN;
    const forgejoRoot = process.env.OMB_FORGEJO_WORKSPACE_ROOT;
    if (!namespace || !classRef || !forgejoOrigin || !forgejoServiceToken || !forgejoRoot) {
      throw new ProjectWorkspaceError(503, "Project workspaces are not configured");
    }
    const kubeConfig = new k8s.KubeConfig();
    kubeConfig.loadFromDefault();
    const client = createForgejoClient({ origin: forgejoOrigin, serviceToken: forgejoServiceToken });
    service = new ProjectWorkspaceService({
      store: new KubernetesProjectWorkspaceStore(kubeConfig, namespace),
      classRef,
      forgejo: createProjectForgejoLifecycle({ root: forgejoRoot, client }),
      gatewayTokenHash: async name => tokenHash(await resolveGatewayToken({ label: name })),
    });
    return service;
  };
  if (!deps && projectWorkspacesEnabled()) ensureService();
  return async context => {
    if (context.path === "/api/project-admission/computers" && context.method === "POST") {
      if (!projectWorkspacesEnabled()) return context.json(context.res, 404, { error: "Not found" });
      const options = projectAdmissionOptionsFromEnv();
      const body = await context.readBody(context.req);
      return context.json(context.res, 200, admissionResponse(body, options ?? { classRef: "", apiServiceAccount: "", controllerServiceAccount: "", legacyControllerServiceAccount: "" }));
    }
    const match = context.path.match(/^\/api\/projects\/([a-z0-9-]+)\/computers$/);
    const git = context.path.match(/^\/api\/projects\/([a-z0-9-]+)\/computers\/([a-z0-9-]+)\/git$/);
    const cleanup = context.path.match(/^\/api\/projects\/([a-z0-9-]+)\/computers\/cleanup$/);
    if (!match && !git && !cleanup) return PASS;
    if (!service && !projectWorkspacesEnabled()) return PASS;
    if (context.method !== "POST") return context.json(context.res, 405, { error: "method not allowed" });
    if (!String(context.req.headers["content-type"] ?? "").toLowerCase().startsWith("application/json")) {
      return context.json(context.res, 415, { error: "content-type must be application/json" });
    }
    const body = await context.readBody(context.req);
    try {
      context.res.setHeader("cache-control", "private, no-store");
      if (git) {
        const parsed = commitSchema.safeParse(body);
        if (!parsed.success) return context.json(context.res, 400, { error: "Provide only a single-line commit message and optional author" });
        const result = await ensureService().commitAndPush(caller(context.auth), git[1]!, git[2]!, parsed.data, forgejoCredential(context.req));
        return context.json(context.res, 200, result);
      }
      if (cleanup) {
        if (!cleanupSchema.safeParse(body).success) return context.json(context.res, 400, { error: "Cleanup accepts no fields" });
        const result = await ensureService().cleanup(caller(context.auth), cleanup[1]!);
        return context.json(context.res, 200, {
          cleanup: { state: result.cleanup.state, ...(result.cleanup.state === "quarantined" ? { reason: result.cleanup.reason } : {}) },
          deletedComputers: result.deletedComputers,
        });
      }
      const parsed = createSchema.safeParse(body);
      if (!parsed.success) return context.json(context.res, 400, { error: "Provide only a lowercase DNS-label task; image, class, user and paths are controlled by the API" });
      const credential = forgejoCredential(context.req);
      const result = credential === undefined
        ? await ensureService().create(caller(context.auth), match![1]!, parsed.data)
        : await ensureService().create(caller(context.auth), match![1]!, parsed.data, credential);
      return context.json(context.res, result.status, { computer: projectComputerResponse(result.computer) });
    } catch (error) {
      if (error instanceof ProjectWorkspaceError) return context.json(context.res, error.status, { error: error.message });
      if (error instanceof ForgejoError) {
        const failure = forgejoFailure(error);
        return context.json(context.res, failure.status, { error: failure.message });
      }
      throw error;
    }
  };
}
