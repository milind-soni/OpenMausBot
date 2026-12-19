import * as k8s from '@kubernetes/client-node';
import {
  type ActivityIdentitySpec,
  type K8sClient,
  type OwnerRefSpec,
  type PodSpec,
  type ServiceSpec,
} from './reconciler.js';
import {
  type ProjectK8sClient,
  type ProjectOwnerRefSpec,
  type ProjectPvcSpec,
} from './project-reconciler.js';
import {
  type LegacyK8sClient,
  type LegacyPodSpec,
  type LegacyPvcSpec,
} from './legacy-reconciler.js';
import { POD_SPEC_DIGEST_ANNOTATION, PROJECT_FINALIZER, PROJECT_WORKSPACE_ROOT, type ProjectStatus } from './types.js';

export class LiveK8sClient implements K8sClient, LegacyK8sClient, ProjectK8sClient {
  private core: k8s.CoreV1Api;
  private customObjects: k8s.CustomObjectsApi;
  private rbac: k8s.RbacAuthorizationV1Api;

  constructor(kc: k8s.KubeConfig, _namespace: string) {
    this.core = kc.makeApiClient(k8s.CoreV1Api);
    this.customObjects = kc.makeApiClient(k8s.CustomObjectsApi);
    this.rbac = kc.makeApiClient(k8s.RbacAuthorizationV1Api);
  }

  async createActivityIdentity(spec: ActivityIdentitySpec): Promise<void> {
    const metadata = {
      name: spec.serviceAccountName,
      namespace: spec.namespace,
      labels: { 'mausbot.io/computer-activity': spec.computerName },
      ownerReferences: [toOwnerRef(spec.ownerRef)],
    };
    await ignoreConflict(this.core.createNamespacedServiceAccount({
      namespace: spec.namespace,
      body: { apiVersion: 'v1', kind: 'ServiceAccount', metadata, automountServiceAccountToken: false },
    }));
    await ignoreConflict(this.rbac.createNamespacedRole({
      namespace: spec.namespace,
      body: {
        apiVersion: 'rbac.authorization.k8s.io/v1',
        kind: 'Role',
        metadata: { ...metadata, name: spec.roleName },
        rules: [{
          apiGroups: ['mausbot.io'],
          resources: ['computers/status'],
          resourceNames: [spec.computerName],
          verbs: ['patch'],
        }],
      },
    }));
    await ignoreConflict(this.rbac.createNamespacedRoleBinding({
      namespace: spec.namespace,
      body: {
        apiVersion: 'rbac.authorization.k8s.io/v1',
        kind: 'RoleBinding',
        metadata: { ...metadata, name: spec.roleBindingName },
        subjects: [{ kind: 'ServiceAccount', name: spec.serviceAccountName, namespace: spec.namespace }],
        roleRef: { apiGroup: 'rbac.authorization.k8s.io', kind: 'Role', name: spec.roleName },
      },
    }));
  }

  async createProjectPvc(spec: ProjectPvcSpec): Promise<void> {
    await this.core.createNamespacedPersistentVolumeClaim({
      namespace: spec.namespace,
      body: {
        apiVersion: 'v1',
        kind: 'PersistentVolumeClaim',
        metadata: {
          name: spec.name,
          namespace: spec.namespace,
          labels: spec.labels,
          ownerReferences: [toOwnerRef(spec.ownerRef)],
        },
        spec: {
          accessModes: spec.accessModes,
          resources: { requests: { storage: spec.size } },
          storageClassName: spec.storageClassName,
        },
      },
    });
  }

  async detachProjectPvcOwnerRef(name: string, namespace: string, ownerRef: ProjectOwnerRefSpec): Promise<void> {
    const pvc = await this.core.readNamespacedPersistentVolumeClaim({ name, namespace });
    const current = pvc.metadata?.ownerReferences ?? [];
    const filtered = current.filter((ref) => ref.uid !== ownerRef.uid);
    if (filtered.length === current.length) return;
    await this.core.patchNamespacedPersistentVolumeClaim({
      name,
      namespace,
      body: [{ op: 'replace', path: '/metadata/ownerReferences', value: filtered }],
    });
  }

  async createService(spec: ServiceSpec): Promise<void> {
    await this.core.createNamespacedService({
      namespace: spec.namespace,
      body: {
        apiVersion: 'v1',
        kind: 'Service',
        metadata: {
          name: spec.name,
          namespace: spec.namespace,
          labels: spec.labels,
          ownerReferences: [toOwnerRef(spec.ownerRef)],
        },
        spec: {
          type: 'ClusterIP',
          selector: spec.selector,
          ports: [
            { name: 'http', port: 8787, targetPort: 8787 as unknown as k8s.IntOrString, protocol: 'TCP' },
            { name: 'novnc', port: 6901, targetPort: 6901 as unknown as k8s.IntOrString, protocol: 'TCP' },
          ],
        },
      },
    });
  }

  async createPod(spec: PodSpec | LegacyPodSpec): Promise<void> {
    if (!('digest' in spec)) return this.createLegacyPod(spec);
    await this.core.createNamespacedPod({
      namespace: spec.namespace,
      body: {
        apiVersion: 'v1',
        kind: 'Pod',
        metadata: {
          name: spec.name,
          namespace: spec.namespace,
          labels: spec.labels,
          annotations: { [POD_SPEC_DIGEST_ANNOTATION]: spec.digest },
          ownerReferences: [toOwnerRef(spec.ownerRef)],
        },
        spec: {
          restartPolicy: 'Always',
          serviceAccountName: spec.activityServiceAccountName,
          automountServiceAccountToken: true,
          containers: [{
            name: 'desktop',
            image: spec.image,
            ports: [
              { containerPort: 8787, name: 'http', protocol: 'TCP' },
              { containerPort: 6901, name: 'novnc', protocol: 'TCP' },
            ],
            resources: spec.resources,
            env: [
              { name: 'OMB_COMPUTER_GATEWAY_TOKEN_SHA256', value: spec.gatewayTokenHash },
              { name: 'OMB_PROJECT_COMPUTER_NAME', value: spec.ownerRef.name },
              { name: 'OMB_PROJECT_COMPUTER_NAMESPACE', value: spec.namespace },
            ],
            volumeMounts: [
              {
                name: 'project',
                mountPath: spec.commonGitMountPath,
                subPath: spec.commonGitSubPath,
              },
              {
                name: 'project',
                mountPath: spec.worktreeMountPath,
                subPath: spec.worktreeSubPath,
              },
              {
                name: 'project',
                mountPath: `${PROJECT_WORKSPACE_ROOT}/${spec.commonGitSubPath}`,
                subPath: spec.commonGitSubPath,
              },
            ],
          }],
          volumes: [{ name: 'project', persistentVolumeClaim: { claimName: spec.claimName } }],
          runtimeClassName: spec.runtimeClassName,
        },
      },
    });
  }

  private async createLegacyPod(spec: LegacyPodSpec): Promise<void> {
    const isS3 = spec.persistenceMode === 'S3';
    const env: k8s.V1EnvVar[] = [{ name: 'OMB_COMPUTER_GATEWAY_TOKEN_SHA256', value: spec.gatewayTokenHash }];
    if (isS3 && spec.s3Env) {
      env.push(
        { name: 'OMB_WORKSPACE_S3_BUCKET', value: spec.s3Env.bucket },
        { name: 'OMB_WORKSPACE_S3_PREFIX', value: spec.s3Env.prefix },
        { name: 'OMB_WORKSPACE_S3_REGION', value: spec.s3Env.region },
        { name: 'OMB_WORKSPACE_S3_SYNC_INTERVAL_SECONDS', value: String(spec.s3Env.syncIntervalSeconds) },
        { name: 'OMB_WORKSPACE_S3_SNAPSHOT_RETENTION', value: String(spec.s3Env.snapshotRetention) },
        { name: 'OMB_WORKSPACE_S3_MAX_ARCHIVE_BYTES', value: String(spec.s3Env.maxArchiveBytes) },
        { name: 'OMB_WORKSPACE_S3_COMPUTER_UID', value: spec.s3Env.computerUid },
      );
    }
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
        httpGet: { path: '/health', port: 8787 as unknown as k8s.IntOrString },
        initialDelaySeconds: 5,
        periodSeconds: 10,
        failureThreshold: 3,
      };
    }
    await this.core.createNamespacedPod({
      namespace: spec.namespace,
      body: {
        apiVersion: 'v1',
        kind: 'Pod',
        metadata: {
          name: spec.name,
          namespace: spec.namespace,
          labels: spec.labels,
          ownerReferences: [toOwnerRef(spec.ownerRef)],
        },
        spec: {
          restartPolicy: 'Always',
          automountServiceAccountToken: spec.automountServiceAccountToken ?? false,
          containers: [container],
          volumes: isS3
            ? [{ name: 'workspace', emptyDir: {} }]
            : [{ name: 'workspace', persistentVolumeClaim: { claimName: spec.claimName } }],
          runtimeClassName: spec.runtimeClassName,
          ...(isS3 ? { terminationGracePeriodSeconds: 60, serviceAccountName: spec.serviceAccountName } : {}),
        },
      },
    });
  }

  async createPvc(spec: LegacyPvcSpec): Promise<void> {
    await this.core.createNamespacedPersistentVolumeClaim({
      namespace: spec.namespace,
      body: {
        apiVersion: 'v1',
        kind: 'PersistentVolumeClaim',
        metadata: {
          name: spec.name,
          namespace: spec.namespace,
          labels: spec.labels,
          ownerReferences: [toOwnerRef(spec.ownerRef)],
        },
        spec: {
          accessModes: ['ReadWriteOnce'],
          resources: { requests: { storage: spec.size } },
          storageClassName: spec.storageClassName,
        },
      },
    });
  }

  async deletePvc(name: string, namespace: string): Promise<void> {
    await this.core.deleteNamespacedPersistentVolumeClaim({ name, namespace });
  }

  async patchPvcOwnerRef(name: string, namespace: string, ownerRef: OwnerRefSpec): Promise<void> {
    const pvc = await this.core.readNamespacedPersistentVolumeClaim({ name, namespace });
    const current = pvc.metadata?.ownerReferences ?? [];
    if (current.some((ref) => ref.uid === ownerRef.uid)) return;
    await this.core.patchNamespacedPersistentVolumeClaim({
      name,
      namespace,
      body: [{ op: 'add', path: '/metadata/ownerReferences', value: [...current, toOwnerRef(ownerRef)] }],
    });
  }

  async removePvcOwnerRef(name: string, namespace: string, ownerRef: OwnerRefSpec): Promise<void> {
    const pvc = await this.core.readNamespacedPersistentVolumeClaim({ name, namespace });
    const current = pvc.metadata?.ownerReferences ?? [];
    const filtered = current.filter((ref) => ref.uid !== ownerRef.uid);
    if (filtered.length === current.length) return;
    await this.core.patchNamespacedPersistentVolumeClaim({
      name,
      namespace,
      body: [{ op: 'add', path: '/metadata/ownerReferences', value: filtered }],
    });
  }

  async deletePod(name: string, namespace: string): Promise<void> {
    await this.core.deleteNamespacedPod({ name, namespace });
  }

  async deleteService(name: string, namespace: string): Promise<void> {
    await this.core.deleteNamespacedService({ name, namespace });
  }

  async stopComputer(name: string, namespace: string): Promise<void> {
    await this.customObjects.patchNamespacedCustomObject({
      group: 'mausbot.io',
      version: 'v1alpha1',
      namespace,
      plural: 'computers',
      name,
      body: [{ op: 'replace', path: '/spec/desiredState', value: 'Stopped' }],
    });
  }

  async patchComputerStatus(name: string, namespace: string, status: unknown): Promise<void> {
    await this.patchStatus('computers', name, namespace, status);
  }

  async patchProjectStatus(name: string, namespace: string, status: ProjectStatus): Promise<void> {
    await this.patchStatus('projects', name, namespace, status);
  }

  async addFinalizer(name: string, namespace: string, finalizer: string): Promise<void> {
    await this.addObjectFinalizer('computers', name, namespace, finalizer);
  }

  async removeFinalizer(name: string, namespace: string, finalizer: string): Promise<void> {
    await this.removeObjectFinalizer('computers', name, namespace, finalizer);
  }

  async addProjectFinalizer(name: string, namespace: string): Promise<void> {
    await this.addObjectFinalizer('projects', name, namespace, PROJECT_FINALIZER);
  }

  async removeProjectFinalizer(name: string, namespace: string): Promise<void> {
    await this.removeObjectFinalizer('projects', name, namespace, PROJECT_FINALIZER);
  }

  private async patchStatus(plural: string, name: string, namespace: string, status: unknown): Promise<void> {
    await this.customObjects.patchNamespacedCustomObjectStatus({
      group: 'mausbot.io',
      version: 'v1alpha1',
      namespace,
      plural,
      name,
      body: [{ op: 'add', path: '/status', value: status }],
    });
  }

  private async addObjectFinalizer(plural: string, name: string, namespace: string, finalizer: string): Promise<void> {
    const obj = await this.customObjects.getNamespacedCustomObject({
      group: 'mausbot.io', version: 'v1alpha1', namespace, plural, name,
    }) as { metadata?: { finalizers?: string[] } };
    const current = obj.metadata?.finalizers ?? [];
    if (current.includes(finalizer)) return;
    await this.customObjects.patchNamespacedCustomObject({
      group: 'mausbot.io', version: 'v1alpha1', namespace, plural, name,
      body: [{ op: 'add', path: '/metadata/finalizers', value: [...current, finalizer] }],
    });
  }

  private async removeObjectFinalizer(plural: string, name: string, namespace: string, finalizer: string): Promise<void> {
    const obj = await this.customObjects.getNamespacedCustomObject({
      group: 'mausbot.io', version: 'v1alpha1', namespace, plural, name,
    }) as { metadata?: { finalizers?: string[] } };
    const current = obj.metadata?.finalizers ?? [];
    const filtered = current.filter((value) => value !== finalizer);
    if (filtered.length === current.length) return;
    await this.customObjects.patchNamespacedCustomObject({
      group: 'mausbot.io', version: 'v1alpha1', namespace, plural, name,
      body: [{ op: 'add', path: '/metadata/finalizers', value: filtered }],
    });
  }
}

async function ignoreConflict(operation: Promise<unknown>): Promise<void> {
  try {
    await operation;
  } catch (error) {
    const value = error as { code?: number; statusCode?: number };
    if ((value.code ?? value.statusCode) !== 409) throw error;
  }
}

function toOwnerRef(or: OwnerRefSpec | ProjectOwnerRefSpec): k8s.V1OwnerReference {
  const ref = new k8s.V1OwnerReference();
  ref.apiVersion = or.apiVersion;
  ref.kind = or.kind;
  ref.name = or.name;
  ref.uid = or.uid;
  ref.controller = or.controller;
  ref.blockOwnerDeletion = or.blockOwnerDeletion;
  return ref;
}
