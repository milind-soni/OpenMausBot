# Kubernetes computer provider

OpenMausBot can manage per-bot desktop computers backed by Kubernetes custom
resources. When enabled, the harness creates, starts, stops, and removes
`Computer` custom resources (CRs) in its own namespace, using a
`ComputerClass` to describe the desktop image, resources, and persistence
template.

This document covers prerequisites, a concrete `ComputerClass` example, Helm
configuration, per-bot mode, lifecycle, recovery, troubleshooting, and known
limitations.

## Prerequisites

1. **M1 CRDs and controller** -- Install the `mausbot.io` API group
   (`computerclasses` and `computers`) and the controller that reconciles
   `Computer` CRs into running Pods. This is a separate install step outside
   the Helm chart.

2. **M2 gateway image** -- A prebuilt container image that runs XFCE, a
   noVNC server (port 6901), and the Cua agent. The gateway also exposes
   port 8787 for the protocol-v1 gateway API. The image must be published to
   a registry the cluster can pull. The `ComputerClass` references this
   image.

3. **Helm values** -- Enable the provider and set the class name (see below).

## ComputerClass example

The following `ComputerClass` must be created in the same namespace as the
OpenMausBot release *before* the harness attempts to start a computer. The
chart does not create or manage `ComputerClass` resources.

```yaml
apiVersion: mausbot.io/v1alpha1
kind: ComputerClass
metadata:
  name: linux-desktop-standard
  namespace: default
spec:
  image: ghcr.io/your-org/desktop-gateway@sha256:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef
  resources:
    requests:
      cpu: "2"
      memory: 4Gi
    limits:
      cpu: "4"
      memory: 8Gi
  persistence:
    size: 20Gi
    storageClassName: standard
    # reclaimPolicy controls PVC lifecycle on Computer deletion:
    #   Retain (default) -- PVC survives Computer CR deletion.
    #   Delete           -- PVC is removed with the Computer CR.
    reclaimPolicy: Retain
```

### S3 persistence without a computer PVC

For replaceable desktop Pods without per-computer EBS volumes, select S3
persistence explicitly:

```yaml
apiVersion: mausbot.io/v1alpha1
kind: ComputerClass
metadata:
  name: linux-desktop-s3
  namespace: delorean
spec:
  image: ghcr.io/your-org/desktop-gateway@sha256:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef
  resources:
    requests: { cpu: "2", memory: 4Gi }
    limits: { cpu: "4", memory: 8Gi }
  persistence:
    mode: S3
    s3:
      bucket: mxm-bot-storage
      prefix: openmausbot
      region: us-east-1
      serviceAccountName: mxm-ai-bot
      syncIntervalSeconds: 300
      snapshotRetention: 3
      maxArchiveBytes: 1073741824
```

The controller mounts the workspace as `emptyDir` and enables the named
ServiceAccount's Kubernetes token. On EKS, that ServiceAccount must have an
IRSA role whose S3 policy is limited to the approved prefix. The gateway
acquires a conditional workspace lease, restores before listening, publishes
immutable snapshots periodically and during orderly shutdown, and refuses
execution after a conflicting writer is detected. Dependency and transient
browser caches are excluded. A crash can lose changes since the last
successful snapshot.

`PVC` remains the default mode. `Computer.spec.persistence.claimName` stays
in the wire format for compatibility but is ignored in S3 mode. No AWS keys
belong in either custom resource.

Fields:

- `image` -- Container image for the desktop gateway (XFCE + noVNC + Cua
  agent + protocol-v1 gateway on port 8787).
- `resources` -- CPU and memory for each computer Pod.
- `persistence` -- PVC template for `/home/cua/workspace` inside the
  computer Pod. The `storageClassName` must match a provisioner available in
  the cluster.
- `persistence.reclaimPolicy` -- Controls PVC lifecycle when the Computer CR
  is deleted. `Retain` (default) keeps the PVC; `Delete` removes it.

## Helm configuration

Enable the provider and reference the class:

```sh
helm install my-omb ./deploy/kubernetes \
  --set publicURL=https://maus.example.com \
  --set computerProvider.enabled=true \
  --set computerProvider.className=linux-desktop-standard
```

When enabled, the chart renders:

- A namespaced `ServiceAccount`, `Role`, and `RoleBinding` scoped to
  `mausbot.io` resources only.
- Environment variables on the harness container:
  - `OMB_COMPUTER_PROVIDER=kubernetes`
  - `OMB_COMPUTER_NAMESPACE=<release namespace>`
  - `OMB_COMPUTER_CLASS=<className>`
- `serviceAccountName` on the Deployment and
  `automountServiceAccountToken: true`.

The baseline (provider disabled) has no service account, no RBAC resources,
and `automountServiceAccountToken: false`.

## Per-bot (Local VM) mode

The provider operates in **per-bot** (Local VM) mode: each bot gets its own
`Computer` CR and its own dedicated Pod with an attached PVC. The harness
creates the CR when the bot starts and removes it when the bot stops or is
deleted.

**Shared/pool mode is not supported.** The provider does not maintain a pool
of pre-warmed computers or assign multiple bots to the same Pod. There is no
Docker fallback.

## Lifecycle

### Start

1. The harness generates a raw 32-byte base64url token and stores it in
   `/data/computer-gateway-tokens/<per-bot digest>.json` (0600, atomic
   durable write) on the harness PVC. The token is never stored inside the
   desktop Pod.
2. The harness creates a `Computer` CR in the release namespace. The CR and
   the computer Pod receive only the SHA-256 hash of the token (via
   environment variable).
3. The controller (installed separately) reconciles the CR into a running
   Pod with a PVC. The computer Pod and PVC use the stable name
   `omb-bot-<digest>`.
4. The harness waits for the computer to report `Ready` status **and**
   authenticate via the gateway protocol-v1 capabilities handshake.

### Stop

1. The harness patches the `Computer` CR with `desiredState: Stopped`.
2. The controller deletes the Pod but **retains** the PVC and Service.
3. The controller finalizer cleans up remaining resources.

Stop does **not** delete the `Computer` CR. The CR remains so the computer can be started again.

### Remove

1. The harness deletes the `Computer` CR if it still exists.
2. The controller finalizer runs. PVC lifecycle is governed by
   `ComputerClass.spec.persistence.reclaimPolicy`:
   - `Retain` (default) -- PVC survives.
   - `Delete` -- PVC is removed.

Remove deletes the `Computer` CR. Unlike Stop, the CR is removed entirely.

**Note:** There are no `spec.persistOnStop` or `spec.deleteOnStop` fields on
the Computer CR. PVC lifecycle is determined solely by
`ComputerClass.spec.persistence.reclaimPolicy`.

## Recovery

### Retain (default)

When `reclaimPolicy: Retain`, the PVC survives Computer CR deletion. On the
next start, the harness creates a new `Computer` CR. The controller
re-attaches the existing PVC, and the previous `/home/cua/workspace`
contents are available.

### Delete

When `reclaimPolicy: Delete`, the PVC is removed when the Computer CR is
deleted. The next start creates a fresh PVC. The harness reuses the existing
per-bot token stored in `/data/computer-gateway-tokens/`; a new token is
generated only if that token file is lost or rotated.

## Token rotation without PVC deletion

If the harness `/data` token is lost but the PVC remains, the provider
patches the existing `Computer` CR with a newly generated token hash on the
next lifecycle reconciliation. **Do not delete the workspace PVC merely to
rotate a token.** The harness owns token generation and storage entirely
within `/data/computer-gateway-tokens/` on its own PVC.

## Pending and failed computers

If a `Computer` CR remains in `Pending` state for longer than expected:

- Check that the `ComputerClass` image tag exists and is pullable.
- Verify the cluster has sufficient CPU, memory, and PV capacity.
- Check the controller logs for scheduling or provisioning errors.

If a `Computer` CR enters `Failed` state:

- Inspect the computer Pod logs (`kubectl logs <pod-name>`).
- Verify the desktop image starts XFCE, noVNC (port 6901), and the Cua agent
  correctly.
- Delete the CR (`kubectl delete computer <name>`) and let the harness
  recreate it.

## Harness ownership

The harness owns the following concerns for each computer:

- **Leases** -- Session affinity and lock management.
- **Idle tracking** -- Detecting and acting on idle computers.
- **Token generation and storage** -- Raw 32-byte base64url tokens in
  `/data/computer-gateway-tokens/`.

## Project workspaces

Set `projectWorkspaces.enabled=true` together with Entra OIDC and the
Kubernetes computer provider. A Project binds one Entra group and retains its
storage:

```yaml
apiVersion: mausbot.io/v1alpha1
kind: Project
metadata:
  name: alpha
spec:
  entraGroupId: 11111111-1111-4111-8111-111111111111
  storage:
    size: 50Gi
    storageClassName: efs-shared-system-team
  persistence:
    reclaimPolicy: Retain
```

An Entra member of that group creates a task Computer with
`POST /api/projects/alpha/computers` and body `{"task":"fix-login"}`. The
API accepts no image, class, owner, project, or path override. It derives the
stable person key, Computer name, common-Git and task subPaths, and fixes the
class, one-running/three-total quotas, and 60-minute idle stop. Every task uses
its Project's single Retain RWX claim; Computers do not own per-user PVCs.
Repeating the same task returns the existing Computer; another person cannot
take over its task.

The validating webhook fails closed and accepts Computer creation only from
the harness service account. Separate legacy and Project paths preserve bot
Computer create/stop/update and computer-controller finalizer reconciliation;
unlabelled Project-shaped objects are denied. Project identity fields and
legacy persistence are immutable. The API Role has no Pod, PVC, Secret, or exec
rights. The combined controller dispatches legacy bot Computers to the retained PVC/S3
reconciler and Project Computers to the Project reconciler. Project Computers
never mutate Project storage, and the controller Role has no PVC delete
permission. Authenticated Project creation and gateway requests write
`status.lastActivityAt`; only the controller performs the 60-minute idle stop.
Project Pods use a dedicated service account that can patch only Computer
status. Entra group overage claims
are not resolved through Microsoft Graph, so a session
without the Project's group ID cannot create a Computer; sign in again after
membership changes.

## Limitations

- **No agent extraction or distributed storage.** The provider does not
  extract the Cua agent from the desktop image or distribute it across
  nodes. Each computer Pod runs the full desktop image.

- **No shared/pool mode.** Each bot gets a dedicated computer. Pre-warmed
  pools are not supported. Shared/pool configuration fails visibly with an
  unsupported error.

- **No Docker fallback.** The provider requires a Kubernetes cluster with the
  M1 CRDs and controller installed.

- **Static verification only.** The `helm lint` and `verify.mjs` checks in
  this repository validate chart structure, RBAC rules, environment
  variables, and forbidden resources. They do **not** prove:

  - That a real Kubernetes cluster accepts the rendered manifests.
  - That Service DNS resolution works between the harness and computer Pods.
  - That PVC provisioning and binding succeeds with the configured
    `storageClassName`.
  - That the desktop image starts XFCE, noVNC, Cua agent, or any other
    component correctly.
  - That conversations or desktop interactions work end-to-end.

  These must be validated against a real cluster with the M1 CRDs,
  controller, and M2 gateway image installed.