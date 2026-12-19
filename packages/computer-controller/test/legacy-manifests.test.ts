import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

function manifest(name: string): string {
  return readFileSync(resolve(import.meta.dirname, '../config', name), 'utf8');
}

describe('legacy controller startup identity', () => {
  it('automounts the ServiceAccount token used for Kubernetes startup and RBAC', () => {
    const serviceAccount = manifest('legacy_service_account.yaml');
    const deployment = manifest('legacy_deployment.yaml');
    const roleBinding = manifest('legacy_role_binding.yaml');
    const role = manifest('legacy_role.yaml');

    expect(serviceAccount).toMatch(/^automountServiceAccountToken: true$/m);
    expect(deployment).toMatch(/serviceAccountName: legacy-computer-controller/);
    expect(deployment).toMatch(/automountServiceAccountToken: true/);
    expect(roleBinding).toMatch(/kind: ServiceAccount\s+name: legacy-computer-controller/);
    expect(roleBinding).toMatch(/kind: Role\s+name: legacy-computer-controller/);
    expect(role).toMatch(/resources: \[pods, services\]\s+verbs: \[get, list, watch, create, update, patch, delete\]/);
  });
});
