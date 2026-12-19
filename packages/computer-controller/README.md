# @openmausbot/computer-controller

Kubernetes reconcilers for `Project`, `ComputerClass`, and `Computer` resources in `mausbot.io/v1alpha1`.

## Ownership and storage

A `Project` owns exactly one `ReadWriteMany` PersistentVolumeClaim named `project-<project-uid>`. Its `mausbot.io/project-storage` finalizer detaches the Project owner reference during deletion, retaining both the claim and volume. Project supports only `spec.persistence.reclaimPolicy: Retain`; this is intentionally different from deleting a claim backed by a `Delete` StorageClass, which can delete its PV.

A Project `Computer` owns only its deterministic Pod, Service, and per-Computer activity identity. Its create, stop, idle-stop, and delete paths never create, patch, adopt, or delete a PVC. Computer deletion therefore leaves the Project worktree, dirty files, and unpushed Git refs untouched.

Project `ComputerClass` resources supply the digest-pinned development image, resources, and optional runtime class. Legacy classes retain their separate PVC/S3 persistence schema.

## Scoped Git mounts

Each Computer identity contains `projectRef`, `user`, `task`, `worktree`, `subPath`, and `commonGitSubPath`. CRD validation and pure controller validation make these fields immutable and require deterministic paths:

- common Git: `users/<user>/common-git`, mounted at `/home/cua/.mausbot/git`;
- task worktree: `users/<user>/tasks/<task>/<worktree>`, mounted at `/home/cua/workspace`;
- the same common Git directory, mounted at `/var/lib/openmausbot/project/users/<user>/common-git` so the API-written absolute `.git` link resolves.

All three mounts use the Project claim with a non-empty relative `subPath`. The whole Project PVC is never mounted. Keeping the per-user common Git directory beside the task worktree preserves linked-worktree `.git` metadata across Pod recreation without exposing another user's paths.

Only the oldest running Computer for a Project/user/task/worktree identity may run. Later writers fail with `WriterConflict` and their own Pod/Service are removed. Foreign, unowned, multiply-controlled, or otherwise ambiguous children fail closed and are quarantined rather than adopted or deleted.

Pods carry a SHA-256 desired-state annotation. Image digest, resources, token hash, claim, or mount drift deletes the old Pod for recreation. A running Project Computer is patched to `Stopped` after 60 minutes without authenticated `status.lastActivityAt` activity; only its Pod is deleted. Creation time is never an activity fallback. The API records authenticated creation and the gateway records authenticated use through a per-Computer service account whose Role names only that Computer's status resource.

## Local commands

```bash
corepack pnpm --dir packages/computer-controller install --ignore-workspace
corepack pnpm --dir packages/computer-controller test
corepack pnpm --dir packages/computer-controller check
```

Tests use pure reconciliation and fake clients. They do not create Kubernetes resources or prove EFS, Git, admission, API quota, or Forgejo behavior.

## Environment variables

| Variable | Default | Description |
| --- | --- | --- |
| `POD_NAMESPACE` | required | Namespace watched by both reconcilers |
| `RESYNC_INTERVAL_MS` | `60000` | Periodic reconciliation and idle-check interval |
| `CONTROLLER_MODE` | `project` | `project` reconciles only Project resources; `legacy` reconciles only legacy bot Computers |

## RBAC boundary

The Project controller Role grants Pod/Service lifecycle operations, Project status/finalizer updates, and creation of Computer-owned activity ServiceAccounts/Roles/RoleBindings. PVC permissions exclude `delete`; only Project reconciliation creates or detaches owner references on the claim. The role grants no Secret read or Kubernetes exec permission.

## License

Apache-2.0

## Legacy migration compatibility

Unlabelled bot Computers use `legacy-reconciler.ts` in the separate `legacy-computer-controller` Deployment, which retains the original PVC and S3 behavior including Delete-policy cleanup. Project-labelled Computers use only the Project Deployment and reconciler. The legacy Role alone has PVC delete permission; the Project Role cannot delete PVCs. Existing legacy PVC adoption, S3 environment, snapshot readiness and Pod drift checks remain covered by the legacy suite.
