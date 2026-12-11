import * as k8s from '@kubernetes/client-node';
import {
  type K8sClient,
  type OwnerRefSpec,
  type PodSpec,
  type PvcSpec,
  type ServiceSpec,
} from './reconciler.js';

export class LiveK8sClient implements K8sClient {
  private core: k8s.CoreV1Api;
  private customObjects: k8s.CustomObjectsApi;

  constructor(kc: k8s.KubeConfig, _namespace: string) {
    this.core = kc.makeApiClient(k8s.CoreV1Api);
    this.customObjects = kc.makeApiClient(k8s.CustomObjectsApi);
  }

  async createPvc(spec: PvcSpec): Promise<void> {
    const pvc = new k8s.V1PersistentVolumeClaim();
    pvc.apiVersion = 'v1';
    pvc.kind = 'PersistentVolumeClaim';
    pvc.metadata = {
      name: spec.name,
      namespace: spec.namespace,
      labels: spec.labels,
      ownerReferences: [toOwnerRef(spec.ownerRef)],
    };
    pvc.spec = {
      accessModes: ['ReadWriteOnce'],
      resources: {
        requests: { storage: spec.size },
      },
      storageClassName: spec.storageClassName,
    };
    await this.core.createNamespacedPersistentVolumeClaim({
      namespace: spec.namespace,
      body: pvc,
    });
  }

  async createService(spec: ServiceSpec): Promise<void> {
    const svc = new k8s.V1Service();
    svc.apiVersion = 'v1';
    svc.kind = 'Service';
    svc.metadata = {
      name: spec.name,
      namespace: spec.namespace,
      labels: spec.labels,
      ownerReferences: [toOwnerRef(spec.ownerRef)],
    };
    svc.spec = {
      type: 'ClusterIP',
      selector: spec.selector,
      ports: [
        {
          name: 'http',
          port: 8787,
          targetPort: 8787 as unknown as k8s.IntOrString,
          protocol: 'TCP',
        },
        {
          name: 'novnc',
          port: 6901,
          targetPort: 6901 as unknown as k8s.IntOrString,
          protocol: 'TCP',
        },
      ],
    };
    await this.core.createNamespacedService({
      namespace: spec.namespace,
      body: svc,
    });
  }

  async createPod(spec: PodSpec): Promise<void> {
    const pod = new k8s.V1Pod();
    pod.apiVersion = 'v1';
    pod.kind = 'Pod';
    pod.metadata = {
      name: spec.name,
      namespace: spec.namespace,
      labels: spec.labels,
      ownerReferences: [toOwnerRef(spec.ownerRef)],
    };

    const isS3 = spec.persistenceMode === 'S3';

    const env: k8s.V1EnvVar[] = [
      { name: 'OMB_COMPUTER_GATEWAY_TOKEN_SHA256', value: spec.gatewayTokenHash },
    ];

    if (isS3 && spec.s3Env) {
      env.push(
        { name: 'OMB_WORKSPACE_S3_BUCKET', value: spec.s3Env.bucket },
        { name: 'OMB_WORKSPACE_S3_PREFIX', value: spec.s3Env.prefix },
        { name: 'OMB_WORKSPACE_S3_REGION', value: spec.s3Env.region },
        { name: 'OMB_WORKSPACE_S3_SYNC_INTERVAL_SECONDS', value: String(spec.s3Env.syncIntervalSeconds) },
        { name: 'OMB_WORKSPACE_S3_SNAPSHOT_RETENTION', value: String(spec.s3Env.snapshotRetention) },
        { name: 'OMB_WORKSPACE_S3_MAX_ARCHIVE_BYTES', value: String(spec.s3Env.maxArchiveBytes) },
        {
          name: 'OMB_WORKSPACE_S3_COMPUTER_UID',
          valueFrom: {
            fieldRef: { fieldPath: 'metadata.uid' },
          },
        },
      );
    }

    const volumes: k8s.V1Volume[] = isS3
      ? [{ name: 'workspace', emptyDir: {} }]
      : [{ name: 'workspace', persistentVolumeClaim: { claimName: spec.claimName } }];

    const container: k8s.V1Container = {
      name: 'desktop',
      image: spec.image,
      ports: [
        { containerPort: 8787, name: 'http', protocol: 'TCP' },
        { containerPort: 6901, name: 'novnc', protocol: 'TCP' },
      ],
      resources: spec.resources,
      env,
      volumeMounts: [{ name: 'workspace', mountPath: '/home/cua/workspace' }],
    };

    if (isS3) {
      container.readinessProbe = {
        httpGet: {
          path: '/health',
          port: 8787 as unknown as k8s.IntOrString,
        },
        initialDelaySeconds: 5,
        periodSeconds: 10,
        failureThreshold: 3,
      };
    }

    pod.spec = {
      restartPolicy: 'Always',
      automountServiceAccountToken: spec.automountServiceAccountToken ?? false,
      containers: [container],
      volumes,
    };

    if (isS3) {
      pod.spec.terminationGracePeriodSeconds = 60;
      if (spec.serviceAccountName) {
        pod.spec.serviceAccountName = spec.serviceAccountName;
      }
    }

    if (spec.runtimeClassName) {
      pod.spec.runtimeClassName = spec.runtimeClassName;
    }

    await this.core.createNamespacedPod({
      namespace: spec.namespace,
      body: pod,
    });
  }

  async deletePod(name: string, namespace: string): Promise<void> {
    await this.core.deleteNamespacedPod({ name, namespace });
  }

  async deleteService(name: string, namespace: string): Promise<void> {
    await this.core.deleteNamespacedService({ name, namespace });
  }

  async deletePvc(name: string, namespace: string): Promise<void> {
    await this.core.deleteNamespacedPersistentVolumeClaim({ name, namespace });
  }

  async patchPvcOwnerRef(name: string, namespace: string, ownerRef: OwnerRefSpec): Promise<void> {
    const resp = await this.core.readNamespacedPersistentVolumeClaim({ name, namespace });
    const current = resp.metadata?.ownerReferences ?? [];
    const ours = toOwnerRef(ownerRef);
    const alreadyPresent = current.some(
      (or: k8s.V1OwnerReference) => or.uid === ours.uid,
    );
    if (alreadyPresent) return;
    const merged = [...current, ours];
    await this.core.patchNamespacedPersistentVolumeClaim({
      name,
      namespace,
      body: [{ op: 'add', path: '/metadata/ownerReferences', value: merged }],
    });
  }

  async removePvcOwnerRef(name: string, namespace: string, ownerRef: OwnerRefSpec): Promise<void> {
    const resp = await this.core.readNamespacedPersistentVolumeClaim({ name, namespace });
    const current = resp.metadata?.ownerReferences ?? [];
    const filtered = current.filter(
      (or: k8s.V1OwnerReference) => or.uid !== ownerRef.uid,
    );
    if (filtered.length === current.length) return;
    await this.core.patchNamespacedPersistentVolumeClaim({
      name,
      namespace,
      body: [{ op: 'add', path: '/metadata/ownerReferences', value: filtered }],
    });
  }

  async patchComputerStatus(name: string, namespace: string, status: unknown): Promise<void> {
    await this.customObjects.patchNamespacedCustomObjectStatus({
      group: 'mausbot.io',
      version: 'v1alpha1',
      namespace,
      plural: 'computers',
      name,
      body: [{ op: 'add', path: '/status', value: status }],
    });
  }

  async addFinalizer(name: string, namespace: string, finalizer: string): Promise<void> {
    const resp = await this.customObjects.getNamespacedCustomObject({
      group: 'mausbot.io',
      version: 'v1alpha1',
      namespace,
      plural: 'computers',
      name,
    });
    const obj = resp as { metadata?: { finalizers?: string[] } };
    const current = obj.metadata?.finalizers ?? [];
    if (current.includes(finalizer)) return;
    const merged = [...current, finalizer];
    await this.customObjects.patchNamespacedCustomObject({
      group: 'mausbot.io',
      version: 'v1alpha1',
      namespace,
      plural: 'computers',
      name,
      body: [{ op: 'add', path: '/metadata/finalizers', value: merged }],
    });
  }

  async removeFinalizer(name: string, namespace: string, finalizer: string): Promise<void> {
    const resp = await this.customObjects.getNamespacedCustomObject({
      group: 'mausbot.io',
      version: 'v1alpha1',
      namespace,
      plural: 'computers',
      name,
    });
    const obj = resp as { metadata?: { finalizers?: string[] } };
    const current = obj.metadata?.finalizers ?? [];
    const filtered = current.filter((f: string) => f !== finalizer);
    if (filtered.length === current.length) return;
    await this.customObjects.patchNamespacedCustomObject({
      group: 'mausbot.io',
      version: 'v1alpha1',
      namespace,
      plural: 'computers',
      name,
      body: [{ op: 'add', path: '/metadata/finalizers', value: filtered }],
    });
  }
}

function toOwnerRef(or: OwnerRefSpec): k8s.V1OwnerReference {
  const ref = new k8s.V1OwnerReference();
  ref.apiVersion = or.apiVersion;
  ref.kind = or.kind;
  ref.name = or.name;
  ref.uid = or.uid;
  ref.controller = or.controller;
  ref.blockOwnerDeletion = or.blockOwnerDeletion;
  return ref;
}