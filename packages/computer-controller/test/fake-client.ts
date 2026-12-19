import type { ActivityIdentitySpec, K8sClient, PodSpec, ServiceSpec } from '../src/reconciler.js';
import type { ProjectK8sClient, ProjectOwnerRefSpec, ProjectPvcSpec } from '../src/project-reconciler.js';
import type { ProjectStatus } from '../src/types.js';
import type { LegacyK8sClient, LegacyPodSpec, LegacyPvcSpec } from '../src/legacy-reconciler.js';
import type { OwnerRefSpec } from '../src/reconciler.js';

export interface FakePvc extends Omit<ProjectPvcSpec, 'ownerRef'> {
  ownerRef?: ProjectOwnerRefSpec;
  data: Record<string, string>;
  storageClassReclaimPolicy: 'Retain' | 'Delete';
  pvExists: boolean;
}

export interface CallRecord {
  kind: string;
  name?: string;
}

export class FakeK8sClient implements K8sClient, LegacyK8sClient, ProjectK8sClient {
  pvcs = new Map<string, FakePvc>();
  services = new Map<string, ServiceSpec>();
  pods = new Map<string, PodSpec>();
  legacyPods = new Map<string, LegacyPodSpec>();
  computerStatuses: unknown[] = [];
  projectStatuses: unknown[] = [];
  finalizers = new Map<string, string[]>();
  stoppedComputers: string[] = [];
  activityIdentities: ActivityIdentitySpec[] = [];
  calls: CallRecord[] = [];

  private key(namespace: string, name: string): string {
    return `${namespace}/${name}`;
  }

  async createProjectPvc(spec: ProjectPvcSpec): Promise<void> {
    this.calls.push({ kind: 'create-pvc', name: spec.name });
    this.pvcs.set(this.key(spec.namespace, spec.name), {
      ...spec,
      data: {},
      storageClassReclaimPolicy: 'Delete',
      pvExists: true,
    });
  }

  async detachProjectPvcOwnerRef(name: string, namespace: string, ownerRef: ProjectOwnerRefSpec): Promise<void> {
    this.calls.push({ kind: 'detach-pvc-owner-ref', name });
    const pvc = this.pvcs.get(this.key(namespace, name));
    if (pvc?.ownerRef?.uid === ownerRef.uid) pvc.ownerRef = undefined;
  }

  async createActivityIdentity(spec: ActivityIdentitySpec): Promise<void> {
    this.calls.push({ kind: 'create-activity-identity', name: spec.serviceAccountName });
    this.activityIdentities.push(structuredClone(spec));
  }

  async createService(spec: ServiceSpec): Promise<void> {
    this.calls.push({ kind: 'create-service', name: spec.name });
    this.services.set(this.key(spec.namespace, spec.name), structuredClone(spec));
  }

  async createPod(spec: PodSpec | LegacyPodSpec): Promise<void> {
    this.calls.push({ kind: 'create-pod', name: spec.name });
    if ('digest' in spec) this.pods.set(this.key(spec.namespace, spec.name), structuredClone(spec));
    else this.legacyPods.set(this.key(spec.namespace, spec.name), structuredClone(spec));
  }

  async createPvc(spec: LegacyPvcSpec): Promise<void> {
    this.calls.push({ kind: 'create-legacy-pvc', name: spec.name });
  }

  async deletePvc(name: string, _namespace: string): Promise<void> {
    this.calls.push({ kind: 'delete-legacy-pvc', name });
  }

  async patchPvcOwnerRef(name: string, _namespace: string, _ownerRef: OwnerRefSpec): Promise<void> {
    this.calls.push({ kind: 'patch-legacy-pvc-owner-ref', name });
  }

  async removePvcOwnerRef(name: string, _namespace: string, _ownerRef: OwnerRefSpec): Promise<void> {
    this.calls.push({ kind: 'remove-legacy-pvc-owner-ref', name });
  }

  async deletePod(name: string, namespace: string): Promise<void> {
    this.calls.push({ kind: 'delete-pod', name });
    this.pods.delete(this.key(namespace, name));
    this.legacyPods.delete(this.key(namespace, name));
  }

  async deleteService(name: string, namespace: string): Promise<void> {
    this.calls.push({ kind: 'delete-service', name });
    this.services.delete(this.key(namespace, name));
  }

  async stopComputer(name: string, namespace: string): Promise<void> {
    this.calls.push({ kind: 'stop-computer', name });
    this.stoppedComputers.push(this.key(namespace, name));
  }

  async patchComputerStatus(_name: string, _namespace: string, status: unknown): Promise<void> {
    this.computerStatuses.push(status);
  }

  async patchProjectStatus(_name: string, _namespace: string, status: ProjectStatus): Promise<void> {
    this.projectStatuses.push(status);
  }

  async addFinalizer(name: string, namespace: string, finalizer: string): Promise<void> {
    this.addFinalizerValue(this.key(namespace, name), finalizer);
  }

  async removeFinalizer(name: string, namespace: string, finalizer: string): Promise<void> {
    this.removeFinalizerValue(this.key(namespace, name), finalizer);
  }

  async addProjectFinalizer(name: string, namespace: string): Promise<void> {
    this.addFinalizerValue(this.key(namespace, name), 'mausbot.io/project-storage');
  }

  async removeProjectFinalizer(name: string, namespace: string): Promise<void> {
    this.removeFinalizerValue(this.key(namespace, name), 'mausbot.io/project-storage');
  }

  private addFinalizerValue(key: string, finalizer: string): void {
    this.calls.push({ kind: 'add-finalizer', name: key });
    const values = this.finalizers.get(key) ?? [];
    if (!values.includes(finalizer)) values.push(finalizer);
    this.finalizers.set(key, values);
  }

  private removeFinalizerValue(key: string, finalizer: string): void {
    this.calls.push({ kind: 'remove-finalizer', name: key });
    this.finalizers.set(key, (this.finalizers.get(key) ?? []).filter((value) => value !== finalizer));
  }
}
