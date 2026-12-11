# Track A2: Computer Provider Qualification Fixture

Static fixture for qualifying the OpenMausBot computer provider (controller +
gateway) in an isolated namespace. No cluster mutation is performed by this
document. All commands are dry-run guidance for later approved execution.

## Required environment

| Variable                  | Description                                      |
|---------------------------|--------------------------------------------------|
| `CONTROLLER_IMAGE_DIGEST` | Controller image digest (e.g. `sha256:abc...`)   |
| `QUAL_BUCKET`             | S3 bucket for snapshot qualification tests       |
| `QUAL_PREFIX`             | S3 key prefix (e.g. `openmausbot/qual`)          |
| `IRSA_ROLE_ARN`           | IAM role ARN for S3 access (IRSA annotation)     |
| `STORAGE_CLASS_NAME`      | StorageClass for PVC provisioning                |

## Prerequisites (cluster-admin gate)

CRDs are cluster-scoped and must be installed by a cluster-admin before the
fixture can operate. They are NOT part of the kustomize or Helm chart.

```sh
# Cluster-admin only -- separate review gate
kubectl apply -f packages/computer-controller/config/computerclasses.yaml
kubectl apply -f packages/computer-controller/config/computers.yaml
```

Verify:

```sh
kubectl get crd computerclasses.mausbot.io -o jsonpath='{.spec.scope}'
# Expected: Namespaced
kubectl get crd computers.mausbot.io -o jsonpath='{.spec.scope}'
# Expected: Namespaced
```

## Step 1: Render and apply the controller fixture

The kustomization renders the controller ServiceAccount, Role, RoleBinding,
and Deployment into namespace `omb-computer-fixture` with the ECR image and
digest. It does NOT include CRDs or cluster-scoped resources.

```sh
envsubst < deploy/kubernetes/fixture/kustomization.yaml.tmpl \
  > deploy/kubernetes/fixture/kustomization.yaml
kubectl kustomize --load-restrictor LoadRestrictionsNone deploy/kubernetes/fixture \
  | kubectl apply -f -
rm deploy/kubernetes/fixture/kustomization.yaml
```

Expected evidence:

```sh
kubectl -n omb-computer-fixture get sa
# NAME                 SECRETS   AGE
# computer-controller  0         5s

kubectl -n omb-computer-fixture get role
# NAME                 CREATED AT
# computer-controller  2025-01-01T00:00:00Z

kubectl -n omb-computer-fixture get rolebinding
# NAME                 ROLE                      AGE
# computer-controller  Role/computer-controller  5s

kubectl -n omb-computer-fixture get deployment
# NAME                   READY   UP-TO-DATE   AVAILABLE   AGE
# computer-controller    1/1     1            1           10s

kubectl -n omb-computer-fixture get pods
# NAME                                    READY   STATUS    RESTARTS   AGE
# computer-controller-<hash>              1/1     Running   0          10s
```

Verify the controller image digest:

```sh
kubectl -n omb-computer-fixture get deployment computer-controller \
  -o jsonpath='{.spec.template.spec.containers[0].image}'
# Expected: 620712484131.dkr.ecr.us-east-1.amazonaws.com/syst/openmausbot/controller@<CONTROLLER_IMAGE_DIGEST>
```

## Step 2: Create ComputerClasses

```sh
envsubst < deploy/kubernetes/fixture/computerclasses.yaml.tmpl | kubectl apply -f -
```

Expected evidence:

```sh
kubectl -n omb-computer-fixture get computerclass
# NAME                AGE
# linux-desktop-pvc   5s
# linux-desktop-s3    5s

kubectl -n omb-computer-fixture get sa
# NAME                      SECRETS   AGE
# computer-controller       0         30s
# omb-computer-fixture-s3   0         5s
```

Verify PVC ComputerClass:

```sh
kubectl -n omb-computer-fixture get computerclass linux-desktop-pvc \
  -o jsonpath='{.spec.persistence.reclaimPolicy}'
# Expected: Retain

kubectl -n omb-computer-fixture get computerclass linux-desktop-pvc \
  -o jsonpath='{.spec.persistence.storageClassName}'
# Expected: <STORAGE_CLASS_NAME>
```

Verify S3 ComputerClass:

```sh
kubectl -n omb-computer-fixture get computerclass linux-desktop-s3 \
  -o jsonpath='{.spec.persistence.mode}'
# Expected: S3

kubectl -n omb-computer-fixture get computerclass linux-desktop-s3 \
  -o jsonpath='{.spec.persistence.s3.bucket}'
# Expected: <QUAL_BUCKET>

kubectl -n omb-computer-fixture get sa omb-computer-fixture-s3 \
  -o jsonpath='{.metadata.annotations.eks\.amazonaws\.com/role-arn}'
# Expected: <IRSA_ROLE_ARN>
```

## Step 3: Install the isolated singleton harness

This is a separate fixture release with its own PVC; it does not upgrade or
reuse the live release. The live singleton retains its PVC when this provider
is enabled later.

```sh
helm install omb-fixture deploy/kubernetes \
  --namespace omb-computer-fixture \
  --set publicURL=https://omb-computer-fixture.qual.example.com \
  --set image.repository=620712484131.dkr.ecr.us-east-1.amazonaws.com/syst/openmausbot \
  --set image.digest=sha256:4aaec35899721703b5587c1e6737fb4b8d096ca3e5e3c97d0bd23e918803d980 \
  --set computerProvider.enabled=true \
  --set computerProvider.className=linux-desktop-pvc
```

Expected evidence:

```sh
kubectl -n omb-computer-fixture get deployment omb-fixture-openmausbot \
  -o jsonpath='{.spec.template.spec.containers[?(@.name=="harness")].image}'
# Expected: the owned harness repository at the digest above

kubectl -n omb-computer-fixture get pvc
# Expected: one harness PVC plus any computer workspace PVCs

curl -fsS https://omb-computer-fixture.qual.example.com/api/health
# Expected: HTTP 200 after reviewed ingress/DNS setup
```

Qualify pairing through this fixture harness's normal pairing flow, then use
its authenticated Computer panel for noVNC/desktop streaming. Do not expose
the desktop Service through a separate public Ingress.

## Step 4: Create a workspace marker (PVC mode)

Write a marker file to the PVC to verify persistence across stop/start.

```sh
# Create a Computer CR
kubectl apply -n omb-computer-fixture -f - <<'EOF'
apiVersion: mausbot.io/v1alpha1
kind: Computer
metadata:
  name: qual-pvc-bot
  namespace: omb-computer-fixture
spec:
  classRef: linux-desktop-pvc
  owner:
    kind: bot
    id: qual-pvc-bot
  desiredState: Running
  persistence:
    claimName: qual-pvc-bot-data
  gatewayTokenHash: 0000000000000000000000000000000000000000000000000000000000000000
EOF
```

Expected evidence:

```sh
kubectl -n omb-computer-fixture get computer qual-pvc-bot \
  -o jsonpath='{.status.phase}'
# Expected: Pending -> Ready (after controller reconciliation)

kubectl -n omb-computer-fixture get pods -l mausbot.io/computer-uid
# Expected: 1 pod, Running

kubectl -n omb-computer-fixture get pvc qual-pvc-bot-data
# Expected: Bound
```

Write a marker:

```sh
kubectl -n omb-computer-fixture exec pod/computer-<uid> -c desktop -- \
  sh -c 'echo "qual-pvc-marker-$(date)" > /home/cua/workspace/.qual-marker'
```

Read it back:

```sh
kubectl -n omb-computer-fixture exec pod/computer-<uid> -c desktop -- \
  cat /home/cua/workspace/.qual-marker
# Expected: qual-pvc-marker-<timestamp>
```

## Step 4: Stop and restart (PVC mode)

Stop the computer:

```sh
kubectl patch computer -n omb-computer-fixture qual-pvc-bot --type=merge \
  -p '{"spec":{"desiredState":"Stopped"}}'
```

Expected evidence:

```sh
kubectl -n omb-computer-fixture get computer qual-pvc-bot \
  -o jsonpath='{.status.phase}'
# Expected: Stopped

kubectl -n omb-computer-fixture get pods -l mausbot.io/computer-uid
# Expected: no pods (deleted)

kubectl -n omb-computer-fixture get pvc qual-pvc-bot-data
# Expected: Bound (retained)
```

Restart the computer:

```sh
kubectl patch computer -n omb-computer-fixture qual-pvc-bot --type=merge \
  -p '{"spec":{"desiredState":"Running"}}'
```

Expected evidence:

```sh
kubectl -n omb-computer-fixture get computer qual-pvc-bot \
  -o jsonpath='{.status.phase}'
# Expected: Ready

kubectl -n omb-computer-fixture get pods -l mausbot.io/computer-uid
# Expected: 1 pod, Running

# Verify marker survives
kubectl -n omb-computer-fixture exec pod/computer-<uid> -c desktop -- \
  cat /home/cua/workspace/.qual-marker
# Expected: qual-pvc-marker-<timestamp> (same value)
```

## Step 5: Delete with PVC retention

```sh
kubectl delete computer -n omb-computer-fixture qual-pvc-bot
```

Expected evidence:

```sh
kubectl -n omb-computer-fixture get computer qual-pvc-bot
# Expected: NotFound

kubectl -n omb-computer-fixture get pvc qual-pvc-bot-data
# Expected: Bound (retained by reclaimPolicy: Retain)
```

## Step 6: S3 snapshot qualification

Requires `QUAL_BUCKET`, `QUAL_PREFIX`, and `IRSA_ROLE_ARN` to be set.

```sh
# Create an S3 Computer CR
kubectl apply -n omb-computer-fixture -f - <<'EOF'
apiVersion: mausbot.io/v1alpha1
kind: Computer
metadata:
  name: qual-s3-bot
  namespace: omb-computer-fixture
spec:
  classRef: linux-desktop-s3
  owner:
    kind: bot
    id: qual-s3-bot
  desiredState: Running
  persistence:
    claimName: qual-s3-bot-data
  gatewayTokenHash: 0000000000000000000000000000000000000000000000000000000000000000
EOF
```

Expected evidence:

```sh
kubectl -n omb-computer-fixture get computer qual-s3-bot \
  -o jsonpath='{.status.phase}'
# Expected: Pending -> Ready

kubectl -n omb-computer-fixture get pods -l mausbot.io/computer-uid
# Expected: 1 pod, Running

# Verify S3 env vars
kubectl -n omb-computer-fixture get pod -l mausbot.io/computer-uid \
  -o jsonpath='{.items[0].spec.containers[0].env}' | jq '.[] | select(.name | startswith("OMB_WORKSPACE_S3")) | .name'
# Expected:
#   OMB_WORKSPACE_S3_BUCKET
#   OMB_WORKSPACE_S3_PREFIX
#   OMB_WORKSPACE_S3_REGION
#   OMB_WORKSPACE_S3_COMPUTER_UID
#   OMB_WORKSPACE_S3_SYNC_INTERVAL_SECONDS
#   OMB_WORKSPACE_S3_SNAPSHOT_RETENTION
#   OMB_WORKSPACE_S3_MAX_ARCHIVE_BYTES
```

Write a workspace marker, then stop the Computer gracefully so the gateway
publishes its final snapshot:

```sh
kubectl -n omb-computer-fixture exec pod/computer-<uid> -c desktop -- \
  sh -c 'echo "qual-s3-marker-$(date)" > /home/cua/workspace/.qual-marker'
kubectl patch computer -n omb-computer-fixture qual-s3-bot --type=merge \
  -p '{"spec":{"desiredState":"Stopped"}}'
aws s3 ls s3://${QUAL_BUCKET}/${QUAL_PREFIX}/workspaces/ --recursive
# Expected: lease file, manifest.json, snapshots/ directory with .tar.gz files
```

Start it again and verify the marker before testing crash replacement:

```sh
kubectl patch computer -n omb-computer-fixture qual-s3-bot --type=merge \
  -p '{"spec":{"desiredState":"Running"}}'
kubectl -n omb-computer-fixture exec pod/computer-<uid> -c desktop -- \
  cat /home/cua/workspace/.qual-marker
# Expected: the same qual-s3-marker value
```

## Step 7: S3 fresh-pod restore

Delete the pod and let the controller recreate it:

```sh
kubectl -n omb-computer-fixture delete pod -l mausbot.io/computer-uid --force --grace-period=0
```

Expected evidence:

```sh
kubectl -n omb-computer-fixture get pods -l mausbot.io/computer-uid
# Expected: 1 pod, Running (controller recreates from Computer CR)

# The new pod should restore workspace from S3 snapshot on startup
kubectl -n omb-computer-fixture logs pod/computer-<uid> -c desktop --tail=20
# Expected: logs showing S3 snapshot restore
kubectl -n omb-computer-fixture exec pod/computer-<uid> -c desktop -- \
  cat /home/cua/workspace/.qual-marker
# Expected: the same qual-s3-marker value
```

## Step 8: S3 cancellation

```sh
kubectl delete computer -n omb-computer-fixture qual-s3-bot
```

Expected evidence:

```sh
kubectl -n omb-computer-fixture get computer qual-s3-bot
# Expected: NotFound

kubectl -n omb-computer-fixture get pods -l mausbot.io/computer-uid
# Expected: no pods

# No PVC remains (S3 mode uses emptyDir)
kubectl -n omb-computer-fixture get pvc qual-s3-bot-data
# Expected: NotFound
```

## Step 9: Health, capabilities, noVNC, streaming, pairing

These checks require a running computer Pod with the gateway image.

### Health check

```sh
kubectl -n omb-computer-fixture port-forward pod/computer-<uid> 8787:8787 &
curl -s http://localhost:8787/health | jq .
# Expected: { "status": "ok", "s3Snapshot": { "enabled": ..., "conflict": false } }
```

### Capabilities

```sh
curl -s -H 'Authorization: Bearer <gateway-token>' \
  http://localhost:8787/api/capabilities | jq .
# Expected: includes s3Snapshot capabilities if S3 mode
```

### noVNC access

Open in browser: `http://localhost:6901/vnc.html` (via port-forward)

### Streaming and pairing

Use the isolated harness's authenticated Computer panel and normal pairing
flow from Step 3. Expected evidence is a paired browser session, a rendered
XFCE desktop, continuing screen frames, and recovery after reconnect. The
gateway has no standalone pairing or screen-SSE route; do not treat one as a
substitute for the product workflow.

## Step 10: Cleanup

```sh
# Delete all Computer CRs (should already be deleted above)
kubectl delete computer -n omb-computer-fixture --all

# Delete the fixture kustomize resources
kubectl delete -n omb-computer-fixture deployment computer-controller
kubectl delete -n omb-computer-fixture rolebinding computer-controller
kubectl delete -n omb-computer-fixture role computer-controller
kubectl delete -n omb-computer-fixture sa computer-controller
kubectl delete -n omb-computer-fixture sa omb-computer-fixture-s3
kubectl delete computerclass -n omb-computer-fixture --all

# Delete the namespace (removes all remaining resources)
kubectl delete namespace omb-computer-fixture

helm uninstall omb-fixture -n omb-computer-fixture
# CRDs remain cluster-wide and require a separately reviewed removal decision.
# S3 bucket contents remain (caller must clean up if desired)
```

## Scope and constraints

- The fixture uses kustomize for the controller and Helm for an isolated
  singleton harness, both in `omb-computer-fixture`.
- CRDs are cluster-scoped and require a separate cluster-admin review gate.
  They are NOT included in the kustomization.
- The controller is deployed to `omb-computer-fixture`, not `mausbot-system`.
  Do not deploy the controller to `mausbot-system` for a different fixture
  namespace.
- The fixture does not mutate any production or shared resources. All S3
  bucket and prefix values are caller-provided via environment variables.
- No live cluster mutation is performed by this document. All commands are
  shown for later approved execution.