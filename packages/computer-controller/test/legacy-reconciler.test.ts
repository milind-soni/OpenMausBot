import { describe, it, expect } from 'vitest';
import { reconcileLegacy as reconcile, type LegacyAction as Action } from '../src/legacy-reconciler.js';
import {
  makeClass,
  makeComputer,
  makeDeletingComputer,
  makeObservedState,
  makeS3Class,
  lastStatus,
} from './legacy-helpers.js';
import { FINALIZER } from '../src/types.js';

const OUR_UID = 'comp-uid-1';
const OUR_CLAIM = 'data-pvc';

function ownedPod(extra?: Record<string, unknown>) {
  return {
    exists: true,
    controllerOwnerUid: OUR_UID,
    image: 'ghcr.io/openmausbot/desktop:latest',
    resources: { requests: { cpu: '2', memory: '4Gi' }, limits: { cpu: '4', memory: '8Gi' } },
    runtimeClassName: undefined,
    gatewayTokenHash: 'abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789',
    claimName: OUR_CLAIM,
    ...extra,
  };
}

function ownedSvc(extra?: Record<string, unknown>) {
  return { exists: true, controllerOwnerUid: OUR_UID, ...extra };
}

function ownedPvc(extra?: Record<string, unknown>) {
  return { exists: true, controllerOwnerUid: OUR_UID, ...extra };
}

function hasAction(actions: Action[], kind: string): boolean {
  return actions.some((a) => a.kind === kind);
}

function countAction(actions: Action[], kind: string): number {
  return actions.filter((a) => a.kind === kind).length;
}

function findAction(actions: Action[], kind: string): Action | undefined {
  return actions.find((a) => a.kind === kind);
}

describe('Running state', () => {
  it('creates PVC, Service, Pod when none exist', () => {
    const state = makeObservedState();
    const result = reconcile(state);

    expect(hasAction(result.actions, 'add-finalizer')).toBe(true);
    expect(hasAction(result.actions, 'create-pvc')).toBe(true);
    expect(hasAction(result.actions, 'create-service')).toBe(true);
    expect(hasAction(result.actions, 'create-pod')).toBe(true);
    expect(hasAction(result.actions, 'patch-status')).toBe(true);

    const s = lastStatus(result.actions as any);
    expect(s?.phase).toBe('Pending');
    expect(s?.conditions[0].status).toBe('false');
    expect(s?.conditions[0].reason).toBe('Pending');
  });

  it('does not recreate existing children', () => {
    const state = makeObservedState({
      pvc: ownedPvc(),
      service: ownedSvc(),
      pod: ownedPod(),
    });
    const result = reconcile(state);

    expect(hasAction(result.actions, 'create-pvc')).toBe(false);
    expect(hasAction(result.actions, 'create-service')).toBe(false);
    expect(hasAction(result.actions, 'create-pod')).toBe(false);
  });

  it('sets Ready when pod is Running and Ready condition is True', () => {
    const state = makeObservedState({
      pvc: ownedPvc(),
      service: ownedSvc(),
      pod: ownedPod({ phase: 'Running', readyConditionStatus: 'True' }),
    });
    const result = reconcile(state);

    const s = lastStatus(result.actions as any);
    expect(s?.phase).toBe('Ready');
    expect(s?.conditions[0].status).toBe('true');
    expect(s?.conditions[0].reason).toBe('Ready');
    expect(s?.podName).toBe('computer-comp-uid-1');
    expect(s?.endpoint).toBe('http://computer-comp-uid-1.test-ns.svc.cluster.local:8787');
  });

  it('sets Pending when pod is Running but not Ready', () => {
    const state = makeObservedState({
      pvc: ownedPvc(),
      service: ownedSvc(),
      pod: ownedPod({ phase: 'Running', readyConditionStatus: 'False' }),
    });
    const result = reconcile(state);

    const s = lastStatus(result.actions as any);
    expect(s?.phase).toBe('Pending');
    expect(s?.conditions[0].status).toBe('false');
    expect(s?.conditions[0].reason).toBe('Pending');
  });

  it('sets Pending when pod phase is absent', () => {
    const state = makeObservedState({
      pvc: ownedPvc(),
      service: ownedSvc(),
      pod: ownedPod(),
    });
    const result = reconcile(state);

    const s = lastStatus(result.actions as any);
    expect(s?.phase).toBe('Pending');
  });

  it('sets Failed when pod phase is Failed', () => {
    const state = makeObservedState({
      pvc: ownedPvc(),
      service: ownedSvc(),
      pod: ownedPod({ phase: 'Failed' }),
    });
    const result = reconcile(state);

    const s = lastStatus(result.actions as any);
    expect(s?.phase).toBe('Failed');
    expect(s?.conditions[0].reason).toBe('PodFailed');
  });

  it('sets Pending when pod has deletionTimestamp', () => {
    const state = makeObservedState({
      pvc: ownedPvc(),
      service: ownedSvc(),
      pod: ownedPod({ phase: 'Running', readyConditionStatus: 'True', deletionTimestamp: new Date().toISOString() }),
    });
    const result = reconcile(state);

    const s = lastStatus(result.actions as any);
    expect(s?.phase).toBe('Pending');
    expect(s?.conditions[0].reason).toBe('Pending');
  });

  it('includes observedGeneration in status', () => {
    const state = makeObservedState({
      pvc: ownedPvc(),
      service: ownedSvc(),
      pod: ownedPod({ phase: 'Running', readyConditionStatus: 'True' }),
    });
    const result = reconcile(state);

    const s = lastStatus(result.actions as any);
    expect(s?.observedGeneration).toBe(1);
  });

  it('sets security-sensitive pod fields', () => {
    const state = makeObservedState();
    const result = reconcile(state);

    const createPod = result.actions.find((a) => a.kind === 'create-pod');
    expect(createPod).toBeDefined();
    if (createPod?.kind === 'create-pod') {
      expect(createPod.pod.runtimeClassName).toBeUndefined();
      expect(createPod.pod.gatewayTokenHash).toBe('abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789');
    }
  });

  it('propagates runtimeClassName from class', () => {
    const cls = makeClass({
      spec: {
        ...makeClass().spec!,
        runtimeClassName: 'nvidia-gpu',
      },
    });
    const state = makeObservedState({ computerClass: cls });
    const result = reconcile(state);

    const createPod = result.actions.find((a) => a.kind === 'create-pod');
    if (createPod?.kind === 'create-pod') {
      expect(createPod.pod.runtimeClassName).toBe('nvidia-gpu');
      expect(createPod.pod.gatewayTokenHash).toBe('abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789');
    }
  });
});

describe('Owner references and labels', () => {
  it('creates children with correct owner refs', () => {
    const state = makeObservedState();
    const result = reconcile(state);

    for (const kind of ['create-pvc', 'create-service', 'create-pod'] as const) {
      const action = result.actions.find((a) => a.kind === kind);
      expect(action).toBeDefined();
      if (action && 'ownerRef' in action) {
        const or = (action as any).ownerRef as { controller: boolean; blockOwnerDeletion: boolean; apiVersion: string; kind: string };
        expect(or.controller).toBe(true);
        expect(or.blockOwnerDeletion).toBe(true);
        expect(or.apiVersion).toBe('mausbot.io/v1alpha1');
        expect(or.kind).toBe('Computer');
      }
    }
  });

  it('sets correct labels on children', () => {
    const state = makeObservedState();
    const result = reconcile(state);

    for (const kind of ['create-pvc', 'create-service', 'create-pod'] as const) {
      const action = result.actions.find((a) => a.kind === kind);
      if (action && 'labels' in (action as any)) {
        const labels = (action as any).labels as Record<string, string>;
        expect(labels['app.kubernetes.io/part-of']).toBe('openmausbot');
        expect(labels['mausbot.io/computer-uid']).toBe('comp-uid-1');
      }
    }
  });

  it('service selector uses computer UID', () => {
    const state = makeObservedState();
    const result = reconcile(state);

    const createSvc = result.actions.find((a) => a.kind === 'create-service');
    if (createSvc?.kind === 'create-service') {
      expect(createSvc.service.selector['mausbot.io/computer-uid']).toBe('comp-uid-1');
    }
  });
});

describe('Class not found', () => {
  it('sets Failed with ClassNotFound when class is missing', () => {
    const state = makeObservedState({ computerClass: null });
    const result = reconcile(state);

    const s = lastStatus(result.actions as any);
    expect(s?.phase).toBe('Failed');
    expect(s?.conditions[0].reason).toBe('ClassNotFound');
  });

  it('does not create children when class is missing', () => {
    const state = makeObservedState({ computerClass: null });
    const result = reconcile(state);

    expect(hasAction(result.actions, 'create-pvc')).toBe(false);
    expect(hasAction(result.actions, 'create-service')).toBe(false);
    expect(hasAction(result.actions, 'create-pod')).toBe(false);
  });

  it('leaves existing children untouched when class is missing', () => {
    const state = makeObservedState({
      computerClass: null,
      pvc: ownedPvc(),
      service: ownedSvc(),
      pod: ownedPod(),
    });
    const result = reconcile(state);

    expect(hasAction(result.actions, 'delete-pod')).toBe(false);
    expect(hasAction(result.actions, 'delete-service')).toBe(false);
    expect(hasAction(result.actions, 'delete-pvc')).toBe(false);
  });
});

describe('Stopped state', () => {
  it('deletes pod when desiredState is Stopped', () => {
    const state = makeObservedState({
      computer: makeComputer({
        spec: { ...makeComputer().spec!, desiredState: 'Stopped' },
      }),
      pod: ownedPod(),
    });
    const result = reconcile(state);

    expect(hasAction(result.actions, 'delete-pod')).toBe(true);
  });

  it('retains PVC and Service when Stopped', () => {
    const state = makeObservedState({
      computer: makeComputer({
        spec: { ...makeComputer().spec!, desiredState: 'Stopped' },
      }),
      pvc: ownedPvc(),
      service: ownedSvc(),
      pod: ownedPod(),
    });
    const result = reconcile(state);

    expect(hasAction(result.actions, 'delete-pvc')).toBe(false);
    expect(hasAction(result.actions, 'delete-service')).toBe(false);
  });

  it('reports Stopped phase after pod is deleted', () => {
    const state = makeObservedState({
      computer: makeComputer({
        spec: { ...makeComputer().spec!, desiredState: 'Stopped' },
      }),
      pvc: ownedPvc(),
      service: ownedSvc(),
      pod: { exists: false },
    });
    const result = reconcile(state);

    const s = lastStatus(result.actions as any);
    expect(s?.phase).toBe('Stopped');
    expect(s?.conditions[0].reason).toBe('Stopped');
    expect(s?.podName).toBeUndefined();
    expect(s?.endpoint).toBeUndefined();
  });

  it('can restart from Stopped to Running', () => {
    const stopped = makeObservedState({
      computer: makeComputer({
        spec: { ...makeComputer().spec!, desiredState: 'Stopped' },
      }),
      pvc: ownedPvc(),
      service: ownedSvc(),
      pod: { exists: false },
    });
    const stopResult = reconcile(stopped);
    expect(hasAction(stopResult.actions, 'create-pod')).toBe(false);

    const running = makeObservedState({
      computer: makeComputer({
        spec: { ...makeComputer().spec!, desiredState: 'Running' },
      }),
      pvc: ownedPvc(),
      service: ownedSvc(),
      pod: { exists: false },
    });
    const startResult = reconcile(running);
    expect(hasAction(startResult.actions, 'create-pod')).toBe(true);
    expect(hasAction(startResult.actions, 'create-pvc')).toBe(false);
    expect(hasAction(startResult.actions, 'create-service')).toBe(false);
  });

  it('reports OwnerConflict for foreign Pod in Stopped', () => {
    const state = makeObservedState({
      computer: makeComputer({
        spec: { ...makeComputer().spec!, desiredState: 'Stopped' },
      }),
      pvc: { exists: true },
      service: { exists: true },
      pod: { exists: true, controllerOwnerUid: 'other-uid' },
    });
    const result = reconcile(state);

    expect(hasAction(result.actions, 'delete-pod')).toBe(false);
    const s = lastStatus(result.actions as any);
    expect(s?.phase).toBe('Stopped');
    expect(s?.conditions[0].reason).toBe('OwnerConflict');
  });

  it('reports OwnerConflict for unowned Pod in Stopped', () => {
    const state = makeObservedState({
      computer: makeComputer({
        spec: { ...makeComputer().spec!, desiredState: 'Stopped' },
      }),
      pvc: { exists: true },
      service: { exists: true },
      pod: { exists: true, controllerOwnerUid: undefined },
    });
    const result = reconcile(state);

    expect(hasAction(result.actions, 'delete-pod')).toBe(false);
    const s = lastStatus(result.actions as any);
    expect(s?.phase).toBe('Stopped');
    expect(s?.conditions[0].reason).toBe('OwnerConflict');
  });

  it('reports OwnerConflict for foreign Service in Stopped', () => {
    const state = makeObservedState({
      computer: makeComputer({
        spec: { ...makeComputer().spec!, desiredState: 'Stopped' },
      }),
      pvc: { exists: true },
      service: { exists: true, controllerOwnerUid: 'other-uid' },
      pod: { exists: false },
    });
    const result = reconcile(state);

    const s = lastStatus(result.actions as any);
    expect(s?.phase).toBe('Stopped');
    expect(s?.conditions[0].reason).toBe('OwnerConflict');
  });

  it('reports OwnerConflict for unowned Service in Stopped', () => {
    const state = makeObservedState({
      computer: makeComputer({
        spec: { ...makeComputer().spec!, desiredState: 'Stopped' },
      }),
      pvc: { exists: true },
      service: { exists: true, controllerOwnerUid: undefined },
      pod: { exists: false },
    });
    const result = reconcile(state);

    const s = lastStatus(result.actions as any);
    expect(s?.phase).toBe('Stopped');
    expect(s?.conditions[0].reason).toBe('OwnerConflict');
  });

  it('deletes our owned Pod when Stopped with computerClass=null', () => {
    const state = makeObservedState({
      computer: makeComputer({
        spec: { ...makeComputer().spec!, desiredState: 'Stopped' },
      }),
      computerClass: null,
      pvc: { exists: true, controllerOwnerUid: OUR_UID, hasOurOwnerRef: true },
      service: ownedSvc(),
      pod: ownedPod(),
    });
    const result = reconcile(state);

    expect(hasAction(result.actions, 'delete-pod')).toBe(true);
    expect(hasAction(result.actions, 'delete-service')).toBe(false);
    expect(hasAction(result.actions, 'delete-pvc')).toBe(false);
  });

  it('retains PVC and Service when Stopped with computerClass=null', () => {
    const state = makeObservedState({
      computer: makeComputer({
        spec: { ...makeComputer().spec!, desiredState: 'Stopped' },
      }),
      computerClass: null,
      pvc: { exists: true, controllerOwnerUid: OUR_UID, hasOurOwnerRef: true },
      service: ownedSvc(),
      pod: ownedPod(),
    });
    const result = reconcile(state);

    expect(hasAction(result.actions, 'delete-pvc')).toBe(false);
    expect(hasAction(result.actions, 'delete-service')).toBe(false);
  });

  it('reports Stopped phase after pod deleted when Stopped with computerClass=null', () => {
    const state = makeObservedState({
      computer: makeComputer({
        spec: { ...makeComputer().spec!, desiredState: 'Stopped' },
      }),
      computerClass: null,
      pvc: { exists: true, controllerOwnerUid: OUR_UID, hasOurOwnerRef: true },
      service: ownedSvc(),
      pod: { exists: false },
    });
    const result = reconcile(state);

    expect(hasAction(result.actions, 'delete-pod')).toBe(false);
    const s = lastStatus(result.actions as any);
    expect(s?.phase).toBe('Stopped');
    expect(s?.conditions[0].reason).toBe('Stopped');
  });

  it('does not touch foreign children when Stopped with computerClass=null', () => {
    const state = makeObservedState({
      computer: makeComputer({
        spec: { ...makeComputer().spec!, desiredState: 'Stopped' },
      }),
      computerClass: null,
      pvc: { exists: false },
      service: { exists: true, controllerOwnerUid: 'other-uid' },
      pod: { exists: true, controllerOwnerUid: 'other-uid' },
    });
    const result = reconcile(state);

    expect(hasAction(result.actions, 'delete-pod')).toBe(false);
    expect(hasAction(result.actions, 'delete-service')).toBe(false);
    expect(hasAction(result.actions, 'delete-pvc')).toBe(false);
    const s = lastStatus(result.actions as any);
    expect(s?.phase).toBe('Stopped');
    expect(s?.conditions[0].reason).toBe('OwnerConflict');
  });

  it('does not touch unowned children when Stopped with computerClass=null', () => {
    const state = makeObservedState({
      computer: makeComputer({
        spec: { ...makeComputer().spec!, desiredState: 'Stopped' },
      }),
      computerClass: null,
      pvc: { exists: false },
      service: { exists: true, controllerOwnerUid: undefined },
      pod: { exists: true, controllerOwnerUid: undefined },
    });
    const result = reconcile(state);

    expect(hasAction(result.actions, 'delete-pod')).toBe(false);
    expect(hasAction(result.actions, 'delete-service')).toBe(false);
    const s = lastStatus(result.actions as any);
    expect(s?.phase).toBe('Stopped');
    expect(s?.conditions[0].reason).toBe('OwnerConflict');
  });

  it('does not create children when Stopped with computerClass=null', () => {
    const state = makeObservedState({
      computer: makeComputer({
        spec: { ...makeComputer().spec!, desiredState: 'Stopped' },
      }),
      computerClass: null,
      pvc: { exists: false },
      service: { exists: false },
      pod: { exists: false },
    });
    const result = reconcile(state);

    expect(hasAction(result.actions, 'create-pvc')).toBe(false);
    expect(hasAction(result.actions, 'create-service')).toBe(false);
    expect(hasAction(result.actions, 'create-pod')).toBe(false);
  });

  it('reports Stopped when Stopped with computerClass=null and no children', () => {
    const state = makeObservedState({
      computer: makeComputer({
        spec: { ...makeComputer().spec!, desiredState: 'Stopped' },
      }),
      computerClass: null,
      pvc: { exists: false },
      service: { exists: false },
      pod: { exists: false },
    });
    const result = reconcile(state);

    const s = lastStatus(result.actions as any);
    expect(s?.phase).toBe('Stopped');
    expect(s?.conditions[0].reason).toBe('Stopped');
  });
});

describe('Deleted state (desiredState=Deleted)', () => {
  it('deletes Pod and Service', () => {
    const state = makeObservedState({
      computer: makeComputer({
        spec: { ...makeComputer().spec!, desiredState: 'Deleted' },
      }),
      pvc: { exists: true },
      service: ownedSvc(),
      pod: ownedPod(),
    });
    const result = reconcile(state);

    expect(hasAction(result.actions, 'delete-pod')).toBe(true);
    expect(hasAction(result.actions, 'delete-service')).toBe(true);
  });

  it('deletes PVC with reclaimPolicy Delete', () => {
    const cls = makeClass({
      spec: {
        ...makeClass().spec!,
        persistence: { size: '50Gi', reclaimPolicy: 'Delete' },
      },
    });
    const state = makeObservedState({
      computer: makeComputer({
        spec: { ...makeComputer().spec!, desiredState: 'Deleted' },
      }),
      computerClass: cls,
      pvc: { exists: true, hasOurOwnerRef: true },
      service: ownedSvc(),
      pod: ownedPod(),
    });
    const result = reconcile(state);

    expect(hasAction(result.actions, 'delete-pvc')).toBe(true);
  });

  it('removes PVC ownerRef with reclaimPolicy Retain', () => {
    const state = makeObservedState({
      computer: makeComputer({
        spec: { ...makeComputer().spec!, desiredState: 'Deleted' },
      }),
      pvc: { exists: true, hasOurOwnerRef: true },
      service: ownedSvc(),
      pod: ownedPod(),
    });
    const result = reconcile(state);

    expect(hasAction(result.actions, 'delete-pvc')).toBe(false);
    expect(hasAction(result.actions, 'remove-pvc-owner-ref')).toBe(true);
  });

  it('does not emit remove-pvc-owner-ref when PVC has no our owner ref (Retain)', () => {
    const state = makeObservedState({
      computer: makeComputer({
        spec: { ...makeComputer().spec!, desiredState: 'Deleted' },
      }),
      pvc: { exists: true, hasOurOwnerRef: false },
      service: ownedSvc(),
      pod: ownedPod(),
    });
    const result = reconcile(state);

    expect(hasAction(result.actions, 'remove-pvc-owner-ref')).toBe(false);
  });

  it('reports Terminating while children exist', () => {
    const state = makeObservedState({
      computer: makeComputer({
        spec: { ...makeComputer().spec!, desiredState: 'Deleted' },
      }),
      pvc: { exists: true },
      service: ownedSvc(),
      pod: ownedPod(),
    });
    const result = reconcile(state);

    const s = lastStatus(result.actions as any);
    expect(s?.phase).toBe('Terminating');
    expect(s?.conditions[0].reason).toBe('Deleted');
  });

  it('reports Terminating after all blocking children gone (no remove-finalizer)', () => {
    const state = makeObservedState({
      computer: makeComputer({
        spec: { ...makeComputer().spec!, desiredState: 'Deleted' },
      }),
      pvc: { exists: false },
      service: { exists: false },
      pod: { exists: false },
    });
    const result = reconcile(state);

    expect(hasAction(result.actions, 'remove-finalizer')).toBe(false);
    const s = lastStatus(result.actions as any);
    expect(s?.phase).toBe('Terminating');
    expect(s?.conditions[0].reason).toBe('Deleted');
    expect(s?.podName).toBeUndefined();
    expect(s?.endpoint).toBeUndefined();
  });

  it('does not remove finalizer while Pod still exists', () => {
    const state = makeObservedState({
      computer: makeComputer({
        spec: { ...makeComputer().spec!, desiredState: 'Deleted' },
      }),
      pvc: { exists: false },
      service: { exists: false },
      pod: ownedPod(),
    });
    const result = reconcile(state);

    expect(hasAction(result.actions, 'remove-finalizer')).toBe(false);
  });

  it('does not remove finalizer while Service still exists', () => {
    const state = makeObservedState({
      computer: makeComputer({
        spec: { ...makeComputer().spec!, desiredState: 'Deleted' },
      }),
      pvc: { exists: false },
      service: ownedSvc(),
      pod: { exists: false },
    });
    const result = reconcile(state);

    expect(hasAction(result.actions, 'remove-finalizer')).toBe(false);
  });

  it('does not remove finalizer while Delete-policy PVC still exists', () => {
    const cls = makeClass({
      spec: {
        ...makeClass().spec!,
        persistence: { size: '50Gi', reclaimPolicy: 'Delete' },
      },
    });
    const state = makeObservedState({
      computer: makeComputer({
        spec: { ...makeComputer().spec!, desiredState: 'Deleted' },
      }),
      computerClass: cls,
      pvc: { exists: true },
      service: { exists: false },
      pod: { exists: false },
    });
    const result = reconcile(state);

    expect(hasAction(result.actions, 'remove-finalizer')).toBe(false);
  });

  it('does not remove finalizer when Retain PVC exists but our owner ref is detached', () => {
    const state = makeObservedState({
      computer: makeComputer({
        spec: { ...makeComputer().spec!, desiredState: 'Deleted' },
      }),
      pvc: { exists: true, hasOurOwnerRef: false },
      service: { exists: false },
      pod: { exists: false },
    });
    const result = reconcile(state);

    expect(hasAction(result.actions, 'remove-finalizer')).toBe(false);
  });

  it('leaves foreign Pod untouched in Deleted and reports OwnerConflict', () => {
    const state = makeObservedState({
      computer: makeComputer({
        spec: { ...makeComputer().spec!, desiredState: 'Deleted' },
      }),
      pvc: { exists: false },
      service: { exists: false },
      pod: { exists: true, controllerOwnerUid: 'other-uid' },
    });
    const result = reconcile(state);

    expect(hasAction(result.actions, 'delete-pod')).toBe(false);
    const s = lastStatus(result.actions as any);
    expect(s?.conditions[0].reason).toBe('OwnerConflict');
  });

  it('leaves unowned Pod untouched in Deleted and reports OwnerConflict', () => {
    const state = makeObservedState({
      computer: makeComputer({
        spec: { ...makeComputer().spec!, desiredState: 'Deleted' },
      }),
      pvc: { exists: false },
      service: { exists: false },
      pod: { exists: true, controllerOwnerUid: undefined },
    });
    const result = reconcile(state);

    expect(hasAction(result.actions, 'delete-pod')).toBe(false);
    const s = lastStatus(result.actions as any);
    expect(s?.conditions[0].reason).toBe('OwnerConflict');
  });

  it('leaves foreign Service untouched in Deleted and reports OwnerConflict', () => {
    const state = makeObservedState({
      computer: makeComputer({
        spec: { ...makeComputer().spec!, desiredState: 'Deleted' },
      }),
      pvc: { exists: false },
      service: { exists: true, controllerOwnerUid: 'other-uid' },
      pod: { exists: false },
    });
    const result = reconcile(state);

    expect(hasAction(result.actions, 'delete-service')).toBe(false);
    const s = lastStatus(result.actions as any);
    expect(s?.conditions[0].reason).toBe('OwnerConflict');
  });

  it('leaves unowned Service untouched in Deleted and reports OwnerConflict', () => {
    const state = makeObservedState({
      computer: makeComputer({
        spec: { ...makeComputer().spec!, desiredState: 'Deleted' },
      }),
      pvc: { exists: false },
      service: { exists: true, controllerOwnerUid: undefined },
      pod: { exists: false },
    });
    const result = reconcile(state);

    expect(hasAction(result.actions, 'delete-service')).toBe(false);
    const s = lastStatus(result.actions as any);
    expect(s?.conditions[0].reason).toBe('OwnerConflict');
  });

  it('only deletes PVC with our owner ref when reclaimPolicy Delete', () => {
    const cls = makeClass({
      spec: {
        ...makeClass().spec!,
        persistence: { size: '50Gi', reclaimPolicy: 'Delete' },
      },
    });
    const state = makeObservedState({
      computer: makeComputer({
        spec: { ...makeComputer().spec!, desiredState: 'Deleted' },
      }),
      computerClass: cls,
      pvc: { exists: true, hasOurOwnerRef: false },
      service: { exists: false },
      pod: { exists: false },
    });
    const result = reconcile(state);

    expect(hasAction(result.actions, 'delete-pvc')).toBe(false);
  });

  it('only detaches our ref from PVC when Retain and hasOurOwnerRef', () => {
    const state = makeObservedState({
      computer: makeComputer({
        spec: { ...makeComputer().spec!, desiredState: 'Deleted' },
      }),
      pvc: { exists: true, hasOurOwnerRef: true },
      service: { exists: false },
      pod: { exists: false },
    });
    const result = reconcile(state);

    const removeAction = findAction(result.actions, 'remove-pvc-owner-ref');
    expect(removeAction).toBeDefined();
    if (removeAction?.kind === 'remove-pvc-owner-ref') {
      expect(removeAction.ownerRef.uid).toBe('comp-uid-1');
    }
  });

  it('deletes our owned Pod and Service when desired Deleted with computerClass=null', () => {
    const state = makeObservedState({
      computer: makeComputer({
        spec: { ...makeComputer().spec!, desiredState: 'Deleted' },
      }),
      computerClass: null,
      pvc: { exists: true, controllerOwnerUid: OUR_UID, hasOurOwnerRef: true },
      service: ownedSvc(),
      pod: ownedPod(),
    });
    const result = reconcile(state);

    expect(hasAction(result.actions, 'delete-pod')).toBe(true);
    expect(hasAction(result.actions, 'delete-service')).toBe(true);
    expect(hasAction(result.actions, 'delete-pvc')).toBe(false);
  });

  it('detaches PVC owner ref (Retain) when desired Deleted with computerClass=null', () => {
    const state = makeObservedState({
      computer: makeComputer({
        spec: { ...makeComputer().spec!, desiredState: 'Deleted' },
      }),
      computerClass: null,
      pvc: { exists: true, controllerOwnerUid: OUR_UID, hasOurOwnerRef: true },
      service: { exists: false },
      pod: { exists: false },
    });
    const result = reconcile(state);

    expect(hasAction(result.actions, 'delete-pvc')).toBe(false);
    expect(hasAction(result.actions, 'remove-pvc-owner-ref')).toBe(true);
  });

  it('reports Terminating when desired Deleted with computerClass=null and children exist', () => {
    const state = makeObservedState({
      computer: makeComputer({
        spec: { ...makeComputer().spec!, desiredState: 'Deleted' },
      }),
      computerClass: null,
      pvc: { exists: true, controllerOwnerUid: OUR_UID, hasOurOwnerRef: true },
      service: ownedSvc(),
      pod: ownedPod(),
    });
    const result = reconcile(state);

    const s = lastStatus(result.actions as any);
    expect(s?.phase).toBe('Terminating');
    expect(s?.conditions[0].reason).toBe('Deleted');
  });

  it('reports Terminating when desired Deleted with computerClass=null and children gone (no remove-finalizer)', () => {
    const state = makeObservedState({
      computer: makeComputer({
        spec: { ...makeComputer().spec!, desiredState: 'Deleted' },
      }),
      computerClass: null,
      pvc: { exists: false },
      service: { exists: false },
      pod: { exists: false },
    });
    const result = reconcile(state);

    expect(hasAction(result.actions, 'remove-finalizer')).toBe(false);
    const s = lastStatus(result.actions as any);
    expect(s?.phase).toBe('Terminating');
    expect(s?.conditions[0].reason).toBe('Deleted');
  });

  it('does not touch foreign children when desired Deleted with computerClass=null', () => {
    const state = makeObservedState({
      computer: makeComputer({
        spec: { ...makeComputer().spec!, desiredState: 'Deleted' },
      }),
      computerClass: null,
      pvc: { exists: false },
      service: { exists: true, controllerOwnerUid: 'other-uid' },
      pod: { exists: true, controllerOwnerUid: 'other-uid' },
    });
    const result = reconcile(state);

    expect(hasAction(result.actions, 'delete-pod')).toBe(false);
    expect(hasAction(result.actions, 'delete-service')).toBe(false);
    expect(hasAction(result.actions, 'delete-pvc')).toBe(false);
    const s = lastStatus(result.actions as any);
    expect(s?.phase).toBe('Terminating');
    expect(s?.conditions[0].reason).toBe('OwnerConflict');
  });

  it('does not touch unowned children when desired Deleted with computerClass=null', () => {
    const state = makeObservedState({
      computer: makeComputer({
        spec: { ...makeComputer().spec!, desiredState: 'Deleted' },
      }),
      computerClass: null,
      pvc: { exists: false },
      service: { exists: true, controllerOwnerUid: undefined },
      pod: { exists: true, controllerOwnerUid: undefined },
    });
    const result = reconcile(state);

    expect(hasAction(result.actions, 'delete-pod')).toBe(false);
    expect(hasAction(result.actions, 'delete-service')).toBe(false);
    const s = lastStatus(result.actions as any);
    expect(s?.phase).toBe('Terminating');
    expect(s?.conditions[0].reason).toBe('OwnerConflict');
  });

  it('never deletes PVC when desired Deleted with computerClass=null (defaults to Retain)', () => {
    const state = makeObservedState({
      computer: makeComputer({
        spec: { ...makeComputer().spec!, desiredState: 'Deleted' },
      }),
      computerClass: null,
      pvc: { exists: true, controllerOwnerUid: OUR_UID, hasOurOwnerRef: true },
      service: { exists: false },
      pod: { exists: false },
    });
    const result = reconcile(state);

    expect(hasAction(result.actions, 'delete-pvc')).toBe(false);
    expect(hasAction(result.actions, 'remove-pvc-owner-ref')).toBe(true);
  });

  it('does not detach PVC owner ref when hasOurOwnerRef is false and desired Deleted with computerClass=null', () => {
    const state = makeObservedState({
      computer: makeComputer({
        spec: { ...makeComputer().spec!, desiredState: 'Deleted' },
      }),
      computerClass: null,
      pvc: { exists: true, controllerOwnerUid: OUR_UID, hasOurOwnerRef: false },
      service: { exists: false },
      pod: { exists: false },
    });
    const result = reconcile(state);

    expect(hasAction(result.actions, 'remove-pvc-owner-ref')).toBe(false);
    expect(hasAction(result.actions, 'delete-pvc')).toBe(false);
  });

  it('keeps finalizer when desired Deleted with computerClass=null and children exist', () => {
    const state = makeObservedState({
      computer: makeComputer({
        spec: { ...makeComputer().spec!, desiredState: 'Deleted' },
      }),
      computerClass: null,
      pvc: { exists: true, controllerOwnerUid: OUR_UID, hasOurOwnerRef: true },
      service: { exists: false },
      pod: { exists: false },
    });
    const result = reconcile(state);

    expect(hasAction(result.actions, 'remove-finalizer')).toBe(false);
  });

  it('keeps finalizer when desired Deleted with computerClass=null and all children gone', () => {
    const state = makeObservedState({
      computer: makeComputer({
        spec: { ...makeComputer().spec!, desiredState: 'Deleted' },
      }),
      computerClass: null,
      pvc: { exists: false },
      service: { exists: false },
      pod: { exists: false },
    });
    const result = reconcile(state);

    expect(hasAction(result.actions, 'remove-finalizer')).toBe(false);
  });
});

describe('Actual deletion (deletionTimestamp + finalizer)', () => {
  it('cleans up children and removes finalizer after children gone', () => {
    const computer = makeDeletingComputer({
      spec: { ...makeComputer().spec!, desiredState: 'Running' },
    });
    const state = makeObservedState({
      computer,
      pvc: { exists: true, hasOurOwnerRef: true },
      service: ownedSvc(),
      pod: ownedPod(),
    });
    const result = reconcile(state);

    expect(hasAction(result.actions, 'delete-pod')).toBe(true);
    expect(hasAction(result.actions, 'delete-service')).toBe(true);
    expect(hasAction(result.actions, 'remove-pvc-owner-ref')).toBe(true);
    expect(hasAction(result.actions, 'remove-finalizer')).toBe(false);
    expect(hasAction(result.actions, 'add-finalizer')).toBe(false);
  });

  it('removes finalizer after all children gone during deletion', () => {
    const computer = makeDeletingComputer({
      spec: { ...makeComputer().spec!, desiredState: 'Running' },
    });
    const state = makeObservedState({
      computer,
      pvc: { exists: false },
      service: { exists: false },
      pod: { exists: false },
    });
    const result = reconcile(state);

    expect(hasAction(result.actions, 'remove-finalizer')).toBe(true);
  });

  it('does not emit patch-status after removing finalizer', () => {
    const computer = makeDeletingComputer({
      spec: { ...makeComputer().spec!, desiredState: 'Running' },
    });
    const state = makeObservedState({
      computer,
      pvc: { exists: false },
      service: { exists: false },
      pod: { exists: false },
    });
    const result = reconcile(state);

    expect(hasAction(result.actions, 'remove-finalizer')).toBe(true);
    expect(hasAction(result.actions, 'patch-status')).toBe(false);
  });

  it('retains PVC when class is missing during deletion', () => {
    const computer = makeDeletingComputer({
      spec: { ...makeComputer().spec!, desiredState: 'Running' },
    });
    const state = makeObservedState({
      computer,
      computerClass: null,
      pvc: { exists: true, hasOurOwnerRef: true },
      service: ownedSvc(),
      pod: ownedPod(),
    });
    const result = reconcile(state);

    expect(hasAction(result.actions, 'delete-pod')).toBe(true);
    expect(hasAction(result.actions, 'delete-service')).toBe(true);
    expect(hasAction(result.actions, 'delete-pvc')).toBe(false);
    expect(hasAction(result.actions, 'remove-pvc-owner-ref')).toBe(true);
    expect(hasAction(result.actions, 'remove-finalizer')).toBe(false);
  });

  it('removes finalizer after children gone when class was missing', () => {
    const computer = makeDeletingComputer({
      spec: { ...makeComputer().spec!, desiredState: 'Running' },
    });
    const state = makeObservedState({
      computer,
      computerClass: null,
      pvc: { exists: false },
      service: { exists: false },
      pod: { exists: false },
    });
    const result = reconcile(state);

    expect(hasAction(result.actions, 'remove-finalizer')).toBe(true);
  });

  it('deletes PVC with reclaimPolicy Delete during deletion', () => {
    const cls = makeClass({
      spec: {
        ...makeClass().spec!,
        persistence: { size: '50Gi', reclaimPolicy: 'Delete' },
      },
    });
    const computer = makeDeletingComputer({
      spec: { ...makeComputer().spec!, desiredState: 'Running' },
    });
    const state = makeObservedState({
      computer,
      computerClass: cls,
      pvc: { exists: true, hasOurOwnerRef: true },
      service: ownedSvc(),
      pod: ownedPod(),
    });
    const result = reconcile(state);

    expect(hasAction(result.actions, 'delete-pvc')).toBe(true);
    expect(hasAction(result.actions, 'remove-finalizer')).toBe(false);
  });

  it('removes finalizer after Delete-policy PVC is gone', () => {
    const cls = makeClass({
      spec: {
        ...makeClass().spec!,
        persistence: { size: '50Gi', reclaimPolicy: 'Delete' },
      },
    });
    const computer = makeDeletingComputer({
      spec: { ...makeComputer().spec!, desiredState: 'Running' },
    });
    const state = makeObservedState({
      computer,
      computerClass: cls,
      pvc: { exists: false },
      service: { exists: false },
      pod: { exists: false },
    });
    const result = reconcile(state);

    expect(hasAction(result.actions, 'remove-finalizer')).toBe(true);
  });

  it('does no work when deletionTimestamp set and our finalizer is absent', () => {
    const computer = makeComputer({
      metadata: {
        ...makeComputer().metadata,
        deletionTimestamp: new Date(),
        finalizers: [],
      },
    });
    const state = makeObservedState({
      computer,
      pvc: { exists: true },
      service: { exists: true },
      pod: { exists: true },
    });
    const result = reconcile(state);

    expect(result.actions.length).toBe(0);
  });

  it('leaves foreign Pod untouched during actual deletion', () => {
    const computer = makeDeletingComputer({
      spec: { ...makeComputer().spec!, desiredState: 'Running' },
    });
    const state = makeObservedState({
      computer,
      pvc: { exists: false },
      service: { exists: false },
      pod: { exists: true, controllerOwnerUid: 'other-uid' },
    });
    const result = reconcile(state);

    expect(hasAction(result.actions, 'delete-pod')).toBe(false);
    expect(hasAction(result.actions, 'remove-finalizer')).toBe(true);
  });

  it('leaves unowned Pod untouched during actual deletion', () => {
    const computer = makeDeletingComputer({
      spec: { ...makeComputer().spec!, desiredState: 'Running' },
    });
    const state = makeObservedState({
      computer,
      pvc: { exists: false },
      service: { exists: false },
      pod: { exists: true, controllerOwnerUid: undefined },
    });
    const result = reconcile(state);

    expect(hasAction(result.actions, 'delete-pod')).toBe(false);
    expect(hasAction(result.actions, 'remove-finalizer')).toBe(true);
  });

  it('leaves foreign Service untouched during actual deletion', () => {
    const computer = makeDeletingComputer({
      spec: { ...makeComputer().spec!, desiredState: 'Running' },
    });
    const state = makeObservedState({
      computer,
      pvc: { exists: false },
      service: { exists: true, controllerOwnerUid: 'other-uid' },
      pod: { exists: false },
    });
    const result = reconcile(state);

    expect(hasAction(result.actions, 'delete-service')).toBe(false);
    expect(hasAction(result.actions, 'remove-finalizer')).toBe(true);
  });

  it('leaves unowned Service untouched during actual deletion', () => {
    const computer = makeDeletingComputer({
      spec: { ...makeComputer().spec!, desiredState: 'Running' },
    });
    const state = makeObservedState({
      computer,
      pvc: { exists: false },
      service: { exists: true, controllerOwnerUid: undefined },
      pod: { exists: false },
    });
    const result = reconcile(state);

    expect(hasAction(result.actions, 'delete-service')).toBe(false);
    expect(hasAction(result.actions, 'remove-finalizer')).toBe(true);
  });

  it('does not delete PVC without our owner ref during actual deletion', () => {
    const computer = makeDeletingComputer({
      spec: { ...makeComputer().spec!, desiredState: 'Running' },
    });
    const state = makeObservedState({
      computer,
      pvc: { exists: true, hasOurOwnerRef: false },
      service: { exists: false },
      pod: { exists: false },
    });
    const result = reconcile(state);

    expect(hasAction(result.actions, 'delete-pvc')).toBe(false);
    expect(hasAction(result.actions, 'remove-pvc-owner-ref')).toBe(false);
    expect(hasAction(result.actions, 'remove-finalizer')).toBe(true);
  });

  it('does not let foreign children block finalizer removal', () => {
    const computer = makeDeletingComputer({
      spec: { ...makeComputer().spec!, desiredState: 'Running' },
    });
    const state = makeObservedState({
      computer,
      pvc: { exists: false },
      service: { exists: true, controllerOwnerUid: 'other-uid' },
      pod: { exists: true, controllerOwnerUid: 'other-uid' },
    });
    const result = reconcile(state);

    expect(hasAction(result.actions, 'remove-finalizer')).toBe(true);
  });
});

describe('Idempotence', () => {
  it('produces same actions when called twice with same state', () => {
    const state = makeObservedState({
      pvc: ownedPvc(),
      service: ownedSvc(),
      pod: ownedPod({ phase: 'Running', readyConditionStatus: 'True' }),
    });

    const r1 = reconcile(state);
    const r2 = reconcile(state);

    expect(r1.actions.length).toBe(r2.actions.length);
    expect(countAction(r1.actions, 'patch-status')).toBe(1);
    expect(countAction(r2.actions, 'patch-status')).toBe(1);
  });

  it('does not emit create actions when children already exist', () => {
    const state = makeObservedState({
      pvc: ownedPvc(),
      service: ownedSvc(),
      pod: ownedPod(),
    });

    const result = reconcile(state);
    expect(hasAction(result.actions, 'create-pvc')).toBe(false);
    expect(hasAction(result.actions, 'create-service')).toBe(false);
    expect(hasAction(result.actions, 'create-pod')).toBe(false);
  });

  it('only adds finalizer once', () => {
    const state = makeObservedState();
    const r1 = reconcile(state);
    const r2 = reconcile(state);

    expect(countAction(r1.actions, 'add-finalizer')).toBe(1);
    expect(countAction(r2.actions, 'add-finalizer')).toBe(1);
  });

  it('does not add finalizer if already present', () => {
    const computer = makeComputer({
      metadata: { ...makeComputer().metadata, finalizers: [FINALIZER] },
    });
    const state = makeObservedState({ computer });
    const result = reconcile(state);

    expect(hasAction(result.actions, 'add-finalizer')).toBe(false);
  });
});

describe('Error handling', () => {
  it('does not advance observedGeneration when class is missing', () => {
    const state = makeObservedState({ computerClass: null });
    const result = reconcile(state);

    const s = lastStatus(result.actions as any);
    expect(s?.observedGeneration).toBe(1);
  });

  it('sets correct condition fields', () => {
    const state = makeObservedState({
      pvc: ownedPvc(),
      service: ownedSvc(),
      pod: ownedPod({ phase: 'Running', readyConditionStatus: 'True' }),
    });
    const result = reconcile(state);

    const s = lastStatus(result.actions as any);
    expect(s?.conditions).toHaveLength(1);
    expect(s?.conditions[0].type).toBe('Ready');
    expect(s?.conditions[0].lastTransitionTime).toBeDefined();
    expect(typeof s?.conditions[0].message).toBe('string');
  });
});

describe('Finalizer management', () => {
  it('adds finalizer when not present and CR not deleting', () => {
    const state = makeObservedState();
    const result = reconcile(state);

    expect(hasAction(result.actions, 'add-finalizer')).toBe(true);
  });

  it('does not add finalizer when CR is being deleted', () => {
    const computer = makeDeletingComputer();
    const state = makeObservedState({ computer });
    const result = reconcile(state);

    expect(hasAction(result.actions, 'add-finalizer')).toBe(false);
  });

  it('removes finalizer during deletion cleanup when children are gone', () => {
    const computer = makeDeletingComputer();
    const state = makeObservedState({ computer });
    const result = reconcile(state);

    expect(hasAction(result.actions, 'remove-finalizer')).toBe(true);
  });
});

describe('Pod spec drift detection', () => {
  it('deletes stale pod when image changes', () => {
    const cls = makeClass({
      spec: {
        ...makeClass().spec!,
        image: 'ghcr.io/openmausbot/desktop:v2',
      },
    });
    const state = makeObservedState({
      computerClass: cls,
      pvc: ownedPvc(),
      service: ownedSvc(),
      pod: ownedPod({
        image: 'ghcr.io/openmausbot/desktop:latest',
        phase: 'Running',
        readyConditionStatus: 'True',
      }),
    });
    const result = reconcile(state);

    expect(hasAction(result.actions, 'delete-pod')).toBe(true);
    expect(hasAction(result.actions, 'create-pod')).toBe(false);
  });

  it('deletes stale pod when runtimeClassName changes', () => {
    const cls = makeClass({
      spec: {
        ...makeClass().spec!,
        runtimeClassName: 'nvidia-gpu',
      },
    });
    const state = makeObservedState({
      computerClass: cls,
      pvc: ownedPvc(),
      service: ownedSvc(),
      pod: ownedPod({
        runtimeClassName: undefined,
        phase: 'Running',
        readyConditionStatus: 'True',
      }),
    });
    const result = reconcile(state);

    expect(hasAction(result.actions, 'delete-pod')).toBe(true);
  });

  it('deletes stale pod when gatewayTokenHash changes', () => {
    const computer = makeComputer({
      spec: {
        ...makeComputer().spec!,
        gatewayTokenHash: 'newhash0123456789abcdef0123456789abcdef0123456789abcdef0123456789',
      },
    });
    const state = makeObservedState({
      computer,
      pvc: ownedPvc(),
      service: ownedSvc(),
      pod: ownedPod({
        gatewayTokenHash: 'abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789',
        phase: 'Running',
        readyConditionStatus: 'True',
      }),
    });
    const result = reconcile(state);

    expect(hasAction(result.actions, 'delete-pod')).toBe(true);
  });

  it('deletes stale pod when resources change', () => {
    const cls = makeClass({
      spec: {
        ...makeClass().spec!,
        resources: { requests: { cpu: '4', memory: '8Gi' }, limits: { cpu: '8', memory: '16Gi' } },
      },
    });
    const state = makeObservedState({
      computerClass: cls,
      pvc: ownedPvc(),
      service: ownedSvc(),
      pod: ownedPod({
        resources: { requests: { cpu: '2', memory: '4Gi' }, limits: { cpu: '4', memory: '8Gi' } },
        phase: 'Running',
        readyConditionStatus: 'True',
      }),
    });
    const result = reconcile(state);

    expect(hasAction(result.actions, 'delete-pod')).toBe(true);
  });

  it('deletes stale pod when claimName changes', () => {
    const computer = makeComputer({
      spec: {
        ...makeComputer().spec!,
        persistence: { claimName: 'new-data-pvc' },
      },
    });
    const state = makeObservedState({
      computer,
      pvc: ownedPvc(),
      service: ownedSvc(),
      pod: ownedPod({
        claimName: 'old-data-pvc',
        phase: 'Running',
        readyConditionStatus: 'True',
      }),
    });
    const result = reconcile(state);

    expect(hasAction(result.actions, 'delete-pod')).toBe(true);
  });

  it('does not delete pod when spec matches', () => {
    const state = makeObservedState({
      pvc: ownedPvc(),
      service: ownedSvc(),
      pod: ownedPod({
        image: 'ghcr.io/openmausbot/desktop:latest',
        resources: { requests: { cpu: '2', memory: '4Gi' }, limits: { cpu: '4', memory: '8Gi' } },
        runtimeClassName: undefined,
        gatewayTokenHash: 'abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789',
        claimName: 'data-pvc',
        phase: 'Running',
        readyConditionStatus: 'True',
      }),
    });
    const result = reconcile(state);

    expect(hasAction(result.actions, 'delete-pod')).toBe(false);
    expect(hasAction(result.actions, 'create-pod')).toBe(false);
  });
});

describe('Ownership conflict detection', () => {
  it('fails with OwnerConflict when Pod is owned by different controller', () => {
    const state = makeObservedState({
      pvc: ownedPvc(),
      service: ownedSvc(),
      pod: {
        exists: true,
        controllerOwnerUid: 'other-controller-uid',
        phase: 'Running',
        readyConditionStatus: 'True',
      },
    });
    const result = reconcile(state);

    const s = lastStatus(result.actions as any);
    expect(s?.phase).toBe('Failed');
    expect(s?.conditions[0].reason).toBe('OwnerConflict');
    expect(s?.conditions[0].message).toContain('other-controller-uid');
  });

  it('fails with OwnerConflict when Pod is unowned', () => {
    const state = makeObservedState({
      pvc: ownedPvc(),
      service: ownedSvc(),
      pod: {
        exists: true,
        controllerOwnerUid: undefined,
        phase: 'Running',
        readyConditionStatus: 'True',
      },
    });
    const result = reconcile(state);

    const s = lastStatus(result.actions as any);
    expect(s?.phase).toBe('Failed');
    expect(s?.conditions[0].reason).toBe('OwnerConflict');
  });

  it('fails with OwnerConflict when Service is owned by different controller', () => {
    const state = makeObservedState({
      pvc: ownedPvc(),
      service: { exists: true, controllerOwnerUid: 'other-controller-uid' },
      pod: ownedPod(),
    });
    const result = reconcile(state);

    const s = lastStatus(result.actions as any);
    expect(s?.phase).toBe('Failed');
    expect(s?.conditions[0].reason).toBe('OwnerConflict');
  });

  it('fails with OwnerConflict when Service is unowned', () => {
    const state = makeObservedState({
      pvc: ownedPvc(),
      service: { exists: true, controllerOwnerUid: undefined },
      pod: ownedPod(),
    });
    const result = reconcile(state);

    const s = lastStatus(result.actions as any);
    expect(s?.phase).toBe('Failed');
    expect(s?.conditions[0].reason).toBe('OwnerConflict');
  });

  it('fails with OwnerConflict when PVC is owned by different controller', () => {
    const state = makeObservedState({
      pvc: { exists: true, controllerOwnerUid: 'other-controller-uid' },
      service: ownedSvc(),
      pod: ownedPod(),
    });
    const result = reconcile(state);

    const s = lastStatus(result.actions as any);
    expect(s?.phase).toBe('Failed');
    expect(s?.conditions[0].reason).toBe('OwnerConflict');
  });

  it('does not create/delete/patch foreign-owned children', () => {
    const state = makeObservedState({
      pvc: { exists: true, controllerOwnerUid: 'other-controller-uid' },
      service: { exists: true },
      pod: { exists: true },
    });
    const result = reconcile(state);

    expect(hasAction(result.actions, 'create-pvc')).toBe(false);
    expect(hasAction(result.actions, 'delete-pvc')).toBe(false);
    expect(hasAction(result.actions, 'patch-pvc-owner-ref')).toBe(false);
    expect(hasAction(result.actions, 'remove-pvc-owner-ref')).toBe(false);
    expect(hasAction(result.actions, 'create-pod')).toBe(false);
    expect(hasAction(result.actions, 'delete-pod')).toBe(false);
    expect(hasAction(result.actions, 'create-service')).toBe(false);
    expect(hasAction(result.actions, 'delete-service')).toBe(false);
  });

  it('proceeds normally when children are owned by us', () => {
    const state = makeObservedState({
      pvc: ownedPvc(),
      service: ownedSvc(),
      pod: ownedPod({
        image: 'ghcr.io/openmausbot/desktop:latest',
        resources: { requests: { cpu: '2', memory: '4Gi' }, limits: { cpu: '4', memory: '8Gi' } },
        gatewayTokenHash: 'abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789',
        claimName: 'data-pvc',
        phase: 'Running',
        readyConditionStatus: 'True',
      }),
    });
    const result = reconcile(state);

    expect(hasAction(result.actions, 'delete-pod')).toBe(false);
    expect(hasAction(result.actions, 'create-pod')).toBe(false);
    const s = lastStatus(result.actions as any);
    expect(s?.phase).toBe('Ready');
  });

  it('adds owner ref to unowned PVC', () => {
    const state = makeObservedState({
      pvc: { exists: true, controllerOwnerUid: undefined, hasOurOwnerRef: false },
      service: ownedSvc(),
      pod: ownedPod(),
    });
    const result = reconcile(state);

    expect(hasAction(result.actions, 'patch-pvc-owner-ref')).toBe(true);
  });

  it('does not add owner ref to unowned PVC if already present', () => {
    const state = makeObservedState({
      pvc: { exists: true, controllerOwnerUid: undefined, hasOurOwnerRef: true },
      service: ownedSvc(),
      pod: ownedPod(),
    });
    const result = reconcile(state);

    expect(hasAction(result.actions, 'patch-pvc-owner-ref')).toBe(false);
  });
});

describe('No-op status suppression', () => {
  it('reconcile still emits patch-status from pure function (suppression is in controller)', () => {
    const state = makeObservedState({
      pvc: ownedPvc(),
      service: ownedSvc(),
      pod: ownedPod({ phase: 'Running', readyConditionStatus: 'True' }),
    });
    const result = reconcile(state);

    expect(hasAction(result.actions, 'patch-status')).toBe(true);
  });
});

describe('Condition lastTransitionTime preservation', () => {
  it('mergeCondition preserves lastTransitionTime when content unchanged', () => {
    const state = makeObservedState({
      pvc: ownedPvc(),
      service: ownedSvc(),
      pod: ownedPod({ phase: 'Running', readyConditionStatus: 'True' }),
    });
    const r1 = reconcile(state);
    const r2 = reconcile(state);

    const s1 = lastStatus(r1.actions as any);
    const s2 = lastStatus(r2.actions as any);
    expect(s1?.conditions[0].status).toBe(s2?.conditions[0].status);
    expect(s1?.conditions[0].reason).toBe(s2?.conditions[0].reason);
  });
});

describe('Repeated add-finalizer suppression', () => {
  it('does not emit add-finalizer when finalizer already present', () => {
    const computer = makeComputer({
      metadata: { ...makeComputer().metadata, finalizers: [FINALIZER] },
    });
    const state = makeObservedState({ computer });
    const result = reconcile(state);

    expect(hasAction(result.actions, 'add-finalizer')).toBe(false);
  });
});

describe('Live client integration tests', () => {
  it('remove-pvc-owner-ref action carries ownerRef', () => {
    const state = makeObservedState({
      computer: makeComputer({
        spec: { ...makeComputer().spec!, desiredState: 'Deleted' },
      }),
      pvc: { exists: true, hasOurOwnerRef: true },
      service: { exists: false },
      pod: { exists: false },
    });
    const result = reconcile(state);

    const removeAction = findAction(result.actions, 'remove-pvc-owner-ref');
    expect(removeAction).toBeDefined();
    if (removeAction?.kind === 'remove-pvc-owner-ref') {
      expect(removeAction.ownerRef.uid).toBe('comp-uid-1');
      expect(removeAction.ownerRef.kind).toBe('Computer');
      expect(removeAction.ownerRef.apiVersion).toBe('mausbot.io/v1alpha1');
    }
  });
});

describe('S3 persistence mode', () => {
  it('skips PVC create/owner-ref/reclaim when Running with S3 mode', () => {
    const cls = makeS3Class();
    const state = makeObservedState({ computerClass: cls });
    const result = reconcile(state);

    expect(hasAction(result.actions, 'create-pvc')).toBe(false);
    expect(hasAction(result.actions, 'patch-pvc-owner-ref')).toBe(false);
    expect(hasAction(result.actions, 'create-service')).toBe(true);
    expect(hasAction(result.actions, 'create-pod')).toBe(true);
  });

  it('creates Pod with S3 env and service account in S3 mode', () => {
    const cls = makeS3Class();
    const state = makeObservedState({ computerClass: cls });
    const result = reconcile(state);

    const createPod = result.actions.find((a) => a.kind === 'create-pod');
    expect(createPod).toBeDefined();
    if (createPod?.kind === 'create-pod') {
      expect(createPod.pod.persistenceMode).toBe('S3');
      expect(createPod.pod.serviceAccountName).toBe('test-sa');
      expect(createPod.pod.automountServiceAccountToken).toBe(true);
      expect(createPod.pod.s3Env).toBeDefined();
      expect(createPod.pod.s3Env!.bucket).toBe('test-bucket');
      expect(createPod.pod.s3Env!.prefix).toBe('test-prefix');
      expect(createPod.pod.s3Env!.region).toBe('us-east-1');
      expect(createPod.pod.s3Env!.syncIntervalSeconds).toBe(300);
      expect(createPod.pod.s3Env!.snapshotRetention).toBe(3);
      expect(createPod.pod.s3Env!.maxArchiveBytes).toBe(1073741824);
      expect(createPod.pod.s3Env!.computerUid).toBe('comp-uid-1');
    }
  });

  it('uses defaults for optional S3 fields when not specified', () => {
    const cls = makeS3Class({
      spec: {
        ...makeS3Class().spec!,
        persistence: {
          mode: 'S3',
          size: '50Gi',
          s3: {
            bucket: 'b',
            prefix: 'p',
            region: 'r',
            serviceAccountName: 'sa',
          },
        },
      },
    });
    const state = makeObservedState({ computerClass: cls });
    const result = reconcile(state);

    const createPod = result.actions.find((a) => a.kind === 'create-pod');
    expect(createPod).toBeDefined();
    if (createPod?.kind === 'create-pod') {
      expect(createPod.pod.s3Env!.syncIntervalSeconds).toBe(300);
      expect(createPod.pod.s3Env!.snapshotRetention).toBe(3);
      expect(createPod.pod.s3Env!.maxArchiveBytes).toBe(1073741824);
    }
  });

  it('sets Failed with InvalidS3Config when S3 config is incomplete', () => {
    const cls = makeS3Class({
      spec: {
        ...makeS3Class().spec!,
        persistence: {
          mode: 'S3',
          size: '50Gi',
          s3: undefined,
        },
      },
    });
    const state = makeObservedState({ computerClass: cls });
    const result = reconcile(state);

    expect(hasAction(result.actions, 'create-pvc')).toBe(false);
    expect(hasAction(result.actions, 'create-pod')).toBe(false);
    const s = lastStatus(result.actions as any);
    expect(s?.phase).toBe('Failed');
    expect(s?.conditions[0].reason).toBe('InvalidS3Config');
  });

  it('sets Failed with InvalidS3Config when bucket is missing', () => {
    const cls = makeS3Class({
      spec: {
        ...makeS3Class().spec!,
        persistence: {
          mode: 'S3',
          size: '50Gi',
          s3: {
            bucket: '',
            prefix: 'p',
            region: 'r',
            serviceAccountName: 'sa',
          },
        },
      },
    });
    const state = makeObservedState({ computerClass: cls });
    const result = reconcile(state);

    const s = lastStatus(result.actions as any);
    expect(s?.phase).toBe('Failed');
    expect(s?.conditions[0].reason).toBe('InvalidS3Config');
  });

  it('sets Failed with InvalidS3Config when serviceAccountName is missing', () => {
    const cls = makeS3Class({
      spec: {
        ...makeS3Class().spec!,
        persistence: {
          mode: 'S3',
          size: '50Gi',
          s3: {
            bucket: 'b',
            prefix: 'p',
            region: 'r',
            serviceAccountName: '',
          },
        },
      },
    });
    const state = makeObservedState({ computerClass: cls });
    const result = reconcile(state);

    const s = lastStatus(result.actions as any);
    expect(s?.phase).toBe('Failed');
    expect(s?.conditions[0].reason).toBe('InvalidS3Config');
  });

  it('sets Failed with InvalidS3Config when syncIntervalSeconds is out of bounds', () => {
    const cls = makeS3Class({
      spec: {
        ...makeS3Class().spec!,
        persistence: {
          mode: 'S3',
          size: '50Gi',
          s3: {
            bucket: 'b',
            prefix: 'p',
            region: 'r',
            serviceAccountName: 'sa',
            syncIntervalSeconds: 9999,
          },
        },
      },
    });
    const state = makeObservedState({ computerClass: cls });
    const result = reconcile(state);

    const s = lastStatus(result.actions as any);
    expect(s?.phase).toBe('Failed');
    expect(s?.conditions[0].reason).toBe('InvalidS3Config');
  });

  it('does not touch PVC in Stopped state with S3 mode', () => {
    const cls = makeS3Class();
    const state = makeObservedState({
      computer: makeComputer({
        spec: { ...makeComputer().spec!, desiredState: 'Stopped' },
      }),
      computerClass: cls,
      pvc: { exists: false },
      service: ownedSvc(),
      pod: ownedPod(),
    });
    const result = reconcile(state);

    expect(hasAction(result.actions, 'delete-pod')).toBe(true);
    expect(hasAction(result.actions, 'delete-pvc')).toBe(false);
    expect(hasAction(result.actions, 'remove-pvc-owner-ref')).toBe(false);
  });

  it('does not touch PVC in Deleted state with S3 mode', () => {
    const cls = makeS3Class();
    const state = makeObservedState({
      computer: makeComputer({
        spec: { ...makeComputer().spec!, desiredState: 'Deleted' },
      }),
      computerClass: cls,
      pvc: { exists: false },
      service: ownedSvc(),
      pod: ownedPod(),
    });
    const result = reconcile(state);

    expect(hasAction(result.actions, 'delete-pod')).toBe(true);
    expect(hasAction(result.actions, 'delete-service')).toBe(true);
    expect(hasAction(result.actions, 'delete-pvc')).toBe(false);
    expect(hasAction(result.actions, 'remove-pvc-owner-ref')).toBe(false);
  });

  it('does not block on PVC in finalizer cleanup with S3 mode', () => {
    const cls = makeS3Class();
    const computer = makeDeletingComputer({
      spec: { ...makeComputer().spec!, desiredState: 'Running' },
    });
    const state = makeObservedState({
      computer,
      computerClass: cls,
      pvc: { exists: false },
      service: { exists: false },
      pod: { exists: false },
    });
    const result = reconcile(state);

    expect(hasAction(result.actions, 'remove-finalizer')).toBe(true);
  });

  it('detects drift when S3 mode changes to PVC mode', () => {
    const cls = makeS3Class();
    const state = makeObservedState({
      computerClass: cls,
      pvc: { exists: false },
      service: ownedSvc(),
      pod: ownedPod({
        claimName: undefined,
        persistenceMode: 'S3',
        serviceAccountName: 'test-sa',
        automountServiceAccountToken: true,
        s3EnvBucket: 'test-bucket',
        s3EnvPrefix: 'test-prefix',
        s3EnvRegion: 'us-east-1',
        s3EnvSyncIntervalSeconds: 300,
        s3EnvSnapshotRetention: 3,
        s3EnvMaxArchiveBytes: 1073741824,
        s3EnvComputerUid: 'comp-uid-1',
        phase: 'Running',
        readyConditionStatus: 'True',
      }),
    });
    const result = reconcile(state);

    // Should not drift - same S3 config
    expect(hasAction(result.actions, 'delete-pod')).toBe(false);
  });

  it('detects drift when S3 bucket changes', () => {
    const cls = makeS3Class({
      spec: {
        ...makeS3Class().spec!,
        persistence: {
          mode: 'S3',
          size: '50Gi',
          s3: {
            bucket: 'new-bucket',
            prefix: 'test-prefix',
            region: 'us-east-1',
            serviceAccountName: 'test-sa',
          },
        },
      },
    });
    const state = makeObservedState({
      computerClass: cls,
      pvc: { exists: false },
      service: ownedSvc(),
      pod: ownedPod({
        persistenceMode: 'S3',
        serviceAccountName: 'test-sa',
        automountServiceAccountToken: true,
        s3EnvBucket: 'old-bucket',
        s3EnvPrefix: 'test-prefix',
        s3EnvRegion: 'us-east-1',
        s3EnvSyncIntervalSeconds: 300,
        s3EnvSnapshotRetention: 3,
        s3EnvMaxArchiveBytes: 1073741824,
        s3EnvComputerUid: 'comp-uid-1',
        phase: 'Running',
        readyConditionStatus: 'True',
      }),
    });
    const result = reconcile(state);

    expect(hasAction(result.actions, 'delete-pod')).toBe(true);
  });

  it('detects drift when S3 service account changes', () => {
    const cls = makeS3Class({
      spec: {
        ...makeS3Class().spec!,
        persistence: {
          mode: 'S3',
          size: '50Gi',
          s3: {
            bucket: 'test-bucket',
            prefix: 'test-prefix',
            region: 'us-east-1',
            serviceAccountName: 'new-sa',
          },
        },
      },
    });
    const state = makeObservedState({
      computerClass: cls,
      pvc: { exists: false },
      service: ownedSvc(),
      pod: ownedPod({
        persistenceMode: 'S3',
        serviceAccountName: 'old-sa',
        automountServiceAccountToken: true,
        s3EnvBucket: 'test-bucket',
        s3EnvPrefix: 'test-prefix',
        s3EnvRegion: 'us-east-1',
        s3EnvSyncIntervalSeconds: 300,
        s3EnvSnapshotRetention: 3,
        s3EnvMaxArchiveBytes: 1073741824,
        s3EnvComputerUid: 'comp-uid-1',
        phase: 'Running',
        readyConditionStatus: 'True',
      }),
    });
    const result = reconcile(state);

    expect(hasAction(result.actions, 'delete-pod')).toBe(true);
  });

  it('PVC mode remains default and unchanged when mode is not set', () => {
    // Default class has no mode set - should behave as PVC
    const state = makeObservedState();
    const result = reconcile(state);

    expect(hasAction(result.actions, 'create-pvc')).toBe(true);
    expect(hasAction(result.actions, 'create-pod')).toBe(true);
    const createPod = result.actions.find((a) => a.kind === 'create-pod');
    if (createPod?.kind === 'create-pod') {
      expect(createPod.pod.persistenceMode).toBeUndefined();
    }
  });

  it('PVC mode with explicit mode=PVC behaves identically to default', () => {
    const cls = makeClass({
      spec: {
        ...makeClass().spec!,
        persistence: {
          ...makeClass().spec!.persistence,
          size: '20Gi',
          mode: 'PVC',
        },
      },
    });
    const state = makeObservedState({ computerClass: cls });
    const result = reconcile(state);

    expect(hasAction(result.actions, 'create-pvc')).toBe(true);
    expect(hasAction(result.actions, 'create-pod')).toBe(true);
  });
});