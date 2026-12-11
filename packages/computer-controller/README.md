# @openmausbot/computer-controller

Kubernetes controller for `ComputerClass` and `Computer` custom resources
(`mausbot.io/v1alpha1`).  Manages the lifecycle of desktop Pods, Services,
and PersistentVolumeClaims for AI agent computers.

## Architecture

### PVC mode (default)

```
                   +------------------+
                   |  ComputerClass   |  (namespaced CRD)
                   +--------+---------+
                            |
              +-------------+-------------+
              |             |             |
         Computer       Computer       Computer
         (Running)     (Stopped)     (Deleted)
              |             |             |
         +----+----+   +----+----+   +----+----+
         | Pod  |   | (Pod deleted) | | Pod    |
         | Svc  |   | PVC retained  | | Svc    |
         | PVC  |   | Svc retained  | | PVC    |
         +---------+   +---------+   +---------+
```

### S3 mode

```
                   +-------------------------+
                   |  ComputerClass (S3)     |
                   |  persistence.mode: S3   |
                   +-----------+-------------+
                               |
              +----------------+----------------+
              |                |                |
         Computer          Computer         Computer
         (Running)        (Stopped)        (Deleted)
              |                |                |
         +----+----+      +----+----+      +----+----+
         | Pod  |   |   | (Pod deleted)|   | Pod    |
         | Svc  |   |   | Svc retained |   | Svc    |
         | emptyDir |   |              |   |        |
         +---------+      +---------+      +---------+
```

In S3 mode the controller:
- Skips all PVC create/owner-ref/reclaim/blocking behavior
- Uses an `emptyDir` volume for the workspace mount
- Sets `serviceAccountName` and `automountServiceAccountToken: true`
- Injects non-secret S3 environment variables (`OMB_WORKSPACE_S3_*`)
- Injects `OMB_COMPUTER_UID` via the downward API (immutable field ref)
- Adds a `/health` readiness probe on the gateway port
- Sets a bounded 60-second `terminationGracePeriodSeconds`
- PVC behavior and `automountServiceAccountToken: false` remain unchanged for PVC mode

## Local commands

```bash
# Install dependencies (package-local, no root lockfile changes)
corepack pnpm --dir packages/computer-controller install --ignore-workspace

# Run unit tests (Vitest, no Kubernetes cluster required)
corepack pnpm --dir packages/computer-controller test

# TypeScript type check
corepack pnpm --dir packages/computer-controller check
```

## Unit test scope

Tests cover:
- Running: PVC/Service/Pod creation, security settings, owner references, labels
- Readiness transitions: Pending -> Ready -> Failed
- Stopped: pod deletion, PVC/Service retention, restart
- Deleted: Retain vs Delete reclaim policy, cleanup ordering
- Actual CR deletion: finalizer behavior, missing class PVC retention
- Ownership conflicts: foreign-owned and unowned Pod, Service, PVC detection
- Spec drift: image, runtimeClassName, gatewayTokenHash, resources, claimName changes
- Finalizer waiting: children block removal; foreign children do not
- No-op behavior: repeated reconciliation produces same actions
- Live client mapping: finalizer and owner-ref merge-patch, skip-on-present, PVC owner-ref add/remove, status subresource
- S3 mode: PVC skip, emptyDir, service account, S3 env vars, defaults, validation
- S3 config validation: missing bucket, prefix, region, serviceAccountName, out-of-bounds bounds
- S3 drift: bucket, service account, mode changes
- S3 lifecycle: Stopped/Deleted PVC skip, finalizer cleanup without PVC

## Integration with root workspace

This package is designed to be added to the root `pnpm-workspace.yaml`:

```yaml
packages:
  - "packages/computer-controller"
```

After adding, run `corepack pnpm install` from the root to link the package
into the workspace.  The root lockfile will then include
`@kubernetes/client-node 2.0.2` as a transitive dependency.

## Environment variables

| Variable            | Default   | Description                          |
|---------------------|-----------|--------------------------------------|
| `POD_NAMESPACE`     | *(required)* | Kubernetes namespace to watch. Must be a non-empty value. |
| `RESYNC_INTERVAL_MS`| `60000`   | Periodic resync interval in ms       |

## ComputerClass CRD fields

| Field                                          | Type   | Default    | Description                                      |
|------------------------------------------------|--------|------------|--------------------------------------------------|
| `spec.persistence.mode`                        | string | `PVC`      | Persistence mode: `PVC` or `S3`                  |
| `spec.persistence.size`                        | string | *(required)* | Workspace volume size (PVC mode)               |
| `spec.persistence.storageClassName`            | string |            | Storage class for PVC                            |
| `spec.persistence.reclaimPolicy`               | string | `Retain`   | PVC reclaim policy: `Retain` or `Delete`         |
| `spec.persistence.s3.bucket`                   | string | *(required)* | S3 bucket name (S3 mode)                       |
| `spec.persistence.s3.prefix`                   | string | *(required)* | S3 key prefix (S3 mode)                        |
| `spec.persistence.s3.region`                   | string | *(required)* | AWS region (S3 mode)                           |
| `spec.persistence.s3.serviceAccountName`       | string | *(required)* | K8s ServiceAccount with S3 credentials (S3 mode)|
| `spec.persistence.s3.syncIntervalSeconds`      | int    | `300`      | Workspace sync interval (10-3600, S3 mode)       |
| `spec.persistence.s3.snapshotRetention`        | int    | `3`        | Number of snapshots to retain (1-365, S3 mode)   |
| `spec.persistence.s3.maxArchiveBytes`          | int    | `1073741824` | Max archive size in bytes (1MB-10GB, S3 mode)  |

## Computer CRD fields

| Field                          | Type   | Description                                              |
|--------------------------------|--------|----------------------------------------------------------|
| `spec.gatewayTokenHash`        | string | SHA-256 of the high-entropy bearer token (64 lowercase hex chars). Copied into the desktop container as `OMB_COMPUTER_GATEWAY_TOKEN_SHA256`. Never a raw token. |
| `spec.persistence.claimName`   | string | PVC claim name. Required for compatibility; ignored in S3 mode. |

## Container details

- **Service ports**: 8787 (http, container port 8787, targetPort 8787), 6901 (novnc, container port 6901, targetPort 6901)
- **Workspace mount**: `/home/cua/workspace`
- **Endpoint format**: `http://computer-<uid>.<namespace>.svc.cluster.local:8787`
- **Env propagation**: `OMB_COMPUTER_GATEWAY_TOKEN_SHA256` is set from `spec.gatewayTokenHash`
- **Security (PVC mode)**: `automountServiceAccountToken: false`; no Secret volumes or Secret RBAC
- **Security (S3 mode)**: `automountServiceAccountToken: true`; `serviceAccountName` from `spec.persistence.s3.serviceAccountName`; S3 env vars injected

## S3 environment variables

When `spec.persistence.mode` is `S3`, the controller injects these env vars:

| Variable                              | Source                                    |
|---------------------------------------|-------------------------------------------|
| `OMB_WORKSPACE_S3_BUCKET`             | `spec.persistence.s3.bucket`              |
| `OMB_WORKSPACE_S3_PREFIX`             | `spec.persistence.s3.prefix`              |
| `OMB_WORKSPACE_S3_REGION`             | `spec.persistence.s3.region`              |
| `OMB_WORKSPACE_S3_SYNC_INTERVAL_SECONDS` | `spec.persistence.s3.syncIntervalSeconds` |
| `OMB_WORKSPACE_S3_SNAPSHOT_RETENTION`    | `spec.persistence.s3.snapshotRetention`   |
| `OMB_WORKSPACE_S3_MAX_ARCHIVE_BYTES`     | `spec.persistence.s3.maxArchiveBytes`     |
| `OMB_WORKSPACE_S3_COMPUTER_UID`          | Downward API `metadata.uid` (immutable)   |

## Example ComputerClass (S3 mode)

```yaml
apiVersion: mausbot.io/v1alpha1
kind: ComputerClass
metadata:
  name: s3-desktop
spec:
  image: ghcr.io/openmausbot/desktop:latest
  resources:
    requests:
      cpu: "2"
      memory: 4Gi
    limits:
      cpu: "4"
      memory: 8Gi
  persistence:
    mode: S3
    size: 50Gi
    s3:
      bucket: my-workspaces
      prefix: agents
      region: us-east-1
      serviceAccountName: s3-workspace-access
      syncIntervalSeconds: 300
      snapshotRetention: 3
      maxArchiveBytes: 1073741824
```

## License

Apache-2.0