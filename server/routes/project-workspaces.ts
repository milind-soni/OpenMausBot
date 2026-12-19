import * as k8s from "@kubernetes/client-node";
import { z } from "zod";
import { personKey } from "../person-key.ts";
import { resolveGatewayToken, tokenHash } from "../kubernetes-computer.ts";
import { admissionResponse, projectAdmissionOptionsFromEnv } from "../project-admission.ts";
import {
  KubernetesProjectWorkspaceStore,
  ProjectWorkspaceError,
  ProjectWorkspaceService,
  projectComputerResponse,
  type ProjectCaller,
} from "../project-workspaces.ts";
import { PASS, type RouteHandler } from "./table.ts";

const createSchema = z.object({ task: z.string().regex(/^[a-z0-9](?:[-a-z0-9]{0,62}[a-z0-9])?$/) }).strict();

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
    if (!namespace || !classRef) throw new ProjectWorkspaceError(503, "Project workspaces are not configured");
    const kubeConfig = new k8s.KubeConfig();
    kubeConfig.loadFromDefault();
    service = new ProjectWorkspaceService({
      store: new KubernetesProjectWorkspaceStore(kubeConfig, namespace),
      classRef,
      gatewayTokenHash: async name => tokenHash(await resolveGatewayToken({ label: name })),
    });
    const idleTimer = setInterval(() => {
      void service?.stopIdle().catch(error => console.error("Project idle stop failed", error));
    }, 60_000);
    idleTimer.unref();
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
    if (!match) return PASS;
    if (!service && !projectWorkspacesEnabled()) return PASS;
    if (context.method !== "POST") return context.json(context.res, 405, { error: "method not allowed" });
    if (!String(context.req.headers["content-type"] ?? "").toLowerCase().startsWith("application/json")) {
      return context.json(context.res, 415, { error: "content-type must be application/json" });
    }
    const parsed = createSchema.safeParse(await context.readBody(context.req));
    if (!parsed.success) return context.json(context.res, 400, { error: "Provide only a lowercase DNS-label task; image, class, user and paths are controlled by the API" });
    try {
      const result = await ensureService().create(caller(context.auth), match[1]!, parsed.data);
      context.res.setHeader("cache-control", "private, no-store");
      return context.json(context.res, result.status, { computer: projectComputerResponse(result.computer) });
    } catch (error) {
      if (error instanceof ProjectWorkspaceError) return context.json(context.res, error.status, { error: error.message });
      throw error;
    }
  };
}
