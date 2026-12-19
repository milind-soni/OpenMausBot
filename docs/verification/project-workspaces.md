# Project workspace API, admission and RBAC

This slice uses in-memory Kubernetes fakes and rendered manifests only. It does
not contact a live cluster, create PVCs, read credentials, or change a running
deployment.

Run from the repository root:

```sh
pnpm exec vitest run \
  server/project-workspaces.test.ts \
  server/project-admission.test.ts \
  server/routes/project-workspaces.test.ts \
  server/project-rbac.test.ts \
  server/entra-sessions.test.ts \
  server/person-key.test.ts \
  server/entra-oidc.test.ts \
  server/entra-oidc-config.test.ts \
  server/routes/entra-sign-in.test.ts \
  server/request-auth.test.ts \
  server/kubernetes-computer.test.ts
pnpm exec vitest run \
  server/entra-sign-in.e2e.test.ts \
  server/computer-idle.test.ts \
  server/routes/computers.test.ts
pnpm --filter @openmausbot/computer-controller test
pnpm --filter @openmausbot/computer-controller check
pnpm typecheck
node deploy/kubernetes/verify.mjs
```

The focused tests cover wrong Project and user, non-Entra callers, fixed
class/name/path derivation, rejected image/class/path input, duplicate writers,
direct Kubernetes creation, legacy bot create/stop/update/finalizer
reconciliation with Project admission enabled, concurrent one-running and
three-total limits, idempotent retries, immutable updates, two-user/two-task
path isolation, and idle stop without deletion. RBAC tests and Helm rendering
check that the API has no Pod, PVC, Secret, or exec rights and that the
combined controller cannot delete Project claims.

The controller and Forgejo suites add fake-client kill/recreate preservation,
real loopback Git worktrees, restore-verified dirty/unpushed archives including
`.git`, cleanup quarantine, and Retain-only Project storage. The Project API
bootstraps a worktree at Computer creation, exposes commit/non-force-push at
`POST /api/projects/<project>/computers/<task>/git`, and cleans up at
`POST /api/projects/<project>/computers/cleanup` after every owned Computer is
stopped and reconciled. Repeating the creation request for an owned stopped
Computer resumes it under the same per-Project quota serialization, preserving
its immutable identity, gateway token and storage paths. The exact create/resume,
Git and cleanup POST routes are in the client request-auth allowlist; Entra
group membership and per-user ownership remain enforced by the service.
Creation and Git operations require the caller's
Forgejo PAT in `X-OMB-Forgejo-Credential`; the API verifies its Forgejo identity
for each operation, uses it only in a transient askpass environment, and never
persists it or falls back to the repository-administration service token. The
Forgejo login must equal the API's stable Entra person key (`p_…`), which also
names the per-user repository and branch namespace.

Cleanup shares the per-user operation queue with Git writers. Its sibling
quarantine must be on the same filesystem, and interruption tests cover archive
creation, original rename, restore verification, and both deletion windows.
The fake-Entra suite starts only its own loopback provider and temporary data
directories. These checks do not prove Kubernetes webhook reachability, Entra
group-overage behavior, real RWX/EFS mounts, linked-worktree paths inside a
recreated Pod, Forgejo TLS/version compatibility, or a real idle Pod stop;
those require an authorized isolated cluster fixture.
