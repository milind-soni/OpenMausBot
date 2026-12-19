import * as k8s from '@kubernetes/client-node';
import {
  type Action,
  type K8sClient,
  reconcile,
} from './reconciler.js';
import {
  type Computer,
  type ComputerClass,
  type ComputerIdentity,
  type Project,
  API_VERSION,
  COMPUTER_KIND,
  FINALIZER,
  POD_SPEC_DIGEST_ANNOTATION,
} from './types.js';
import { projectPvcName, type ObservedProjectPvc } from './project-reconciler.js';
import {
  type LegacyAction,
  type LegacyK8sClient,
  reconcileLegacy,
} from './legacy-reconciler.js';
import type { ObservedOwnerReference } from './ownership.js';

export type ControllerClient = K8sClient & LegacyK8sClient;

export interface ControllerOptions {
  namespace: string;
  resyncIntervalMs: number;
  mode?: 'project' | 'legacy';
}

export class Controller {
  private kc: k8s.KubeConfig;
  private client: ControllerClient;
  private namespace: string;
  private resyncIntervalMs: number;
  private mode: 'project' | 'legacy';
  private computerInformer?: k8s.Informer<Computer> & k8s.ObjectCache<Computer>;
  private classInformer?: k8s.Informer<ComputerClass> & k8s.ObjectCache<ComputerClass>;
  private queue = new Map<string, (() => void)[]>();
  private processing = new Set<string>();
  private stopped = false;
  private resyncTimer?: ReturnType<typeof setInterval>;

  constructor(kc: k8s.KubeConfig, client: ControllerClient, opts: ControllerOptions) {
    this.kc = kc;
    this.client = client;
    this.namespace = opts.namespace;
    this.resyncIntervalMs = opts.resyncIntervalMs;
    this.mode = opts.mode ?? 'project';
  }

  async start(): Promise<void> {
    const computerPath = `/apis/${API_VERSION}/namespaces/${this.namespace}/computers`;
    const classPath = `/apis/${API_VERSION}/namespaces/${this.namespace}/computerclasses`;
    const customObjects = this.kc.makeApiClient(k8s.CustomObjectsApi);
    const computerListFn = (): Promise<k8s.KubernetesListObject<Computer>> =>
      customObjects.listNamespacedCustomObject({
        group: 'mausbot.io', version: 'v1alpha1', namespace: this.namespace, plural: 'computers',
      }) as Promise<k8s.KubernetesListObject<Computer>>;
    const classListFn = (): Promise<k8s.KubernetesListObject<ComputerClass>> =>
      customObjects.listNamespacedCustomObject({
        group: 'mausbot.io', version: 'v1alpha1', namespace: this.namespace, plural: 'computerclasses',
      }) as Promise<k8s.KubernetesListObject<ComputerClass>>;

    this.computerInformer = k8s.makeInformer<Computer>(this.kc, computerPath, computerListFn);
    this.classInformer = k8s.makeInformer<ComputerClass>(this.kc, classPath, classListFn);
    this.computerInformer.on('add', (obj: Computer) => this.enqueue(obj));
    this.computerInformer.on('update', (obj: Computer) => this.enqueue(obj));
    this.computerInformer.on('delete', (obj: Computer) => this.enqueue(obj));
    this.classInformer.on('add', () => this.resyncAll());
    this.classInformer.on('update', () => this.resyncAll());
    this.classInformer.on('delete', () => this.resyncAll());
    await Promise.all([this.computerInformer.start(), this.classInformer.start()]);

    const [computers] = await Promise.all([computerListFn(), classListFn()]);
    for (const computer of computers.items) this.enqueue(computer);
    this.resyncTimer = setInterval(() => {
      if (!this.stopped) this.resyncAll();
    }, this.resyncIntervalMs);
  }

  async stop(): Promise<void> {
    this.stopped = true;
    if (this.resyncTimer) clearInterval(this.resyncTimer);
    if (this.computerInformer) await this.computerInformer.stop();
    if (this.classInformer) await this.classInformer.stop();
  }

  resyncAll(): void {
    for (const computer of this.computerInformer?.list(this.namespace) ?? []) this.enqueue(computer);
  }

  private enqueue(computer: Computer): void {
    const key = `${computer.metadata?.namespace ?? 'default'}/${computer.metadata?.name ?? ''}`;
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
      await this.reconcileOne(key);
    } catch (err) {
      console.error(`[computer-controller] reconcile error for ${key}:`, err);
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

  private async reconcileOne(key: string): Promise<void> {
    const [namespace, name] = key.split('/');
    const computer = this.computerInformer?.get(name, namespace) as Computer | undefined;
    if (!computer) return;
    if (!controllerHandlesComputer(this.mode, computer)) return;
    const classRef = computer.spec?.classRef ?? '';
    const computerClass = this.classInformer?.get(classRef, namespace) as ComputerClass | undefined;
    const customObjects = this.kc.makeApiClient(k8s.CustomObjectsApi);
    const projectComputer = isProjectComputer(computer);
    const project = projectComputer
      ? await readProjectOrAbsent(customObjects, computer.spec?.projectRef ?? '', namespace)
      : null;
    const core = this.kc.makeApiClient(k8s.CoreV1Api);
    const rbac = this.kc.makeApiClient(k8s.RbacAuthorizationV1Api);
    const uid = computer.metadata?.uid ?? '';
    const childName = `computer-${uid}`;
    const [pod, service, projectPvc, legacyPvc, activityIdentity] = await Promise.all([
      readPodOrAbsent(core, childName, namespace),
      readServiceOrAbsent(core, childName, namespace),
      project ? readProjectPvcOrAbsent(core, projectPvcName(project), namespace) : Promise.resolve({ exists: false }),
      !projectComputer && computer.spec?.persistence?.claimName
        ? readLegacyPvcOrAbsent(core, computer.spec.persistence.claimName, namespace, uid)
        : Promise.resolve({ exists: false }),
      projectComputer
        ? readActivityIdentity(core, rbac, `computer-activity-${uid}`, namespace)
        : Promise.resolve({ exists: false }),
    ]);
    const result = projectComputer
      ? reconcile({
        computer,
        computerClass: computerClass ?? null,
        project,
        projectPvc,
        activityIdentity,
        peers: this.computerInformer?.list(namespace) ?? [],
        pod,
        service,
        nowMs: Date.now(),
      })
      : reconcileLegacy({ computer, computerClass: computerClass ?? null, pod, service, pvc: legacyPvc });
    for (const action of result.actions) {
      if (action.kind === 'patch-status' && isNoOpStatusPatch(action.status, computer.status)) continue;
      if (action.kind === 'add-finalizer' && hasFinalizer(computer)) continue;
      await this.executeAction(action, computer, namespace);
    }
  }

  private async executeAction(action: Action | LegacyAction, computer: Computer, namespace: string): Promise<void> {
    const uid = computer.metadata?.uid ?? '';
    const name = computer.metadata?.name ?? '';
    const childName = `computer-${uid}`;
    switch (action.kind) {
      case 'create-activity-identity': await this.client.createActivityIdentity(action.identity); break;
      case 'create-service': await this.client.createService(action.service); break;
      case 'create-pod': await this.client.createPod(action.pod); break;
      case 'delete-pod': await this.client.deletePod(childName, namespace); break;
      case 'delete-service': await this.client.deleteService(childName, namespace); break;
      case 'stop-computer': await this.client.stopComputer(name, namespace); break;
      case 'patch-status': await this.client.patchComputerStatus(name, namespace, action.status); break;
      case 'add-finalizer': await this.client.addFinalizer(name, namespace, FINALIZER); break;
      case 'remove-finalizer': await this.client.removeFinalizer(name, namespace, FINALIZER); break;
      case 'create-pvc': await this.client.createPvc(action.pvc); break;
      case 'delete-pvc': await this.client.deletePvc(computer.spec?.persistence?.claimName ?? '', namespace); break;
      case 'patch-pvc-owner-ref': await this.client.patchPvcOwnerRef(computer.spec?.persistence?.claimName ?? '', namespace, action.ownerRef); break;
      case 'remove-pvc-owner-ref': await this.client.removePvcOwnerRef(computer.spec?.persistence?.claimName ?? '', namespace, action.ownerRef); break;
    }
  }
}

function hasFinalizer(computer: Computer): boolean {
  return (computer.metadata?.finalizers ?? []).includes(FINALIZER);
}

interface ComparableStatus {
  phase?: string;
  observedGeneration?: number;
  podName?: string;
  endpoint?: string;
  lastActivityAt?: string;
  identity?: ComputerIdentity;
  conditions?: Array<{ type: string; status: string; reason: string; message: string; observedGeneration?: number }>;
}

function isNoOpStatusPatch(desired: ComparableStatus, current?: ComparableStatus): boolean {
  if (!current) return false;
  if (desired.phase !== current.phase || desired.observedGeneration !== current.observedGeneration) return false;
  if (desired.podName !== current.podName || desired.endpoint !== current.endpoint) return false;
  if (desired.lastActivityAt !== current.lastActivityAt) return false;
  if (JSON.stringify(desired.identity) !== JSON.stringify(current.identity)) return false;
  const dc = desired.conditions ?? [];
  const cc = current.conditions ?? [];
  if (dc.length !== cc.length) return false;
  return dc.every((condition, index) => {
    const other = cc[index];
    return condition.type === other.type && condition.status === other.status &&
      condition.reason === other.reason && condition.message === other.message &&
      condition.observedGeneration === other.observedGeneration;
  });
}

export async function readPodOrAbsent(core: k8s.CoreV1Api, name: string, namespace: string) {
  try {
    const pod = await core.readNamespacedPod({ name, namespace });
    const readyCond = pod.status?.conditions?.find((condition) => condition.type === 'Ready');
    return {
      exists: true,
      ownerReferences: (pod.metadata?.ownerReferences ?? []) as ObservedOwnerReference[],
      phase: pod.status?.phase,
      readyConditionStatus: readyCond?.status,
      deletionTimestamp: pod.metadata?.deletionTimestamp?.toISOString(),
      digest: pod.metadata?.annotations?.[POD_SPEC_DIGEST_ANNOTATION],
      controllerOwnerUid: (pod.metadata?.ownerReferences ?? []).find((ref) => ref.controller)?.uid,
      image: pod.spec?.containers[0]?.image,
      resources: pod.spec?.containers[0]?.resources,
      runtimeClassName: pod.spec?.runtimeClassName,
      gatewayTokenHash: pod.spec?.containers[0]?.env?.find((value) => value.name === 'OMB_COMPUTER_GATEWAY_TOKEN_SHA256')?.value,
      claimName: pod.spec?.volumes?.find((volume) => volume.persistentVolumeClaim)?.persistentVolumeClaim?.claimName,
      persistenceMode: pod.spec?.volumes?.some((volume) => volume.emptyDir) ? 'S3' as const : 'PVC' as const,
      serviceAccountName: pod.spec?.serviceAccountName,
      automountServiceAccountToken: pod.spec?.automountServiceAccountToken,
      s3EnvBucket: s3Env(pod, 'OMB_WORKSPACE_S3_BUCKET'),
      s3EnvPrefix: s3Env(pod, 'OMB_WORKSPACE_S3_PREFIX'),
      s3EnvRegion: s3Env(pod, 'OMB_WORKSPACE_S3_REGION'),
      s3EnvSyncIntervalSeconds: numberS3Env(pod, 'OMB_WORKSPACE_S3_SYNC_INTERVAL_SECONDS'),
      s3EnvSnapshotRetention: numberS3Env(pod, 'OMB_WORKSPACE_S3_SNAPSHOT_RETENTION'),
      s3EnvMaxArchiveBytes: numberS3Env(pod, 'OMB_WORKSPACE_S3_MAX_ARCHIVE_BYTES'),
      s3EnvComputerUid: s3Env(pod, 'OMB_WORKSPACE_S3_COMPUTER_UID'),
    };
  } catch (err: unknown) {
    if (is404Error(err)) return { exists: false };
    throw err;
  }
}

async function readActivityIdentity(
  core: k8s.CoreV1Api,
  rbac: k8s.RbacAuthorizationV1Api,
  name: string,
  namespace: string,
): Promise<{ exists: boolean }> {
  try {
    await Promise.all([
      core.readNamespacedServiceAccount({ name, namespace }),
      rbac.readNamespacedRole({ name, namespace }),
      rbac.readNamespacedRoleBinding({ name, namespace }),
    ]);
    return { exists: true };
  } catch (err: unknown) {
    if (is404Error(err)) return { exists: false };
    throw err;
  }
}

function s3Env(pod: k8s.V1Pod, name: string): string | undefined {
  return pod.spec?.containers[0]?.env?.find((value) => value.name === name)?.value;
}

function numberS3Env(pod: k8s.V1Pod, name: string): number | undefined {
  const value = s3Env(pod, name);
  return value === undefined ? undefined : Number(value);
}

export function controllerHandlesComputer(mode: 'project' | 'legacy', computer: Computer): boolean {
  return mode === 'project' ? isProjectComputer(computer) : !isProjectComputer(computer);
}

export function isProjectComputer(computer: Computer): boolean {
  return (computer.metadata?.labels as Record<string, string> | undefined)?.['mausbot.io/project-workspace'] === 'true' || computer.spec?.projectRef !== undefined;
}

async function readLegacyPvcOrAbsent(core: k8s.CoreV1Api, name: string, namespace: string, uid: string) {
  try {
    const pvc = await core.readNamespacedPersistentVolumeClaim({ name, namespace });
    const owners = pvc.metadata?.ownerReferences ?? [];
    return {
      exists: true,
      controllerOwnerUid: owners.find((ref) => ref.controller)?.uid,
      hasOurOwnerRef: owners.some((ref) => ref.kind === COMPUTER_KIND && ref.uid === uid),
    };
  } catch (err: unknown) {
    if (is404Error(err)) return { exists: false };
    throw err;
  }
}

async function readServiceOrAbsent(core: k8s.CoreV1Api, name: string, namespace: string) {
  try {
    const service = await core.readNamespacedService({ name, namespace });
    return {
      exists: true,
      ownerReferences: (service.metadata?.ownerReferences ?? []) as ObservedOwnerReference[],
      controllerOwnerUid: (service.metadata?.ownerReferences ?? []).find((ref) => ref.controller)?.uid,
      selector: service.spec?.selector as Record<string, string> | undefined,
      port: service.spec?.ports?.[0]?.port,
    };
  } catch (err: unknown) {
    if (is404Error(err)) return { exists: false };
    throw err;
  }
}

export async function readProjectPvcOrAbsent(
  core: k8s.CoreV1Api,
  name: string,
  namespace: string,
): Promise<ObservedProjectPvc> {
  try {
    const pvc = await core.readNamespacedPersistentVolumeClaim({ name, namespace });
    return {
      exists: true,
      ownerReferences: (pvc.metadata?.ownerReferences ?? []) as ObservedOwnerReference[],
      phase: pvc.status?.phase,
      accessModes: pvc.spec?.accessModes,
    };
  } catch (err: unknown) {
    if (is404Error(err)) return { exists: false };
    throw err;
  }
}

async function readProjectOrAbsent(
  customObjects: k8s.CustomObjectsApi,
  name: string,
  namespace: string,
): Promise<Project | null> {
  if (!name) return null;
  try {
    return await customObjects.getNamespacedCustomObject({
      group: 'mausbot.io', version: 'v1alpha1', namespace, plural: 'projects', name,
    }) as Project;
  } catch (err: unknown) {
    if (is404Error(err)) return null;
    throw err;
  }
}

export function is404Error(err: unknown): boolean {
  if (err && typeof err === 'object') {
    const value = err as { code?: number; statusCode?: number; response?: { statusCode?: number }; body?: { code?: number } };
    return value.code === 404 || value.statusCode === 404 || value.response?.statusCode === 404 || value.body?.code === 404;
  }
  return false;
}
