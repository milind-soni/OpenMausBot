# OpenMausBot Helm chart

A minimal Helm chart for deploying one OpenMausBot tenant on Kubernetes.

## Prerequisites

- Kubernetes >= 1.28
- Helm >= 3.14
- A PersistentVolume provisioner that supports `ReadWriteOnce`
- An Ingress controller (only when `ingress.enabled` is true)

## Quick start

```sh
helm template my-omb ./deploy/kubernetes \
  --set publicURL=https://maus.example.com

helm lint ./deploy/kubernetes \
  --set publicURL=https://maus.example.com

helm install my-omb ./deploy/kubernetes \
  --set publicURL=https://maus.example.com

helm install my-omb ./deploy/kubernetes \
  --set publicURL=https://maus.example.com \
  --set image.tag=0.1.190

helm install my-omb ./deploy/kubernetes \
  --set publicURL=https://maus.example.com \
  --set ingress.enabled=true \
  --set ingress.className=nginx \
  --set ingress.tls.secretName=omb-tls
```

## Configuration

| Parameter | Default | Description |
|-----------|---------|-------------|
| `image.repository` | `ghcr.io/milind-soni/openmausbot` | Server image repository |
| `image.tag` | `latest` | Server image tag. Pin to a release tag in production |
| `image.digest` | `""` | Server image digest (e.g. `sha256:abc...`). When set, takes precedence over `tag` and produces `repository@digest` |
| `image.pullPolicy` | `IfNotPresent` | Image pull policy |
| `publicURL` | `""` (required) | Public HTTPS origin for pairing links and webhook URLs. Must be an https:// URL without path, query string or fragment |
| `entraOidc.enabled` | `false` | Enable Microsoft Entra OIDC configuration and mounts in the harness |
| `entraOidc.issuer` | `""` | Exact issuer `https://login.microsoftonline.com/<tenant-id>/v2.0`; required when enabled and its tenant must match `tenantId` |
| `entraOidc.tenantId` | `""` | Entra tenant ID; required when enabled |
| `entraOidc.clientId` | `""` | Entra application (client) ID; required when enabled |
| `entraOidc.clientSecretName` | `""` | External Opaque Secret with exactly the client key and certificate keys; required when enabled |
| `emailOtp.enabled` | `true` | Email OTP setting; must be `false` when Entra OIDC is enabled |
| `personalLiteLLM.automationEnabled` | `false` | Allow only explicitly granted routine/webhook personal credential resolution offline |
| `wonderworkBroker.enabled` | `false` | Enable WonderWork broker environment in the harness |
| `wonderworkBroker.url` | `""` | WonderWork origin; required when enabled and must be exactly `http://wonderwork:8000` |
| `wonderworkBroker.serviceSecretName` | `""` | Existing Secret containing the MausBot service credential; required when enabled |
| `wonderworkBroker.serviceSecretKey` | `""` | Key in the existing service Secret; required when enabled |
| `projectWorkspaces.forgejo.origin` | `""` | Exact Forgejo HTTPS origin; required when Project workspaces are enabled |
| `projectWorkspaces.forgejo.serviceSecretName` | `""` | Existing Secret containing only the Forgejo repository-administration token; required when Project workspaces are enabled |
| `projectWorkspaces.forgejo.serviceSecretKey` | `""` | Key in the Forgejo administration Secret; required when Project workspaces are enabled |
| `projectWorkspaces.forgejo.workspaceClaimName` | `""` | Existing Project RWX claim mounted into the API and Computer Pods; required when Project workspaces are enabled |
| `turnsMaxRunning` | `5` | Numeric `OMB_TURNS_MAX_RUNNING`. A 4 GiB harness limit supports 5 concurrent turns |
| `storage.size` | `10Gi` | Size of the RWO PVC mounted at `/data` |
| `storage.className` | `""` | StorageClass name (empty = cluster default) |
| `resources.harness.requests.cpu` | `1` | Harness container CPU request |
| `resources.harness.requests.memory` | `2Gi` | Harness container memory request |
| `resources.harness.limits.cpu` | `4` | Harness container CPU limit |
| `resources.harness.limits.memory` | `4Gi` | Harness container memory limit |
| `resources.caddy.requests.cpu` | `50m` | Caddy container CPU request |
| `resources.caddy.requests.memory` | `64Mi` | Caddy container memory request |
| `resources.caddy.limits.cpu` | `200m` | Caddy container CPU limit |
| `resources.caddy.limits.memory` | `128Mi` | Caddy container memory limit |
| `ingress.enabled` | `false` | Enable TLS Ingress |
| `ingress.className` | `""` | Ingress class name (required when enabled) |
| `ingress.tls.enabled` | `true` | Configure Ingress TLS; disable when the shared load balancer terminates TLS |
| `ingress.tls.secretName` | `""` | TLS secret name (required when ingress.tls.enabled is true) |
| `commonLabels` | `{}` | Labels added to every rendered resource. Merged with the standard `openmausbot.labels` helper. Existing labels are preserved |
| `commonAnnotations` | `{}` | Annotations added to every rendered resource. Existing annotations are preserved. For Ingress, merged with `ingress.annotations`; ingress-specific values win |
| `ingress.annotations` | `{}` | Additional Ingress annotations. Merged with `commonAnnotations`; these values take precedence |
| `projectWorkspaces.enabled` | `false` | Enable Entra-authorized Project workspaces and fail-closed Computer admission; requires Entra OIDC and `computerProvider.enabled=true` |
| `computerProvider.enabled` | `false` | Enable the Kubernetes computer provider. When true, the harness gets RBAC permissions and environment variables for managing ComputerClass and Computer resources |
| `computerProvider.className` | `""` | Name of the ComputerClass to use (required when enabled) |
| `caddy.image.repository` | `caddy` | Caddy image repository |
| `caddy.image.tag` | `2.10.2` | Caddy image tag |
| `caddy.image.pullPolicy` | `IfNotPresent` | Caddy image pull policy |

## Microsoft Entra OIDC

Entra OIDC is disabled by default. Enabling it requires `issuer`, `tenantId`,
`clientId`, and `clientSecretName`, plus `emailOtp.enabled=false`. The issuer must be exactly
`https://login.microsoftonline.com/<tenant-id>/v2.0`, with the same tenant ID
as `entraOidc.tenantId`. `publicURL` remains the only callback origin and must
be HTTPS.

Create the authentication input as an external, versioned resource before
rendering or upgrading the release. The Opaque Secret named by
`clientSecretName` must contain `client-key.pem` and `client-cert.pem`. For example:

```sh
kubectl create secret generic openmausbot-entra-client-v1 \
  --from-file=client-key.pem=./client-key.pem \
  --from-file=client-cert.pem=./client-cert.pem
```

The chart mounts only those two keys into the harness, read-only, at
`/var/run/secrets/openmausbot/entra`. It does not create the Secret, mount it
into Caddy, accept inline PEM data, or read secret values through environment
variables.

The matching application slice, not this chart, owns authentication behavior
and its operational gates:

- Startup validation must reject missing or malformed client credentials before
  serving Entra sign-in.
- Application authorization uses validated ID-token roles. Each identity must
  have exactly one of `OpenMausBot.Admin` or `OpenMausBot.Member` and is
  identified by its `tid` and `oid` claims. The application does not use runtime
  Microsoft Graph lookups. Helm does not inspect or validate token roles.
- Sessions have a fixed eight-hour lifetime. The offline recovery path must be
  verified without relying on Entra availability.
- Rotate credentials with a new versioned Secret name, then update the chart
  value. Gate rollout on startup validation, certificate correctness, sign-in,
  and offline recovery.
- For rollback, restore the previous image digest and previous versioned Secret
  name together after checking credential compatibility. Do not mutate a mounted
  version in place as a substitute for rollback.

These checks are application and deployment gates; the chart only validates
Helm values and supplies the confirmed environment and file contract.

## WonderWork broker

WonderWork broker wiring is disabled by default. When enabled, `url`,
`serviceSecretName`, and `serviceSecretKey` are required, and `url` must be
exactly `http://wonderwork:8000`. The chart injects `WONDERWORK_INTERNAL_URL`
and `WONDERWORK_MAUSBOT_SERVICE_SECRET` into the harness. The latter uses
`valueFrom.secretKeyRef` to read the named key from the existing Secret; the
chart does not create a Secret or accept secret values. No WonderWork
environment is injected into Caddy.

Helm configures only the WonderWork origin and service credential. The
application owns the broker call path `/internal/mausbot/litellm-key`,
credential resolution, and resolver behavior; enabling these values does not
implement or change that application slice.

## Kubernetes computer provider

When `computerProvider.enabled` is `true`, the chart injects:

- A namespaced `ServiceAccount`, `Role`, and `RoleBinding` with scoped
  permissions for `mausbot.io` resources only.
- Environment variables `OMB_COMPUTER_PROVIDER=kubernetes`,
  `OMB_COMPUTER_NAMESPACE=<release namespace>`, and
  `OMB_COMPUTER_CLASS=<className>`.
- `serviceAccountName` on the Deployment and
  `automountServiceAccountToken: true`.

See [docs/kubernetes-computers.md](../../docs/kubernetes-computers.md) for
prerequisites, a ComputerClass example, and operational guidance.

## Image pinning

Pin `image.tag` to a specific release (e.g. `0.1.190`) in production. The
`latest` tag is rebuilt on every push to main and is not stable across
deployments.

For digest pinning, set `image.digest`:

```sh
helm install my-omb ./deploy/kubernetes \
  --set publicURL=https://maus.example.com \
  --set image.digest=sha256:4aaec35899721703b5587c1e6737fb4b8d096ca3e5e3c97d0bd23e918803d980
```

When `image.digest` is set, the rendered image reference uses
`repository@digest` instead of `repository:tag`.

## DNS and TLS Ingress

1. Point your domain's A/AAAA record to the cluster's Ingress controller
   external address.
2. Enable the Ingress:
   ```sh
   helm install my-omb ./deploy/kubernetes \
     --set publicURL=https://maus.example.com \
     --set ingress.enabled=true \
     --set ingress.className=nginx \
     --set ingress.tls.secretName=omb-tls
   ```
3. For automated TLS certificates, add cert-manager annotations:
   ```sh
   helm install my-omb ./deploy/kubernetes \
     --set publicURL=https://maus.example.com \
     --set ingress.enabled=true \
     --set ingress.className=nginx \
     --set ingress.tls.secretName=omb-tls \
     --set ingress.annotations.cert-manager\.io/cluster-issuer=letsencrypt-prod
   ```

The Ingress host is derived from `publicURL`. TLS is configured by default;
set `ingress.tls.enabled=false` when the shared load balancer terminates TLS.

### Example: mausbot.mxmfarm.dev

```sh
helm install mausbot ./deploy/kubernetes \
  --set publicURL=https://mausbot.mxmfarm.dev \
  --set ingress.enabled=true \
  --set ingress.className=nginx-system-team-internal-dev \
  --set ingress.tls.enabled=false \
  --set ingress.annotations.external-dns\.alpha\.kubernetes\.io/hostname=mausbot.mxmfarm.dev \
  --set ingress.annotations."nginx.ingress.kubernetes.io/ssl-redirect"=true \
  --set ingress.annotations."nginx.ingress.kubernetes.io/proxy-buffering"=off \
  --set ingress.annotations."nginx.ingress.kubernetes.io/proxy-read-timeout"=3600 \
  --set ingress.annotations."nginx.ingress.kubernetes.io/proxy-send-timeout"=3600
```

This configures:
- Ingress class `nginx-system-team-internal-dev`
- `external-dns` annotation for automatic DNS record management
- Force SSL redirect (HTTP to HTTPS)
- Proxy buffering disabled for streaming compatibility
- Read and send timeouts set to 3600 seconds (1 hour) for long-lived connections

## Pairing

After the pod is running, obtain a pairing link:

```sh
kubectl exec deploy/my-omb-openmausbot -c harness -- openmausbot pair
```

This prints a link like `https://maus.example.com/pair#code=...`. Paste it
into the MausBot desktop app under **+ -> Connect to another computer**.

## Single-writer / no scaling

This chart deploys exactly one replica with a `Recreate` update strategy and
an RWO PVC. Do not increase `replicas` — multiple pods would contend for the
same volume. For multiple tenants, install separate releases; each release
gets its own PVC.

## Resource sizing and the numeric turn cap

The server reads cgroup limits to decide how many turns run concurrently. On
Kubernetes, `podPidsLimit` is set above the container and is not directly
readable. The chart sets `turnsMaxRunning` to 5 by default, matching the
4 GiB harness memory limit. See the
[self-hosting docs](../../docs/self-hosting.md#how-many-processes-and-how-much-memory)
for process and memory budgeting per concurrent bot.

## Upgrade and rollback

```sh
helm upgrade my-omb ./deploy/kubernetes -f my-values.yaml
helm rollback my-omb 0
```

The `Recreate` strategy terminates the old pod before the new one starts. The
PVC and its data survive the upgrade.

## Backup and restore

OpenMausBot supports encrypted full-workspace export and import through the
application UI (Settings -> Import & export). This is the supported backup
path:

- **Export**: produces an encrypted `.ombbackup` file containing conversations,
  profiles, memories, reviewed skills, attachments, and non-secret settings.
- **Import**: replacement restore — the existing workspace is replaced. A
  safety copy of the previous workspace is retained under
  `.backups/safety-<restore-id>/data` on the PVC.
- **Credentials and connections** are excluded from the backup. Reconnect
  providers after restore.
- **Restart required**: after import, the server must restart to finish
  recovery. On Kubernetes, `kubectl rollout restart deploy/my-omb-openmausbot`
  triggers this.
- **Single-writer precaution**: do not use the workspace during export or
  import. Stop external editors and managed desktops before exporting.

### Isolated restore verification

The repository includes a workspace-backup verification workflow that runs
against two isolated fixture servers (no live data):

```sh
node --experimental-strip-types scripts/verify-workspace-backup.ts
```

This is documented in
[docs/verification/workspace-backups.md](../../docs/verification/workspace-backups.md).
Do not run it against a live cluster or production data.

## Static verification

```sh
helm lint ./deploy/kubernetes --set publicURL=https://maus.example.com

node deploy/kubernetes/verify.mjs
```

The `verify.mjs` script runs `helm lint` and `helm template`, then parses the
rendered YAML to assert structural invariants. It requires no cluster and no
root `package.json` changes.

## Unverified runtime behaviour

The following are not covered by static verification and must be validated
against a real cluster:

- Chat and pairing flow end-to-end
- Real engine turns (AI provider calls)
- SSE event stream delivery through Caddy and Ingress
- Routine execution and webhook delivery
- Server restart recovery after workspace restore
- PersistentVolume and StorageClass compatibility
- Ingress controller compatibility (class, annotations, TLS termination)
- Process limit behaviour and `OMB_TURNS_MAX_RUNNING` interaction with
  cgroup limits