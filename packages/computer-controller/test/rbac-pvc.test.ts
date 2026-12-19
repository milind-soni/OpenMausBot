import { readFileSync } from 'node:fs';
import { parse } from 'yaml';
import { describe, expect, it } from 'vitest';
import { readPvcOrAbsent } from '../src/controller.js';
import { reconcile, type K8sClient } from '../src/reconciler.js';
import { FakeK8sClient } from './fake-client.js';
import { makeClass, makeComputer, makeDeletingComputer, makeObservedState } from './helpers.js';

interface Role {
  rules: Array<{ apiGroups: string[]; resources: string[]; verbs: string[] }>;
}

const deployedRole = parse(readFileSync(new URL('../config/role.yaml', import.meta.url), 'utf8')) as Role;

function authorize(role: Role, resource: string, verb: string): void {
  const allowed = role.rules.some(rule => rule.apiGroups.includes('') && rule.resources.includes(resource) && rule.verbs.includes(verb));
  if (!allowed) throw Object.assign(new Error(`RBAC denied ${verb} ${resource}`), { code: 403 });
}

const pvcVerbs: Record<string, string> = {
  createPvc: 'create',
  deletePvc: 'delete',
  patchPvcOwnerRef: 'patch',
  removePvcOwnerRef: 'patch',
};

function rbacClient(role: Role): { client: K8sClient; fake: FakeK8sClient } {
  const fake = new FakeK8sClient();
  const client = new Proxy(fake, {
    get(target, property, receiver) {
      const value = Reflect.get(target, property, receiver) as unknown;
      const verb = typeof property === 'string' ? pvcVerbs[property] : undefined;
      if (typeof value !== 'function' || !verb) return value;
      return async (...args: unknown[]) => {
        authorize(role, 'persistentvolumeclaims', verb);
        return await Reflect.apply(value, target, args) as unknown;
      };
    },
  }) as K8sClient;
  return { client, fake };
}

describe('deployed computer-controller Role with PVC-backed reconciliation', () => {
  it('allows the PVC get used to build observed state', async () => {
    const core = {
      readNamespacedPersistentVolumeClaim: async ({ name, namespace }: { name: string; namespace: string }) => {
        authorize(deployedRole, 'persistentvolumeclaims', 'get');
        return {
          metadata: {
            name, namespace,
            ownerReferences: [{ apiVersion: 'mausbot.io/v1alpha1', kind: 'Computer', uid: 'comp-uid-1', controller: true }],
          },
        };
      },
    };
    await expect(readPvcOrAbsent(core as never, 'data-pvc', 'test-ns', 'comp-uid-1')).resolves.toEqual({
      exists: true, controllerOwnerUid: 'comp-uid-1', hasOurOwnerRef: true,
    });
  });

  it('allows the PVC create action emitted for a missing claim', async () => {
    const { client, fake } = rbacClient(deployedRole);
    const action = reconcile(makeObservedState()).actions.find(candidate => candidate.kind === 'create-pvc');
    if (action?.kind !== 'create-pvc') throw new Error('missing create-pvc action');
    await client.createPvc(action.pvc);
    expect(fake.pvcs.get('test-ns/data-pvc')).toMatchObject({ name: 'data-pvc', ownerRef: { uid: 'comp-uid-1' } });
  });

  it('allows the PVC owner-reference patch used to adopt an unowned claim', async () => {
    const { client, fake } = rbacClient(deployedRole);
    fake.pvcs.set('test-ns/data-pvc', { name: 'data-pvc', namespace: 'test-ns', size: '50Gi', labels: {} });
    const state = makeObservedState({ pvc: { exists: true, hasOurOwnerRef: false } });
    const action = reconcile(state).actions.find(candidate => candidate.kind === 'patch-pvc-owner-ref');
    if (action?.kind !== 'patch-pvc-owner-ref') throw new Error('missing patch-pvc-owner-ref action');
    await client.patchPvcOwnerRef('data-pvc', 'test-ns', action.ownerRef);
    expect(fake.pvcs.get('test-ns/data-pvc')?.ownerRef).toMatchObject({ uid: 'comp-uid-1', controller: true });
  });

  it('allows the PVC delete action emitted by Delete reclamation', async () => {
    const { client, fake } = rbacClient(deployedRole);
    fake.pvcs.set('test-ns/data-pvc', { name: 'data-pvc', namespace: 'test-ns', size: '50Gi', labels: {} });
    const computerClass = makeClass({ spec: { ...makeClass().spec!, persistence: { ...makeClass().spec!.persistence, reclaimPolicy: 'Delete' } } });
    const state = makeObservedState({
      computer: makeDeletingComputer(),
      computerClass,
      pvc: { exists: true, hasOurOwnerRef: true },
    });
    const action = reconcile(state).actions.find(candidate => candidate.kind === 'delete-pvc');
    if (action?.kind !== 'delete-pvc') throw new Error('missing delete-pvc action');
    await client.deletePvc(makeComputer().spec!.persistence.claimName, 'test-ns');
    expect(fake.pvcs.has('test-ns/data-pvc')).toBe(false);
  });

  it('proves the fake enforces the Role by denying create when that verb is removed', async () => {
    const role = structuredClone(deployedRole);
    for (const rule of role.rules) {
      if (rule.resources.includes('persistentvolumeclaims')) rule.verbs = rule.verbs.filter(verb => verb !== 'create');
    }
    const { client } = rbacClient(role);
    const action = reconcile(makeObservedState()).actions.find(candidate => candidate.kind === 'create-pvc');
    if (action?.kind !== 'create-pvc') throw new Error('missing create-pvc action');
    await expect(client.createPvc(action.pvc)).rejects.toMatchObject({ code: 403 });
  });
});
