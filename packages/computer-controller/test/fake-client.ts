import type { K8sClient } from '../src/reconciler.js';
import type { OwnerRefSpec, PodSpec, PvcSpec, ServiceSpec, S3PodEnv } from '../src/reconciler.js';
import type { PersistenceMode } from '../src/types.js';

export interface FakePvc {
  name: string;
  namespace: string;
  size: string;
  storageClassName?: string;
  labels: Record<string, string>;
  ownerRef?: OwnerRefSpec;
}

export interface FakeService {
  name: string;
  namespace: string;
  labels: Record<string, string>;
  selector: Record<string, string>;
  ownerRef?: OwnerRefSpec;
}

export interface FakePod {
  name: string;
  namespace: string;
  image: string;
  resources?: { requests?: Record<string, string>; limits?: Record<string, string> };
  runtimeClassName?: string;
  claimName: string;
  labels: Record<string, string>;
  ownerRef?: OwnerRefSpec;
  gatewayTokenHash: string;
  phase?: string;
  readyConditionStatus?: string;
  deletionTimestamp?: string;
  persistenceMode?: PersistenceMode;
  s3Env?: S3PodEnv;
  serviceAccountName?: string;
  automountServiceAccountToken?: boolean;
}

export interface CallRecord {
  kind: string;
  args: Record<string, unknown>;
}

export class FakeK8sClient implements K8sClient {
  pvcs = new Map<string, FakePvc>();
  services = new Map<string, FakeService>();
  pods = new Map<string, FakePod>();
  statusPatches: unknown[] = [];
  finalizers = new Map<string, string[]>();
  calls: CallRecord[] = [];

  private key(namespace: string, name: string): string {
    return `${namespace}/${name}`;
  }

  async createPvc(spec: PvcSpec): Promise<void> {
    this.calls.push({ kind: 'create-pvc', args: { name: spec.name } });
    this.pvcs.set(this.key(spec.namespace, spec.name), {
      name: spec.name,
      namespace: spec.namespace,
      size: spec.size,
      storageClassName: spec.storageClassName,
      labels: spec.labels,
      ownerRef: spec.ownerRef,
    });
  }

  async createService(spec: ServiceSpec): Promise<void> {
    this.calls.push({ kind: 'create-service', args: { name: spec.name } });
    this.services.set(this.key(spec.namespace, spec.name), {
      name: spec.name,
      namespace: spec.namespace,
      labels: spec.labels,
      selector: spec.selector,
      ownerRef: spec.ownerRef,
    });
  }

  async createPod(spec: PodSpec): Promise<void> {
    this.calls.push({ kind: 'create-pod', args: { name: spec.name } });
    this.pods.set(this.key(spec.namespace, spec.name), {
      name: spec.name,
      namespace: spec.namespace,
      image: spec.image,
      resources: spec.resources,
      runtimeClassName: spec.runtimeClassName,
      claimName: spec.claimName,
      labels: spec.labels,
      ownerRef: spec.ownerRef,
      gatewayTokenHash: spec.gatewayTokenHash,
      persistenceMode: spec.persistenceMode,
      s3Env: spec.s3Env,
      serviceAccountName: spec.serviceAccountName,
      automountServiceAccountToken: spec.automountServiceAccountToken,
    });
  }

  async deletePod(name: string, namespace: string): Promise<void> {
    this.calls.push({ kind: 'delete-pod', args: { name, namespace } });
    this.pods.delete(this.key(namespace, name));
  }

  async deleteService(name: string, namespace: string): Promise<void> {
    this.calls.push({ kind: 'delete-service', args: { name, namespace } });
    this.services.delete(this.key(namespace, name));
  }

  async deletePvc(name: string, namespace: string): Promise<void> {
    this.calls.push({ kind: 'delete-pvc', args: { name, namespace } });
    this.pvcs.delete(this.key(namespace, name));
  }

  async patchPvcOwnerRef(name: string, namespace: string, ownerRef: OwnerRefSpec): Promise<void> {
    this.calls.push({ kind: 'patch-pvc-owner-ref', args: { name, namespace } });
    const pvc = this.pvcs.get(this.key(namespace, name));
    if (pvc) pvc.ownerRef = ownerRef;
  }

  async removePvcOwnerRef(name: string, namespace: string, ownerRef: OwnerRefSpec): Promise<void> {
    this.calls.push({ kind: 'remove-pvc-owner-ref', args: { name, namespace } });
    const pvc = this.pvcs.get(this.key(namespace, name));
    if (pvc && pvc.ownerRef?.uid === ownerRef.uid) {
      pvc.ownerRef = undefined;
    }
  }

  async patchComputerStatus(name: string, namespace: string, status: unknown): Promise<void> {
    this.calls.push({ kind: 'patch-status', args: { name, namespace } });
    this.statusPatches.push(status);
  }

  async addFinalizer(name: string, namespace: string, finalizer: string): Promise<void> {
    this.calls.push({ kind: 'add-finalizer', args: { name, namespace, finalizer } });
    const k = this.key(namespace, name);
    const existing = this.finalizers.get(k) ?? [];
    if (!existing.includes(finalizer)) {
      existing.push(finalizer);
    }
    this.finalizers.set(k, existing);
  }

  async removeFinalizer(name: string, namespace: string, finalizer: string): Promise<void> {
    this.calls.push({ kind: 'remove-finalizer', args: { name, namespace, finalizer } });
    const k = this.key(namespace, name);
    const existing = this.finalizers.get(k) ?? [];
    this.finalizers.set(k, existing.filter((f) => f !== finalizer));
  }

  setPodState(
    name: string,
    namespace: string,
    phase: string,
    readyStatus?: string,
    deletionTimestamp?: string,
  ): void {
    const k = this.key(namespace, name);
    const pod = this.pods.get(k);
    if (pod) {
      pod.phase = phase;
      pod.readyConditionStatus = readyStatus;
      pod.deletionTimestamp = deletionTimestamp;
    }
  }

  reset(): void {
    this.pvcs.clear();
    this.services.clear();
    this.pods.clear();
    this.statusPatches = [];
    this.finalizers.clear();
    this.calls = [];
  }
}