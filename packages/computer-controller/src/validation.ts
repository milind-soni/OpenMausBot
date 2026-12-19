import type { Computer, ComputerIdentity, ComputerSpec, Project } from './types.js';

const SEGMENT = /^[A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?$/;
const DNS_NAME = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/;
const TOKEN_HASH = /^[0-9a-f]{64}$/;

export function commonGitSubPath(user: string): string {
  return `users/${user}/common-git`;
}

export function worktreeSubPath(user: string, task: string, worktree: string): string {
  return `users/${user}/tasks/${task}/${worktree}`;
}

export function computerIdentity(spec: ComputerSpec): ComputerIdentity {
  return {
    projectRef: spec.projectRef ?? '',
    user: spec.user ?? '',
    task: spec.task ?? '',
    worktree: spec.worktree ?? '',
    subPath: spec.subPath ?? '',
    commonGitSubPath: spec.commonGitSubPath ?? '',
  };
}

export function sameIdentity(a: ComputerIdentity, b: ComputerIdentity): boolean {
  return a.projectRef === b.projectRef &&
    a.user === b.user &&
    a.task === b.task &&
    a.worktree === b.worktree &&
    a.subPath === b.subPath &&
    a.commonGitSubPath === b.commonGitSubPath;
}

function validSegment(value: string): boolean {
  return value.length <= 128 && value !== '.' && value !== '..' && SEGMENT.test(value);
}

export function validateComputerSpec(spec: ComputerSpec | undefined): string[] {
  if (!spec) return ['spec is required'];
  const errors: string[] = [];
  if (!DNS_NAME.test(spec.classRef)) errors.push('spec.classRef must be a DNS name');
  if (!DNS_NAME.test(spec.projectRef ?? '')) errors.push('spec.projectRef must be a DNS name');
  for (const field of ['user', 'task', 'worktree'] as const) {
    if (!validSegment(spec[field] ?? '')) errors.push(`spec.${field} must be one safe path segment`);
  }
  if (!TOKEN_HASH.test(spec.gatewayTokenHash)) errors.push('spec.gatewayTokenHash must be 64 lowercase hex characters');
  if (spec.commonGitSubPath !== commonGitSubPath(spec.user ?? '')) {
    errors.push('spec.commonGitSubPath must be the deterministic per-user common-Git path');
  }
  if (spec.subPath !== worktreeSubPath(spec.user ?? '', spec.task ?? '', spec.worktree ?? '')) {
    errors.push('spec.subPath must be the deterministic per-task worktree path');
  }
  return errors;
}

export function validateComputerUpdate(before: Computer, after: Computer): string[] {
  if (!before.spec || !after.spec) return ['spec is required'];
  const previous = computerIdentity(before.spec);
  const current = computerIdentity(after.spec);
  return (Object.keys(previous) as Array<keyof ComputerIdentity>)
    .filter((key) => previous[key] !== current[key])
    .map((key) => `spec.${key} is immutable`);
}

export function validateProjectUpdate(before: Project, after: Project): string[] {
  if (!before.spec || !after.spec) return ['spec is required'];
  const errors: string[] = [];
  if (before.spec.storage.size !== after.spec.storage.size) errors.push('spec.storage.size is immutable');
  if (before.spec.storage.storageClassName !== after.spec.storage.storageClassName) {
    errors.push('spec.storage.storageClassName is immutable');
  }
  if (before.spec.entraGroupId !== after.spec.entraGroupId) errors.push('spec.entraGroupId is immutable');
  if (before.spec.persistence.reclaimPolicy !== after.spec.persistence.reclaimPolicy) errors.push('spec.persistence.reclaimPolicy is immutable');
  return errors;
}
