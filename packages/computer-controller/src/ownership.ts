import { API_VERSION } from './types.js';

export interface ObservedOwnerReference {
  apiVersion?: string;
  kind?: string;
  name?: string;
  uid?: string;
  controller?: boolean;
}

export interface ObservedOwnership {
  ownerReferences?: ObservedOwnerReference[];
}

export type OwnershipProblem = 'foreign' | 'unowned' | 'ambiguous' | null;

export function ownershipProblem(
  observed: ObservedOwnership,
  uid: string,
  kind: string,
): OwnershipProblem {
  const refs = observed.ownerReferences ?? [];
  const controllers = refs.filter((ref) => ref.controller === true);
  if (controllers.length > 1) return 'ambiguous';
  if (controllers.length === 0) return 'unowned';
  const owner = controllers[0];
  if (owner.uid !== uid || owner.kind !== kind || owner.apiVersion !== API_VERSION) return 'foreign';
  return null;
}

export function hasOwnerReference(
  observed: ObservedOwnership,
  uid: string,
  kind: string,
): boolean {
  return (observed.ownerReferences ?? []).some((ref) =>
    ref.uid === uid && ref.kind === kind && ref.apiVersion === API_VERSION
  );
}
