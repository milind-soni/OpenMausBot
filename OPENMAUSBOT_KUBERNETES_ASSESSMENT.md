# OpenMausBot on Kubernetes: architecture and feasibility assessment

Analyzed repository: `https://github.com/milind-soni/OpenMausBot.git`  
Analyzed commit: `3ed8c1b0c18e33153ac2a5141da239c0bbf3295b`  
Method: static code/documentation review by five parallel analysis tracks. No cluster deployment or runtime compatibility test was performed.

## 1. Executive decision

A Kubernetes-native OpenMausBot is feasible, including a controller and CRDs. The lowest-risk route is **not** a rewrite and not an immediate decomposition into one pod per bot or message.

Recommended route:

1. Run the existing harness as a single-replica, single-writer workload with persistent storage.
2. Add a Kubernetes `Computer` provider and controller. Replace Docker/Podman container lifecycle with Kubernetes-managed desktop pods, services, and PVCs.
3. Keep agent execution inside the harness initially. Extract it only behind the existing driver/runtime contracts after the computer provider works.
4. Introduce shared database/event infrastructure only when multiple harness or executor replicas actually require it.

The first genuinely Kubernetes-native increment is therefore:

```text
Existing harness (1 replica)
  + Computer / ComputerClass CRDs
  + computer-controller
  + one desktop Pod per shared, per-bot, or pooled computer
  + one workspace PVC per durable computer
```

This delivers useful isolation, scheduling, lifecycle management, and scale-to-zero without rewriting the most subtle part of the product: assignments, delegation, approvals, recovery, and provider-specific session handling.

### Feasibility summary

| Goal | Feasibility | Main qualification |
|---|---|---|
| Existing server on Kubernetes | High | Explicitly covered by `docs/self-hosting.md`; single replica and `/data` PVC |
| Kubernetes-managed Linux computers | High/medium | Replace Docker CLI and `docker exec` with a controller plus an authenticated pod transport |
| Agent execution in separate pods | Medium | Requires a network execution boundary, session/workspace handling, approval transport, and credential brokering |
| Full cloud-native rewrite | Technically feasible, high risk | Large behavioral surface and extensive recovery/approval edge cases |
| macOS/Windows host control as pods | Not applicable | Host CUA remains an external desktop connector |
| Strong hostile multi-tenancy | Feasible with additional infrastructure | Sandboxed runtime, strict egress, credential isolation, tenant namespaces/node pools; not provided by a basic manifest |

## 2. How OpenMausBot works today

### 2.1 Control plane and UI

The React/Electron client sends typed HTTP commands and consumes a canonical SSE stream. The harness owns the provider registry, agent processes, permission broker, bots, threads, routines, webhooks, connectors, and computer lifecycle.

Primary evidence:

- `README.md`, “How it works”
- `server/index.ts`
- `server/contracts.ts`
- `server/sse-fanout.ts`
- `src/lib/live-events.ts`

SSE has durable event IDs and reconnect/replay behavior through `Last-Event-ID`; screen frames may be dropped under backpressure, durable events may not. This is useful and should not be replaced with a broker merely because the deployment moves to Kubernetes.

### 2.2 A bot is configuration, not a permanent process

A bot combines a model/engine, instructions, tools, memory, conversation state, approval level, and optionally a computer. There is no existing one-process-per-bot invariant.

Drivers implement `ProviderInstance`/`ProviderAdapter` in `server/contracts.ts`. `SendTurnInput` already contains important distributed-execution ingredients:

- `threadId`, `botId`, prompt and transcript data;
- `resumeCursor` and `sessionReset` for provider-native continuation;
- approval mode and current-level callback;
- working directory and attachments;
- stdio/remote MCP integration descriptors;
- engine admission and recovery information.

Some CLI engines remain warm after a turn. For example, `server/drivers/claude.ts` keeps per-thread sessions and arms idle close timers. Consequently, a remote executor can resume many sessions through cursors, but naïvely starting a fresh pod for every message would lose warm-process performance and some provider-specific behavior.

### 2.3 Assignment runtime

`server/runtime/types.ts` defines `Assignment`, a durable tree node for chat turns and bot-to-bot delegation. States include:

```text
queued -> running -> completed | failed | cancelled
                  -> waiting -> resume -> running
                  -> needs_input -> running
```

`TurnRunner` is the principal host boundary: validation, admission, running a turn, parking, reporting, change notification, names, and optional outward-action/away queries.

`server/runtime/store.ts` persists assignments, an append-only assignment event log, and inbox entries in `runtime.db` using SQLite transactions. `docs/runtime-contract.md` defines restart reconciliation, budgets, deduplication, cancellation, approval inheritance, and outward-action handling.

This runtime is the hardest and least desirable component to rewrite. It can remain a singleton while computers—and later turn executors—scale independently.

### 2.4 Persistence

The server is deliberately local-first and single-writer:

- `messages.db`: conversations and activity;
- `runtime.db`: assignments, events, inbox;
- additional SQLite stores such as burst state;
- `bots.json`, `groups.json`, routines, sessions, webhooks, and configuration files;
- bot/thread workspaces, attachments, engine homes, browser profiles, and desktop workspaces on disk.

`server/data-dir-lease.ts` and the Electron lease implementation prevent concurrent owners of a data directory. This is a deliberate correctness boundary, not a limitation to work around with multiple replicas and a shared volume.

### 2.5 Computer providers

The system has several distinct provider types:

| Provider | Current implementation | Kubernetes interpretation |
|---|---|---|
| Local VM | Docker/Podman/Apple Container, XFCE + Cua Driver | Best candidate for a new Kubernetes provider |
| Boat | External sandbox API | Retain as an external provider |
| VPS | Docker-over-SSH | Retain as an external provider |
| Host CUA | Native driver on a person’s desktop | Remains an external connector, not a pod |
| Built-in browser | Browser process beside the harness | Can move into a browser/computer pod later |
| Cloud browser | External Boat sandbox | Retain as an external provider |

`server/container-computer.ts` currently owns:

- image preparation from a pinned Cua XFCE base;
- `run`, `start`, `stop`, and `remove` lifecycle;
- shared, per-bot, and pooled targets;
- durable workspace bind mounts;
- `docker exec` command execution;
- Cua MCP bridge creation;
- screenshots and noVNC connectivity;
- resource and hardening arguments.

The existing defaults are 2 CPUs, 4 GiB memory, a 512 MiB shared-memory area, and a 4096-PID desktop limit. These are starting points for Kubernetes resource requests/limits, not guaranteed requirements for every workload.

### 2.6 Existing isolation

`docs/bot-box.md` and `server/bot-box/` describe bubblewrap mount/PID/network namespaces, environment allow-listing, seccomp, egress and harness gates, sign-in masking, and a credential broker.

Two details matter for planning:

1. Bot Box is on by default for Cloud homes, not ordinary self-hosted installations.
2. Local VM and Bot Box currently conflict: the box does not expose the host Docker socket, and Local VM work fails early when boxed.

A Kubernetes design should move untrusted execution out of the harness pod rather than reproduce nested bubblewrap with broad privileges.

## 3. Recommended target architecture

```text
Browser / Electron / phone
          |
       Ingress
          |
+---------v--------------------------------+
| OpenMausBot harness, 1 replica initially |
| HTTP + SSE, bots, threads, assignments   |
| approvals, routines, provider drivers    |
| existing /data PVC                       |
+---------+--------------------------------+
          | reconcile Computer CRs only
          v
+-------------------+       owns       +---------------------------+
| computer-controller| --------------> | Pod + PVC + Service       |
| namespaced RBAC    |                 | NetworkPolicy per desktop |
+--------------------+                 +------------+--------------+
                                                    |
                              authenticated MCP/exec/screenshot/file API
                                                    |
                                          XFCE + Cua + browser
```

Later, optionally:

```text
Harness/runtime singleton
          | creates AgentRun
          v
  agent-run-controller
          | starts executor for an active thread or batch run
          v
     agent executor Pod ----> Computer endpoint
          |
          +----> events/results through a durable API/store
```

### Important ownership rules

- The harness does not receive broad permission to create pods, read secrets, or use Kubernetes `exec`.
- It manages only namespaced custom resources, or calls a narrow provider API.
- The controller owns Pods, Services, PVCs, and NetworkPolicies.
- The agent never receives a Kubernetes service-account token.
- Each domain has one source of truth. During the hybrid phase, existing bot configuration remains in the harness; only computer desired state moves to CRDs.
- CRD status contains compact lifecycle information, not transcripts, tool events, screenshots, secrets, or a high-frequency event history.

## 4. CRD design

Start with two computer resources. Add agent resources only when their controller behavior exists.

### 4.1 `ComputerClass`

Reusable infrastructure policy:

```yaml
apiVersion: mausbot.io/v1alpha1
kind: ComputerClass
metadata:
  name: linux-desktop-standard
spec:
  image: registry.example/mausbot/cua-desktop@sha256:...
  resources:
    requests: { cpu: "1", memory: 2Gi }
    limits:   { cpu: "2", memory: 4Gi }
  runtimeClassName: gvisor       # or kata, after compatibility testing
  persistence:
    storageClassName: standard
    size: 20Gi
  idleTimeout: 15m
  networkPolicyRef: desktop-egress
```

### 4.2 `Computer`

One actual shared, per-bot, or pooled desktop:

```yaml
apiVersion: mausbot.io/v1alpha1
kind: Computer
metadata:
  name: bot-7f3a-desktop
spec:
  classRef: linux-desktop-standard
  owner:
    kind: bot
    id: bot-7f3a
  desiredState: Running           # Running | Stopped | Deleted
  persistence:
    claimName: computer-bot-7f3a
status:
  phase: Ready                    # Pending | Ready | Stopped | Failed | Terminating
  observedGeneration: 4
  podName: computer-bot-7f3a-x8k2m
  endpoint: computer-bot-7f3a.mausbot.svc.cluster.local
  conditions: []
```

The controller can directly manage a Pod. A Deployment scaled between zero and one is possible but adds little: this is a named, stateful appliance with explicit stop/start semantics, not a replicated service. Deleting the Pod while retaining the PVC is a clear stop operation; reconciliation recreates it on demand.

### 4.3 Later `Agent`

Declarative bot configuration: model/engine reference, instructions references, tool policy, computer reference, workspace/memory policy, and concurrency. It should not automatically create a pod.

### 4.4 Later `AgentRun`

A durable execution request linked to the existing assignment ID and thread. It represents a complete turn or batch of work, including multiple model/tool steps—not every incoming message.

Status should contain phase, attempt, executor reference, compact result reference, and terminal outcome. Full events belong in the existing event/transcript store or a database.

### 4.5 Later `Workspace` and `Trigger`

- `Workspace`: useful when provisioning namespace-per-tenant installations, quotas, ingress, and storage.
- `Trigger`: desired schedule/webhook configuration. A scheduler should create idempotent runs using an occurrence/delivery key. Do not create a CronJob per routine: the current scheduler has interval alignment, overlap policy, recovery, and wake behavior that CronJob does not express.

## 5. Agent and computer pod granularity

### Agents

There are three valid stages:

1. **Initial:** no agent pods. The existing harness spawns and reuses engine processes as it does today.
2. **Interactive distributed execution:** one executor per active conversation/thread, with an idle TTL. This preserves warm CLI sessions and avoids startup latency on every message.
3. **Batch/background execution:** one executor per `AgentRun` or turn, using provider resume cursors and durable workspace state.

A pod per message is not recommended. A turn already includes multiple model/tool steps, and messages should be coalesced by conversation admission rules. The choice between active-thread and per-turn executors should be benchmarked after extraction; it is not a prerequisite for the computer port.

### Computers

Use one computer pod per existing computer identity:

- shared desktop: one pod;
- per-bot desktop: one pod per bot;
- pooled desktop: one pod per pool seat, leased to a thread.

Computers outlive individual turns and remain warm through an idle timeout. Durable workspace and browser state belong on a per-computer PVC. Ephemeral computers can use `emptyDir` when disposable behavior is explicitly desired.

## 6. Kubernetes computer provider: required implementation work

The port is more than translating `docker run` into a Pod manifest.

### Lifecycle adapter

Implement the existing shared/per-bot/pool semantics currently backed by:

- `containerComputerAction`;
- `containerComputerStatus`;
- `localVmTargetForThread` and lease/seat logic in `server/index.ts`;
- idle shutdown and recovery paths.

Keep lease and affinity decisions in the harness initially. The controller reconciles infrastructure; it should not gain a second, conflicting assignment policy.

### Execution and MCP transport

Current code uses `docker exec` and a stdio MCP bridge. Do not replace this with Kubernetes API `pods/exec` from every agent.

Instead, run a small computer gateway in the desktop pod that provides authenticated, authorized:

- command execution with timeout and output limits;
- Cua MCP over WebSocket/HTTP or a stdio adapter beside the engine;
- screenshots;
- file upload/download;
- health and capability reporting.

Use short-lived, per-turn or per-computer credentials. The gateway must expose only the required operations, not arbitrary pod or node administration.

### Desktop access

Use a ClusterIP Service. Proxy noVNC/WebSocket traffic through the existing authenticated harness/UI path. Do not expose VNC through NodePort, LoadBalancer, or an unauthenticated Ingress.

### Images and storage

- Build the managed Cua image in CI and reference it by digest; do not build images on each desktop node.
- Mount only the computer’s workspace, not the harness `/data` PVC.
- Preserve the existing distinction between durable workspace/browser profiles and disposable container system files.
- Use RWO storage where possible. Do not place a single-writer SQLite installation on a shared RWX volume to simulate HA.

## 7. Security assessment

### 7.1 Threat model

Assume prompts, web content, repositories, MCP responses, generated code, and tool arguments can be hostile. The main risks are:

- reading harness databases, other bots’ files, or provider credentials;
- reaching cluster services, metadata endpoints, or internal control planes;
- data exfiltration through allowed public egress;
- destructive outward actions and replay after a crash;
- container escape and cross-tenant access;
- exposing an interactive desktop or CDP endpoint;
- malicious or vulnerable engine/MCP/image dependencies.

### 7.2 Pod isolation

For a single trusted user, a hardened runc pod may be an acceptable MVP. For hostile or multi-tenant execution, use a sandboxed `RuntimeClass` such as gVisor or Kata after validating XFCE, Cua, Chrome, and MCP compatibility.

Do not grant `CAP_SYS_ADMIN` or mount the container runtime socket to make nested bubblewrap work. That weakens the boundary the design is meant to create. Prefer pod-level isolation and remove the need for nested sandboxing.

Apply where compatible:

- non-root user and `allowPrivilegeEscalation: false`;
- all capabilities dropped, adding back only demonstrated desktop requirements;
- `RuntimeDefault` or a narrower seccomp profile;
- read-only root filesystem with explicit writable volumes;
- no hostPath, host networking, host PID/IPC, or privileged mode;
- resource limits and process-count controls;
- `automountServiceAccountToken: false` for execution and desktop pods.

The current desktop image uses capabilities and runtime behavior that may not pass the Restricted Pod Security Standard unchanged. Treat this as a compatibility test, not a reason to run privileged.

### 7.3 Network

Use both layers:

1. default-deny NetworkPolicies for ingress and egress;
2. an egress proxy for DNS-aware HTTP policy, redirect handling, private-address blocking, and audit.

NetworkPolicy alone cannot enforce domain names or HTTP destinations. Allow execution pods to reach only DNS, the designated egress proxy, and explicitly required harness/computer endpoints. Block cloud metadata and cluster/internal services by default.

### 7.4 Credentials

Keep real provider and connector credentials in the control plane or a dedicated broker. Execution receives short-lived, narrowly scoped tokens and fixed upstream URLs.

The existing broker is a useful model, but `docs/bot-box.md` explicitly lists providers whose keys remain unbrokered and subscription-login exposure. A production Kubernetes port should close rather than inherit those gaps.

Kubernetes Secrets are control-plane inputs, not a reason to mount every secret into every execution pod. Avoid secrets in CRD specs, status, logs, command lines, and environment dumps.

### 7.5 Multi-tenancy

For meaningful tenant isolation:

- namespace per tenant;
- separate harness and data PVC per tenant;
- separate computer service accounts and NetworkPolicies;
- tenant quotas and priority policies;
- sandboxed execution nodes, with dedicated node pools or clusters for stronger requirements.

The existing Team Cloud audience rules are application-level authorization, not a substitute for kernel, network, and storage isolation between mutually distrustful customers.

## 8. Reliability, state, and operations

### Initial availability model

Run the harness as one replica with a Recreate-style rollout and an RWO PVC. This is crash recovery, not HA. A PodDisruptionBudget does not make a single-writer application highly available.

The existing runtime already reconciles interrupted work. Preserve its rule that a cut turn with a known outward action is not blindly rerun. Kubernetes retries and controller reconciliation must not bypass that policy.

Exactly-once external side effects are not guaranteed. Use provider idempotency keys, durable delivery IDs, and outward-action receipts wherever possible.

### Data and events

Do not move to PostgreSQL or NATS solely for the computer provider. The existing singleton can keep SQLite/JSON, SSE, and file-backed workspaces.

Introduce PostgreSQL when implementing multiple API/executor replicas or concurrent runtime ownership. Introduce NATS/Redis/another event transport only when event fan-out across processes is required. At that point:

- use compare-and-swap/versioned assignment transitions;
- use queue leasing such as PostgreSQL `SKIP LOCKED` or an equivalent;
- elect one scheduler/runtime owner or partition ownership explicitly;
- retain durable event IDs for SSE replay.

### Backup and upgrade

- Use the repository’s SQLite-aware backup approach rather than copying live database/WAL files independently.
- Snapshot desktop/workspace PVCs and retain them after accidental deletion.
- Test restore, not just backup creation.
- Roll the controller independently from desktop images.
- Let existing runs finish on old executor images when executor extraction arrives.
- Migrate CRDs with explicit schema versions and conversion strategy.

### Observability and capacity

Existing health and diagnostics endpoints are useful for probes and capacity reporting. Add controller metrics for reconcile failures, pending computers, startup duration, idle reclamation, and claim wait time.

The self-hosting guide’s approximate server budgets are useful for initial sizing: about 1 GB for the server, 700 MB per working engine, and 400 MB per open browser, with significant PID/thread usage. Set `OMB_TURNS_MAX_RUNNING` explicitly because kubelet pod PID limits are not directly visible through the same container cgroup interface.

Cost controls should include idle computer shutdown, workspace quotas, warm-pool caps, node autoscaling, and separate node groups for desktop workloads.

## 9. Migration strategies

### A. Lift and run

Deploy the published image, one PVC, Service/Ingress, and probes.

- Value: fastest baseline and compatibility check.
- Limitation: no native computer orchestration, no horizontal scaling, no stronger isolation by itself.

### B. Hybrid/strangler — recommended

Keep the runtime and product behavior; replace providers behind narrow boundaries.

- Value: useful Kubernetes capability at each step, limited blast radius, existing tests remain relevant.
- Cost: temporary two-world integration and a new computer transport.
- Main risk: creating two sources of truth for bot or computer ownership; avoid this explicitly.

### C. Cloud-native rewrite

Build new controllers, executors, storage, API, and UI using the old implementation as a specification.

- Reasonable only if multi-tenant HA and distributed execution are immediate hard requirements and feature parity is not.
- Highest risk: assignment recovery, approval inheritance, provider sessions, connectors, routines, and numerous edge cases are the product’s core value.
- Do not estimate parity from file count alone; validate against the existing runtime and end-to-end test suites.

## 10. Phased implementation plan

### Phase 0 — Baseline Kubernetes deployment

- Helm/Kustomize deployment of the existing image.
- One harness replica, `/data` PVC, health probes, TLS ingress or socket-sharing edge sidecar.
- Explicit remote-auth configuration; never accidentally expose owner-trusted loopback through a proxy.
- Resource limits, `OMB_TURNS_MAX_RUNNING`, backups, and restore test.

**Exit gate:** chat, a real engine turn, reconnecting SSE, routines, and restart recovery pass against an isolated fixture.

### Phase 1 — Kubernetes Computer MVP

- `ComputerClass` and `Computer` CRDs plus namespaced controller.
- Per-bot computers first; shared/pool modes after the basic lifecycle is stable.
- Prebuilt desktop image, Pod/PVC/ClusterIP Service reconciliation.
- Authenticated computer gateway for exec/Cua/screenshots/files.
- Harness provider implementing the existing Local VM call points.
- Authenticated noVNC proxy and idle shutdown.

**Exit gate:** create/start/stop/recreate/delete, workspace persistence, screenshots, command timeouts, MCP actions, and desktop viewing work without Docker socket access.

### Phase 2 — Production hardening

- Sandboxed runtime validation, default-deny networking, egress broker, credential broker.
- Per-computer workspaces and no Kubernetes tokens in execution pods.
- Image digest/signing/SBOM, audit export, backup/restore, resource quotas.
- Shared and pooled computer modes, warm pool only if startup measurements justify it.

**Exit gate:** hostile-fixture tests cannot read harness data, reach metadata/internal services, use another computer, or retrieve raw provider credentials.

### Phase 3 — Optional agent executor extraction

- Define a network version of the driver/turn execution boundary.
- Preserve approvals, cancellation, progress, resume cursors, attachments, MCP, and engine admission.
- Add `AgentRun` and executor controller.
- Start with background/batch runs; add active-thread executors for interactive workloads if beneficial.
- Move state to shared infrastructure only as required by the new ownership model.

**Exit gate:** existing runtime scenarios and live engine tests have equivalent outcomes, including restart after outward actions and mid-turn cancellation.

### Phase 4 — Scale-out control plane

Only when required:

- PostgreSQL-backed registry/messages/runtime;
- leased scheduler and runtime ownership;
- distributed event fan-out;
- stateless API/SSE gateways;
- namespace-per-tenant provisioning and workspace quotas.

## 11. Relative effort and principal risks

| Work item | Relative effort | Main risk |
|---|---|---|
| Baseline manifests | Small | Auth/proxy misconfiguration and storage assumptions |
| Computer CRDs/controller | Medium | Lifecycle drift and orphaned resources |
| Computer gateway transport | Medium/high | MCP, exec, screenshot, file, and noVNC behavioral parity |
| Desktop sandbox compatibility | Medium/high | Chrome/Cua behavior under gVisor/Kata and restricted security contexts |
| Agent executor extraction | High | Warm sessions, stdio integrations, approvals, cancellation, workspace state |
| Distributed runtime/storage | High/very high | Duplicate execution and outward-action replay |
| Full feature-parity rewrite | Very high | Long migration with subtle behavioral regressions |

The largest unknown requiring an early proof of concept is not the CRD controller. It is whether the pinned Cua XFCE/Chrome stack and the required MCP/exec transport behave correctly under the selected Kubernetes runtime and security policy.

## 12. Final recommendation

Proceed with the hybrid implementation. Build a vertical slice consisting of:

1. the existing harness on Kubernetes;
2. `ComputerClass` and `Computer`;
3. one per-bot desktop pod with a durable workspace;
4. an authenticated computer gateway replacing Docker exec/stdio;
5. secure screenshot and noVNC access;
6. idle stop and restart recovery.

That slice proves the core Kubernetes value with limited changes. It also creates the execution boundary needed later if agent pods become worthwhile. Defer agent-per-pod decomposition, PostgreSQL, NATS, and a rewrite until measurements or hard multi-tenancy requirements justify them.

## Licensing note

The repository is Apache 2.0 except `enterprise/`, which has a separate source-available license. A from-scratch or derivative implementation should keep that boundary explicit and review third-party Cua/browser notices as well.
