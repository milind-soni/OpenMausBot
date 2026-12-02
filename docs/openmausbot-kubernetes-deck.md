---
marp: true
theme: default
paginate: true
title: OpenMausBot on Kubernetes
description: Product introduction, Kubernetes implementation, and production-bound stateless architecture
---

# OpenMausBot on Kubernetes

## From local-first agents to a production-bound cloud platform

**Implementation overview and target architecture**

[https://mausbot.com/](https://mausbot.com/)

---

# What is OpenMausBot?

OpenMausBot is a local-first chat application for running a team of AI agents.

- Bots combine models, instructions, tools, memory, and conversation state.
- Agents can use browsers and full desktop computers.
- Delegation, approvals, routines, connectors, and recovery are built into the product.
- Web, desktop, and phone clients share the same workspace.

**Official site:** [mausbot.com](https://mausbot.com/)

---

# The architectural starting point

OpenMausBot already has a strong control plane:

- Typed HTTP commands and durable SSE event delivery.
- Assignment trees for chat turns and bot-to-bot delegation.
- Approval inheritance, cancellation, and restart reconciliation.
- Provider-specific engine sessions and resume cursors.
- Computer providers for local containers, hosted sandboxes, VPSs, and physical desktops.

The Kubernetes port preserves this behavior rather than rewriting the product.

---

# Guiding decision: hybrid, not rewrite

## Keep

- Harness and assignment runtime.
- Bot configuration and conversation behavior.
- Leases, affinity, approvals, and idle policy.
- Existing Docker/Podman provider as the default.

## Add

- Kubernetes-native computer resources.
- Controller-managed desktop Pods and Services.
- Authenticated network transport for computer operations.
- A path toward PostgreSQL, S3, and replaceable Pods.

---

# Implemented Kubernetes vertical slice

```text
Browser / Electron / phone
          |
       Ingress
          |
+---------v-----------------------------+
| OpenMausBot harness — one replica    |
| HTTP + SSE, bots, assignments        |
| approvals, routines, provider drivers|
+---------+-----------------------------+
          | Computer custom resources
          v
+-------------------+       owns       +----------------------+
| computer-controller| --------------> | Pod + ClusterIP      |
| namespaced RBAC    |                 | Service + workspace  |
+--------------------+                 +----------+-----------+
                                                    |
                                      authenticated gateway API
                                                    |
                                         XFCE + Cua + browser
```

---

# Kubernetes API and controller

Two namespaced custom resources:

### `ComputerClass`

Reusable infrastructure policy:

- Desktop image.
- CPU and memory requests/limits.
- Optional runtime class.
- Workspace persistence policy.

### `Computer`

One per-bot desktop:

- Class and bot owner reference.
- `Running`, `Stopped`, or `Deleted` desired state.
- Compact lifecycle status and endpoint.
- Controller-owned Pod, Service, and workspace resources.

The harness owns assignment policy; the controller owns infrastructure.

---

# Authenticated computer gateway

Each desktop image runs a small protocol-v1 gateway:

- Bounded command execution with timeouts and output limits.
- Cua MCP over authenticated streamable HTTP.
- PNG/JPEG screenshots.
- Confined file upload and download.
- Health and capability reporting.

No Kubernetes `pods/exec` transport and no container-runtime socket.

The noVNC stream remains behind the existing authenticated harness proxy.

---

# Security boundaries

- Harness permissions are limited to Computer custom resources.
- The controller owns Pods, Services, PVCs, and NetworkPolicies.
- Desktop Pods receive no Kubernetes service-account token.
- Raw gateway tokens stay in the harness credential store.
- CRs and desktop Pods receive only SHA-256 token fingerprints.
- Desktop Services are ClusterIP—not NodePort or LoadBalancer.
- Browser credentials are never forwarded to desktop upstreams.

---

# What the first implementation proves in code

- Baseline single-replica Helm deployment.
- `ComputerClass` and `Computer` reconciliation.
- Start, stop, recreate, delete, and workspace-retention behavior.
- Authenticated gateway operations.
- Per-bot Kubernetes provider behind existing Local VM call points.
- Managed noVNC connectivity.
- Optional namespaced RBAC and operator documentation.

**Status:** implementation and focused verification are complete; real-cluster and XFCE/Cua runtime qualification is still required.

---

# Production decision: PostgreSQL-backed singleton

The next control-plane step is Aurora PostgreSQL while retaining one runtime owner.

### Why PostgreSQL now?

- Avoid a later SQLite-to-PostgreSQL production migration.
- Use managed durability, backup, monitoring, and vertical scaling.
- Prepare the schema for future leased work claiming and distributed execution.

### What stays the same?

- One harness replica initially.
- Existing assignment and scheduler ownership.
- Vertical scaling before horizontal control-plane scaling.

PostgreSQL alone does not enable multiple writers; distributed ownership comes later.

---

# Target: replaceable, stateless Pods

```text
PostgreSQL                    S3
control-plane state           artifacts + workspace snapshots
      |                              |
      +--------------+---------------+
                     |
          +----------v-----------+
          | Replaceable harness  |
          | ephemeral local only |
          +----------+-----------+
                     |
          +----------v-----------+
          | Desktop Pods         |
          | emptyDir workspaces  |
          +----------------------+

WonderWork credential vault: credentials and gateway tokens
IAM-to-ServiceAccount: scoped S3 access without static AWS keys
```

Durable state moves to managed services; local disks become caches.

---

# Why avoid per-bot EBS volumes?

Example: **10 users × 10 bots = 100 computers**

A PVC-per-computer design could mean:

- 100 desktop Pods at peak.
- 100 retained PVCs after creation.
- 2 TiB provisioned at 20 GiB per computer—even when idle.

The target design uses ephemeral desktop storage and S3 snapshots instead.

Optional persistent volumes remain available for workloads that genuinely need them.

---

# Workspace recovery model

1. Restore a computer's workspace snapshot from S3 to `emptyDir`.
2. Run engines, browsers, and tools on local POSIX storage.
3. Synchronize changes periodically and during orderly shutdown.
4. Detect conflicting writers and retain S3 versions.
5. Start a fresh Pod without a PVC and restore the workspace.

Git remains appropriate for committed source code—not browser profiles, credentials, or live runtime state.

---

# Delivery roadmap

### Completed in code

- Kubernetes baseline.
- Computer CRDs and controller.
- Gateway and desktop image.
- Per-bot harness provider.

### Next

- Real-cluster vertical-slice qualification.
- PostgreSQL-backed singleton.
- S3 workspace/artifact persistence.
- WonderWork credential-vault integration.
- Stateless harness and desktop recovery test.

### Later, only when needed

- Leased work claiming and scheduler ownership.
- Distributed SSE fan-out.
- Multiple harness/executor replicas.
- Namespace-per-tenant scale-out.

---

# Production-bound validation gates

- Chat, real engine turns, routines, and reconnecting SSE.
- Computer create/start/stop/recreate/delete.
- Workspace survival across complete Pod loss without a PVC.
- MCP actions, screenshots, command timeouts, and noVNC.
- Backup, restore, rollback, and restart recovery.
- Credential and cross-tenant isolation.
- Cost and performance at the 100-computer scenario.

**Principle:** durable state in managed services; every application Pod replaceable.
