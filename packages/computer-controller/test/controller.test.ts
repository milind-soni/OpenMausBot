import { expect, it, vi } from 'vitest';
import { controllerHandlesComputer, isProjectComputer, readPodOrAbsent, readProjectPvcOrAbsent } from '../src/controller.js';

it('keeps legacy bot Computers on the legacy reconciler when Project support is enabled', () => {
  expect(isProjectComputer({
    spec: {
      classRef: 'linux-desktop-s3',
      owner: { kind: 'bot', id: 'bot-one' },
      desiredState: 'Running',
      persistence: { claimName: 'omb-bot-one' },
      gatewayTokenHash: 'a'.repeat(64),
    },
  })).toBe(false);
  expect(isProjectComputer({ metadata: { labels: { 'mausbot.io/project-workspace': 'true' } } })).toBe(true);
  const legacy = {};
  const project = { metadata: { labels: { 'mausbot.io/project-workspace': 'true' } } };
  expect(controllerHandlesComputer('project', legacy)).toBe(false);
  expect(controllerHandlesComputer('legacy', legacy)).toBe(true);
  expect(controllerHandlesComputer('project', project)).toBe(true);
  expect(controllerHandlesComputer('legacy', project)).toBe(false);
});

it('reads Pod digest and complete owner references for fail-closed reconciliation', async () => {
  const core = {
    readNamespacedPod: vi.fn(async () => ({
      metadata: {
        annotations: { 'mausbot.io/pod-spec-digest': 'digest-one' },
        ownerReferences: [
          { apiVersion: 'mausbot.io/v1alpha1', kind: 'Computer', uid: 'computer-uid-1', controller: true },
          { apiVersion: 'mausbot.io/v1alpha1', kind: 'Computer', uid: 'other-uid', controller: true },
        ],
      },
      status: { phase: 'Running', conditions: [{ type: 'Ready', status: 'True' }] },
    })),
  };
  const pod = await readPodOrAbsent(core as never, 'computer-1', 'fixture');
  expect(pod).toMatchObject({
    exists: true,
    digest: 'digest-one',
    phase: 'Running',
    readyConditionStatus: 'True',
  });
  expect(pod.ownerReferences).toHaveLength(2);
});

it('reads Project PVC access mode, phase and ownership without Computer mutation', async () => {
  const core = {
    readNamespacedPersistentVolumeClaim: vi.fn(async () => ({
      metadata: { ownerReferences: [{ apiVersion: 'mausbot.io/v1alpha1', kind: 'Project', uid: 'project-uid-1', controller: true }] },
      spec: { accessModes: ['ReadWriteMany'] },
      status: { phase: 'Bound' },
    })),
  };
  const pvc = await readProjectPvcOrAbsent(core as never, 'project-1', 'fixture');
  expect(pvc).toMatchObject({ exists: true, phase: 'Bound', accessModes: ['ReadWriteMany'] });
});
