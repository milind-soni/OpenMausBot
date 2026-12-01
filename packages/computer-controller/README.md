# @openmausbot/computer-controller

Kubernetes controller for `ComputerClass` and `Computer` custom resources
(`mausbot.io/v1alpha1`).  Manages the lifecycle of desktop Pods, Services,
and PersistentVolumeClaims for AI agent computers.

## Architecture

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

## Computer CRD fields

| Field                          | Type   | Description                                              |
|--------------------------------|--------|----------------------------------------------------------|
| `spec.gatewayTokenHash`        | string | SHA-256 of the high-entropy bearer token (64 lowercase hex chars). Copied into the desktop container as `OMB_COMPUTER_GATEWAY_TOKEN_SHA256`. Never a raw token. |

## Container details

- **Service ports**: 8787 (http, container port 8787, targetPort 8787), 6901 (novnc, container port 6901, targetPort 6901)
- **Workspace mount**: `/home/cua/workspace`
- **Endpoint format**: `http://computer-<uid>.<namespace>.svc.cluster.local:8787`
- **Env propagation**: `OMB_COMPUTER_GATEWAY_TOKEN_SHA256` is set from `spec.gatewayTokenHash`
- **Security**: `automountServiceAccountToken: false`; no Secret volumes or Secret RBAC

## License

Apache-2.0