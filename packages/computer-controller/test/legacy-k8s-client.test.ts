import { describe, it, expect, vi } from 'vitest';
import { LiveK8sClient } from '../src/k8s-client.js';
import type { OwnerRefSpec } from '../src/reconciler.js';
import type { LegacyPodSpec as PodSpec } from '../src/legacy-reconciler.js';

function mockCoreV1Api() {
  const calls: Array<{ method: string; args: unknown }> = [];
  let pvcOwnerReferences: Array<Record<string, unknown>> | undefined = undefined;

  const api = {
    _calls: calls,
    _setPvcOwnerReferences(refs: Array<Record<string, unknown>> | undefined) {
      pvcOwnerReferences = refs;
    },
    _getPvcOwnerReferences() {
      return pvcOwnerReferences;
    },

    readNamespacedPersistentVolumeClaim: vi.fn(
      async (_param: { name: string; namespace: string }) => {
        calls.push({ method: 'readNamespacedPersistentVolumeClaim', args: _param });
        return {
          metadata: {
            ownerReferences: pvcOwnerReferences,
          },
        };
      },
    ),

    patchNamespacedPersistentVolumeClaim: vi.fn(
      async (param: { name: string; namespace: string; body: unknown }) => {
        calls.push({ method: 'patchNamespacedPersistentVolumeClaim', args: param });
        const body = param.body as Array<{ path: string; value: Array<Record<string, unknown>> }>;
        if (body[0]?.path === '/metadata/ownerReferences') {
          pvcOwnerReferences = body[0].value;
        }
        return {};
      },
    ),

    createNamespacedPersistentVolumeClaim: vi.fn(async (_param: unknown) => {
      calls.push({ method: 'createNamespacedPersistentVolumeClaim', args: _param });
      return {};
    }),

    createNamespacedService: vi.fn(async (_param: unknown) => {
      calls.push({ method: 'createNamespacedService', args: _param });
      return {};
    }),

    createNamespacedPod: vi.fn(async (_param: unknown) => {
      calls.push({ method: 'createNamespacedPod', args: _param });
      return {};
    }),

    deleteNamespacedPod: vi.fn(async (_param: unknown) => {
      calls.push({ method: 'deleteNamespacedPod', args: _param });
      return {};
    }),

    deleteNamespacedService: vi.fn(async (_param: unknown) => {
      calls.push({ method: 'deleteNamespacedService', args: _param });
      return {};
    }),

    deleteNamespacedPersistentVolumeClaim: vi.fn(async (_param: unknown) => {
      calls.push({ method: 'deleteNamespacedPersistentVolumeClaim', args: _param });
      return {};
    }),
  };

  return api;
}

function mockCustomObjectsApi() {
  const calls: Array<{ method: string; args: unknown }> = [];
  let finalizers: string[] | undefined = undefined;

  const api = {
    _calls: calls,
    _setFinalizers(f: string[] | undefined) {
      finalizers = f;
    },
    _getFinalizers() {
      return finalizers;
    },

    getNamespacedCustomObject: vi.fn(
      async (_param: { group: string; version: string; namespace: string; plural: string; name: string }) => {
        calls.push({ method: 'getNamespacedCustomObject', args: _param });
        return {
          metadata: {
            finalizers: finalizers,
          },
        };
      },
    ),

    patchNamespacedCustomObject: vi.fn(
      async (param: { group: string; version: string; namespace: string; plural: string; name: string; body: unknown }) => {
        calls.push({ method: 'patchNamespacedCustomObject', args: param });
        const body = param.body as Array<{ path: string; value: string[] }>;
        if (body[0]?.path === '/metadata/finalizers') {
          finalizers = body[0].value;
        }
        return {};
      },
    ),

    patchNamespacedCustomObjectStatus: vi.fn(
      async (param: { group: string; version: string; namespace: string; plural: string; name: string; body: unknown }) => {
        calls.push({ method: 'patchNamespacedCustomObjectStatus', args: param });
        return {};
      },
    ),

    listNamespacedCustomObject: vi.fn(async () => {
      return { items: [] };
    }),
  };

  return api;
}

function createKubeConfig(
  core: ReturnType<typeof mockCoreV1Api>,
  custom: ReturnType<typeof mockCustomObjectsApi>,
) {
  let callCount = 0;
  return {
    makeApiClient: vi.fn((_apiClass: new (...args: unknown[]) => unknown) => {
      callCount++;
      if (callCount === 1) return core;
      return custom;
    }),
  } as any;
}

const OWNER_REF: OwnerRefSpec = {
  apiVersion: 'mausbot.io/v1alpha1',
  kind: 'Computer',
  name: 'test-computer',
  uid: 'comp-uid-1',
  controller: true,
  blockOwnerDeletion: true,
};

const OTHER_OWNER_REF: OwnerRefSpec = {
  apiVersion: 'mausbot.io/v1alpha1',
  kind: 'Computer',
  name: 'other-computer',
  uid: 'other-uid',
  controller: true,
  blockOwnerDeletion: true,
};

const POD_SPEC: PodSpec = {
  name: 'test-pod',
  namespace: 'test-ns',
  image: 'ghcr.io/openmausbot/desktop:latest',
  resources: { requests: { cpu: '2', memory: '4Gi' } },
  claimName: 'data-pvc',
  labels: { 'app.kubernetes.io/part-of': 'openmausbot' },
  ownerRef: OWNER_REF,
  gatewayTokenHash: 'abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789',
};

describe('LiveK8sClient', () => {
  describe('addFinalizer', () => {
    it('adds finalizer from absent state using JSON patch', async () => {
      const core = mockCoreV1Api();
      const custom = mockCustomObjectsApi();
      custom._setFinalizers(undefined); // absent
      const client = new LiveK8sClient(createKubeConfig(core, custom), 'test-ns');

      await client.addFinalizer('test-cr', 'test-ns', 'mausbot.io/computer-cleanup');

      expect(custom._calls[0].method).toBe('getNamespacedCustomObject');
      const patchCall = custom._calls[1];
      expect(patchCall.method).toBe('patchNamespacedCustomObject');
      const body = (patchCall.args as any).body;
      expect(body).toEqual([
        { op: 'add', path: '/metadata/finalizers', value: ['mausbot.io/computer-cleanup'] },
      ]);
      expect(custom._getFinalizers()).toEqual(['mausbot.io/computer-cleanup']);
    });

    it('preserves existing unrelated finalizer on add', async () => {
      const core = mockCoreV1Api();
      const custom = mockCustomObjectsApi();
      custom._setFinalizers(['some-other/finalizer']);
      const client = new LiveK8sClient(createKubeConfig(core, custom), 'test-ns');

      await client.addFinalizer('test-cr', 'test-ns', 'mausbot.io/computer-cleanup');

      const patchCall = custom._calls[1];
      const body = (patchCall.args as any).body;
      expect(body).toEqual([
        { op: 'add', path: '/metadata/finalizers', value: ['some-other/finalizer', 'mausbot.io/computer-cleanup'] },
      ]);
      expect(custom._getFinalizers()).toEqual([
        'some-other/finalizer',
        'mausbot.io/computer-cleanup',
      ]);
    });

    it('preserves existing unrelated finalizer on remove', async () => {
      const core = mockCoreV1Api();
      const custom = mockCustomObjectsApi();
      custom._setFinalizers(['some-other/finalizer', 'mausbot.io/computer-cleanup']);
      const client = new LiveK8sClient(createKubeConfig(core, custom), 'test-ns');

      await client.removeFinalizer('test-cr', 'test-ns', 'mausbot.io/computer-cleanup');

      const patchCall = custom._calls[1];
      const body = (patchCall.args as any).body;
      expect(body).toEqual([
        { op: 'add', path: '/metadata/finalizers', value: ['some-other/finalizer'] },
      ]);
      expect(custom._getFinalizers()).toEqual(['some-other/finalizer']);
    });

    it('skips patch when finalizer already present', async () => {
      const core = mockCoreV1Api();
      const custom = mockCustomObjectsApi();
      custom._setFinalizers(['mausbot.io/computer-cleanup']);
      const client = new LiveK8sClient(createKubeConfig(core, custom), 'test-ns');

      await client.addFinalizer('test-cr', 'test-ns', 'mausbot.io/computer-cleanup');

      expect(custom._calls.length).toBe(1);
    });

    it('skips patch when finalizer not present on remove', async () => {
      const core = mockCoreV1Api();
      const custom = mockCustomObjectsApi();
      custom._setFinalizers([]);
      const client = new LiveK8sClient(createKubeConfig(core, custom), 'test-ns');

      await client.removeFinalizer('test-cr', 'test-ns', 'mausbot.io/computer-cleanup');

      expect(custom._calls.length).toBe(1);
    });
  });

  describe('patchPvcOwnerRef', () => {
    it('adds owner ref from absent state using JSON patch', async () => {
      const core = mockCoreV1Api();
      const custom = mockCustomObjectsApi();
      core._setPvcOwnerReferences(undefined); // absent
      const client = new LiveK8sClient(createKubeConfig(core, custom), 'test-ns');

      await client.patchPvcOwnerRef('data-pvc', 'test-ns', OWNER_REF);

      expect(core._calls[0].method).toBe('readNamespacedPersistentVolumeClaim');
      const patchCall = core._calls[1];
      expect(patchCall.method).toBe('patchNamespacedPersistentVolumeClaim');
      const body = (patchCall.args as any).body;
      expect(body).toEqual([
        {
          op: 'add',
          path: '/metadata/ownerReferences',
          value: [
            {
              apiVersion: 'mausbot.io/v1alpha1',
              kind: 'Computer',
              name: 'test-computer',
              uid: 'comp-uid-1',
              controller: true,
              blockOwnerDeletion: true,
            },
          ],
        },
      ]);
    });

    it('preserves unrelated owner refs on add', async () => {
      const core = mockCoreV1Api();
      const custom = mockCustomObjectsApi();
      core._setPvcOwnerReferences([
        { uid: 'existing-uid', kind: 'SomeOther', apiVersion: 'v1', name: 'existing', controller: false, blockOwnerDeletion: false },
      ]);
      const client = new LiveK8sClient(createKubeConfig(core, custom), 'test-ns');

      await client.patchPvcOwnerRef('data-pvc', 'test-ns', OWNER_REF);

      const patchCall = core._calls[1];
      const body = (patchCall.args as any).body;
      expect(body[0].value).toHaveLength(2);
      expect(body[0].value[0].uid).toBe('existing-uid');
      expect(body[0].value[1].uid).toBe('comp-uid-1');
    });

    it('preserves unrelated owner refs on remove', async () => {
      const core = mockCoreV1Api();
      const custom = mockCustomObjectsApi();
      core._setPvcOwnerReferences([
        { uid: 'existing-uid', kind: 'SomeOther', apiVersion: 'v1', name: 'existing', controller: false, blockOwnerDeletion: false },
        { uid: 'comp-uid-1', apiVersion: 'mausbot.io/v1alpha1', kind: 'Computer', name: 'test-computer', controller: true, blockOwnerDeletion: true },
      ]);
      const client = new LiveK8sClient(createKubeConfig(core, custom), 'test-ns');

      await client.removePvcOwnerRef('data-pvc', 'test-ns', OWNER_REF);

      const patchCall = core._calls[1];
      const body = (patchCall.args as any).body;
      expect(body[0].value).toHaveLength(1);
      expect(body[0].value[0].uid).toBe('existing-uid');
    });

    it('skips patch when owner ref already present', async () => {
      const core = mockCoreV1Api();
      const custom = mockCustomObjectsApi();
      core._setPvcOwnerReferences([
        { uid: 'comp-uid-1', apiVersion: 'mausbot.io/v1alpha1', kind: 'Computer', name: 'test-computer', controller: true, blockOwnerDeletion: true },
      ]);
      const client = new LiveK8sClient(createKubeConfig(core, custom), 'test-ns');

      await client.patchPvcOwnerRef('data-pvc', 'test-ns', OWNER_REF);

      expect(core._calls.length).toBe(1);
    });

    it('skips patch when owner ref not present on remove', async () => {
      const core = mockCoreV1Api();
      const custom = mockCustomObjectsApi();
      core._setPvcOwnerReferences([
        { uid: 'some-other-uid', kind: 'Other', apiVersion: 'v1', name: 'other', controller: false, blockOwnerDeletion: false },
      ]);
      const client = new LiveK8sClient(createKubeConfig(core, custom), 'test-ns');

      await client.removePvcOwnerRef('data-pvc', 'test-ns', OTHER_OWNER_REF);

      expect(core._calls.length).toBe(1);
    });
  });

  describe('patchComputerStatus', () => {
    it('calls patchNamespacedCustomObjectStatus with a JSON patch', async () => {
      const core = mockCoreV1Api();
      const custom = mockCustomObjectsApi();
      const client = new LiveK8sClient(createKubeConfig(core, custom), 'test-ns');

      const statusPayload = {
        phase: 'Ready',
        observedGeneration: 1,
        podName: 'computer-comp-uid-1',
        endpoint: 'http://computer-comp-uid-1.test-ns.svc.cluster.local:8787',
        conditions: [
          {
            type: 'Ready',
            status: 'True',
            lastTransitionTime: '2025-01-01T00:00:00Z',
            reason: 'Ready',
            message: 'Pod is ready',
          },
        ],
      };

      await client.patchComputerStatus('test-cr', 'test-ns', statusPayload);

      expect(custom._calls.length).toBe(1);
      const call = custom._calls[0];
      expect(call.method).toBe('patchNamespacedCustomObjectStatus');
      const args = call.args as any;
      expect(args.group).toBe('mausbot.io');
      expect(args.version).toBe('v1alpha1');
      expect(args.namespace).toBe('test-ns');
      expect(args.plural).toBe('computers');
      expect(args.name).toBe('test-cr');
      expect(args.body).toEqual([{ op: 'add', path: '/status', value: statusPayload }]);
    });
  });

  describe('createService', () => {
    it('creates ClusterIP Service with http:8787 and novnc:6901 ports', async () => {
      const core = mockCoreV1Api();
      const custom = mockCustomObjectsApi();
      const client = new LiveK8sClient(createKubeConfig(core, custom), 'test-ns');

      await client.createService({
        name: 'computer-comp-uid-1',
        namespace: 'test-ns',
        labels: { 'app.kubernetes.io/part-of': 'openmausbot', 'mausbot.io/computer-uid': 'comp-uid-1' },
        selector: { 'mausbot.io/computer-uid': 'comp-uid-1' },
        ownerRef: OWNER_REF,
      });

      expect(core._calls.length).toBe(1);
      const call = core._calls[0];
      expect(call.method).toBe('createNamespacedService');
      const body = (call.args as any).body;

      expect(body.spec.type).toBe('ClusterIP');
      expect(body.spec.ports).toHaveLength(2);

      const httpPort = body.spec.ports.find((p: any) => p.name === 'http');
      expect(httpPort).toBeDefined();
      expect(httpPort.port).toBe(8787);
      expect(httpPort.targetPort).toBe(8787);
      expect(httpPort.protocol).toBe('TCP');

      const novncPort = body.spec.ports.find((p: any) => p.name === 'novnc');
      expect(novncPort).toBeDefined();
      expect(novncPort.port).toBe(6901);
      expect(novncPort.targetPort).toBe(6901);
      expect(novncPort.protocol).toBe('TCP');

      expect(body.spec.selector).toEqual({ 'mausbot.io/computer-uid': 'comp-uid-1' });
    });
  });

  describe('createPod', () => {
    it('maps ports 8787 (http) and 6901 (novnc), mount /home/cua/workspace, token hash env, automountServiceAccountToken false', async () => {
      const core = mockCoreV1Api();
      const custom = mockCustomObjectsApi();
      const client = new LiveK8sClient(createKubeConfig(core, custom), 'test-ns');

      await client.createPod(POD_SPEC);

      expect(core._calls.length).toBe(1);
      const call = core._calls[0];
      expect(call.method).toBe('createNamespacedPod');
      const body = (call.args as any).body;

      expect(body.spec.automountServiceAccountToken).toBe(false);

      expect(body.spec.containers).toHaveLength(1);
      const container = body.spec.containers[0];
      expect(container.ports).toHaveLength(2);

      const httpPort = container.ports.find((p: any) => p.name === 'http');
      expect(httpPort).toBeDefined();
      expect(httpPort.containerPort).toBe(8787);
      expect(httpPort.protocol).toBe('TCP');

      const novncPort = container.ports.find((p: any) => p.name === 'novnc');
      expect(novncPort).toBeDefined();
      expect(novncPort.containerPort).toBe(6901);
      expect(novncPort.protocol).toBe('TCP');

      expect(container.volumeMounts).toHaveLength(1);
      expect(container.volumeMounts[0].mountPath).toBe('/home/cua/workspace');
      expect(container.volumeMounts[0].name).toBe('workspace');

      const tokenEnv = container.env.find(
        (e: { name: string }) => e.name === 'OMB_COMPUTER_GATEWAY_TOKEN_SHA256',
      );
      expect(tokenEnv).toBeDefined();
      expect(tokenEnv.value).toBe('abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789');

      expect(body.spec.volumes).toHaveLength(1);
      expect(body.spec.volumes[0].persistentVolumeClaim.claimName).toBe('data-pvc');
    });

    it('writes the Computer UID literally for S3 drift comparison', async () => {
      const core = mockCoreV1Api();
      const custom = mockCustomObjectsApi();
      const client = new LiveK8sClient(createKubeConfig(core, custom), 'test-ns');

      await client.createPod({
        ...POD_SPEC,
        persistenceMode: 'S3',
        s3Env: {
          bucket: 'bucket', prefix: 'prefix', region: 'us-east-1', syncIntervalSeconds: 300,
          snapshotRetention: 3, maxArchiveBytes: 1024, computerUid: 'computer-uid-1',
        },
      });

      const body = (core._calls[0].args as any).body;
      const uid = body.spec.containers[0].env.find((e: { name: string }) => e.name === 'OMB_WORKSPACE_S3_COMPUTER_UID');
      expect(uid).toEqual({ name: 'OMB_WORKSPACE_S3_COMPUTER_UID', value: 'computer-uid-1' });
    });
  });
});