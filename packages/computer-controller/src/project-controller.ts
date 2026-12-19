import * as k8s from '@kubernetes/client-node';
import {
  reconcileProject,
  projectPvcName,
  type ProjectAction,
  type ProjectK8sClient,
} from './project-reconciler.js';
import { readProjectPvcOrAbsent } from './controller.js';
import { API_VERSION, PROJECT_FINALIZER, type Project, type ProjectStatus } from './types.js';

export interface ProjectControllerOptions {
  namespace: string;
  resyncIntervalMs: number;
  onChange?: () => void;
}

export class ProjectController {
  private kc: k8s.KubeConfig;
  private client: ProjectK8sClient;
  private namespace: string;
  private resyncIntervalMs: number;
  private onChange?: () => void;
  private informer?: k8s.Informer<Project> & k8s.ObjectCache<Project>;
  private queue = new Map<string, (() => void)[]>();
  private processing = new Set<string>();
  private stopped = false;
  private resyncTimer?: ReturnType<typeof setInterval>;

  constructor(kc: k8s.KubeConfig, client: ProjectK8sClient, opts: ProjectControllerOptions) {
    this.kc = kc;
    this.client = client;
    this.namespace = opts.namespace;
    this.resyncIntervalMs = opts.resyncIntervalMs;
    this.onChange = opts.onChange;
  }

  async start(): Promise<void> {
    const path = `/apis/${API_VERSION}/namespaces/${this.namespace}/projects`;
    const customObjects = this.kc.makeApiClient(k8s.CustomObjectsApi);
    const listFn = (): Promise<k8s.KubernetesListObject<Project>> =>
      customObjects.listNamespacedCustomObject({
        group: 'mausbot.io', version: 'v1alpha1', namespace: this.namespace, plural: 'projects',
      }) as Promise<k8s.KubernetesListObject<Project>>;
    this.informer = k8s.makeInformer<Project>(this.kc, path, listFn);
    const changed = (project: Project): void => {
      this.enqueue(project);
      this.onChange?.();
    };
    this.informer.on('add', changed);
    this.informer.on('update', changed);
    this.informer.on('delete', changed);
    await this.informer.start();
    for (const project of (await listFn()).items) this.enqueue(project);
    this.resyncTimer = setInterval(() => this.resyncAll(), this.resyncIntervalMs);
  }

  async stop(): Promise<void> {
    this.stopped = true;
    if (this.resyncTimer) clearInterval(this.resyncTimer);
    if (this.informer) await this.informer.stop();
  }

  resyncAll(): void {
    if (this.stopped) return;
    for (const project of this.informer?.list(this.namespace) ?? []) this.enqueue(project);
  }

  private enqueue(project: Project): void {
    const key = `${project.metadata?.namespace ?? 'default'}/${project.metadata?.name ?? ''}`;
    if (this.processing.has(key)) {
      if (!this.queue.has(key)) this.queue.set(key, []);
      this.queue.get(key)!.push(() => this.process(key));
    } else {
      void this.process(key);
    }
  }

  private async process(key: string): Promise<void> {
    if (this.stopped || this.processing.has(key)) return;
    this.processing.add(key);
    try {
      const [namespace, name] = key.split('/');
      const project = this.informer?.get(name, namespace) as Project | undefined;
      if (!project) return;
      const core = this.kc.makeApiClient(k8s.CoreV1Api);
      const pvc = await readProjectPvcOrAbsent(core, projectPvcName(project), namespace);
      for (const action of reconcileProject({ project, pvc }).actions) {
        if (action.kind === 'patch-status' && isNoOpStatusPatch(action.status, project.status)) continue;
        await this.executeAction(action, project, namespace);
      }
    } catch (err) {
      console.error(`[project-controller] reconcile error for ${key}:`, err);
    } finally {
      this.processing.delete(key);
      const pending = this.queue.get(key);
      if (pending && pending.length > 0) {
        pending.shift();
        if (pending.length === 0) this.queue.delete(key);
        void this.process(key);
      } else {
        this.queue.delete(key);
      }
    }
  }

  private async executeAction(action: ProjectAction, project: Project, namespace: string): Promise<void> {
    const name = project.metadata?.name ?? '';
    switch (action.kind) {
      case 'create-pvc': await this.client.createProjectPvc(action.pvc); break;
      case 'detach-pvc-owner-ref':
        await this.client.detachProjectPvcOwnerRef(projectPvcName(project), namespace, action.ownerRef);
        break;
      case 'patch-status': await this.client.patchProjectStatus(name, namespace, action.status); break;
      case 'add-finalizer': await this.client.addProjectFinalizer(name, namespace); break;
      case 'remove-finalizer': await this.client.removeProjectFinalizer(name, namespace); break;
    }
  }
}

function isNoOpStatusPatch(desired: ProjectStatus, current?: ProjectStatus): boolean {
  if (!current || desired.phase !== current.phase || desired.claimName !== current.claimName) return false;
  if (desired.observedGeneration !== current.observedGeneration) return false;
  const a = desired.conditions[0];
  const b = current.conditions?.[0];
  return current.conditions?.length === 1 && a.type === b.type && a.status === b.status &&
    a.reason === b.reason && a.message === b.message && a.observedGeneration === b.observedGeneration;
}

export { PROJECT_FINALIZER };
