// Loaded only by group-local-vm.e2e.test.ts via --import. Replace the container
// boundary, preserving the real server, lease code, MCP config and fake driver.
import { registerHooks } from 'node:module';
const state = process.env.OMB_TEST_VM_STATE;
if (!state) throw new Error('An explicit isolated VM state file is required');
const actual = new URL('../container-computer.ts?actual', import.meta.url).href;
const atomic = new URL('../atomic.ts', import.meta.url).href;
const mock = new URL('./group-local-vm-mock.mjs', import.meta.url).href;
const profilesMock = new URL('./group-local-vm-profiles-mock.mjs', import.meta.url).href;
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier.endsWith('/container-computer.ts')) return { url: mock, shortCircuit: true };
    if (specifier.endsWith('/local-vm-profiles.ts')) return { url: profilesMock, shortCircuit: true };
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    // Sign-in rescue: recorded in the state file, in order with the container actions, instead of running docker cp.
    if (url === profilesMock) return { format: 'module', shortCircuit: true, source: `
      import { readFileSync } from 'node:fs';
      import { writeFileAtomic } from ${JSON.stringify(atomic)};
      const file = ${JSON.stringify(state)};
      export async function rescueFirefoxProfile(_runtime, target) {
        const state = JSON.parse(readFileSync(file, 'utf8'));
        if (state.failRescue) throw new Error("could not copy the desktop's Firefox profile: fixture refused");
        state.actions = [...(state.actions ?? []), { action: 'rescue', target: target.key }];
        writeFileAtomic(file, JSON.stringify(state), { durable: false });
        return 'rescued';
      }
      export async function keepFirefoxProfileBeforeRemove(target, status, stop) {
        if (!status.runtime || status.container === 'missing' || !status.managed || status.imageMatches) return 'none';
        if (status.container === 'running') await stop();
        return rescueFirefoxProfile(status.runtime, target);
      }
      export async function keepInstalledAppsBeforeRemove(target, status, _stop) {
        if (!status.runtime || status.container === 'missing' || !status.managed || status.imageMatches) return 'none';
        const state = JSON.parse(readFileSync(file, 'utf8'));
        if (state.failAppRescue) throw new Error("could not copy installed desktop apps: fixture refused");
        state.appRescues = [...(state.appRescues ?? []), target.key];
        writeFileAtomic(file, JSON.stringify(state), { durable: false });
        return 'rescued';
      }
    ` };
    if (url === mock) return { format: 'module', shortCircuit: true, source: `
      export * from ${JSON.stringify(actual)};
      import { SHARED_LOCAL_VM_TARGET, containerComputerFrame as actualFrame } from ${JSON.stringify(actual)};
      import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
      import { writeFileAtomic } from ${JSON.stringify(atomic)};
      const file = ${JSON.stringify(state)};
      const read = () => JSON.parse(readFileSync(file, 'utf8'));
      export async function containerRuntimeStatus() {
        while (read().holdRuntime) { writeFileSync(file + '.runtime', '1'); await new Promise(r => setTimeout(r, 30)); }
        return { runtime: 'podman', daemonUp: true };
      }
      export async function containerComputerFrame(...args) {
        if (!read().frames) return actualFrame(...args);
        writeFileSync(file + '.frame', '1');
        return { png: 'iVBORw0KGgo=', format: 'png' };
      }
      export async function containerExec(target, command) {
        writeFileSync(file + '.exec', JSON.stringify({ target, command }));
        return read().execResult ?? { exitCode: 0, stdout: 'fixture command completed', stderr: '', timedOut: false };
      }
      export async function containerComputerExists(_runtime, target) {
        const state = read();
        return state.containers ? state.containers.includes(target.key) : !state.noContainers;
      }
      export async function containerComputerStatus(_run, _platform, target = SHARED_LOCAL_VM_TARGET) {
        writeFileSync(file + '.entered', target.key);
        while (read().blocked || read().blockedTarget === target.key) await new Promise(r => setTimeout(r, 30));
        const missing = !(await containerComputerExists('podman', target));
        const stopped = read().stopped?.includes(target.key);
        // An old desktop: made by OpenMausBot, on an image this release no longer runs (and maybe not yet rebuilt).
        const image = !read().imageMissing;
        const outdated = !missing && Boolean(read().outdated?.includes(target.key));
        const { booting, missingMount, failed } = read();
        const ready = !missing && !stopped && !outdated && image && !failed && !booting && !missingMount;
        if (booting && !stopped) writeFileSync(file + '.booting', target.key);
        return { runtime: 'podman', daemonUp: true, image, create_supported: true, managed: !missing,
          container: missing ? 'missing' : stopped ? 'stopped' : 'running', ready,
          imageMatches: !outdated && image, network: 'loopback', security: 'hardened', persistence: missingMount ? 'unsafe' : 'durable', resumable: Boolean(stopped) && !outdated && image,
          stopped_at: stopped ? read().stoppedAt : null,
          problem: ready ? null : missingMount ? 'The existing Local VM is missing its durable folder; recreate it' : outdated ? 'The existing Local VM uses an older desktop or Cua Driver; recreate it' : 'fixture desktop unavailable',
          viewer_port: ready ? (read().viewerPort ?? 6080) : null, viewer_url: ready ? 'http://127.0.0.1:' + (read().viewerPort ?? 6080) + '/vnc.html#autoconnect=true&resize=scale&password=fixture-vnc' : '',
          container_name: target.containerName, target_key: target.key, workspace_path: target.workspaceDir };
      }
      export async function containerComputerAction(action, _run, _platform, target = SHARED_LOCAL_VM_TARGET) {
        if (action === 'pull' && read().containers) {
          while (read().holdPull) { writeFileSync(file + '.pull', '1'); await new Promise(r => setTimeout(r, 30)); }
          const state = read();
          state.imageMissing = false;
          state.actions = [...(state.actions ?? []), { action, target: target.key }];
          writeFileAtomic(file, JSON.stringify(state), { durable: false });
          return containerComputerStatus(_run, _platform, target);
        }
        const state = read();
        if (!state.containers || !['run', 'start', 'stop', 'remove'].includes(action)) throw new Error('Unexpected container mutation in VM routing test');
        if (action === 'run') {
          mkdirSync(target.workspaceDir, { recursive: true });
          state.containers.push(target.key);
          state.stopped = (state.stopped ?? []).filter(key => key !== target.key);
        } else if (action === 'stop') {
          state.stopped = [...(state.stopped ?? []), target.key];
          state.stoppedAt = new Date().toISOString();
        } else if (action === 'start') {
          if (state.failStart) throw new Error('Fixture runtime refused to start');
          state.stopped = (state.stopped ?? []).filter(key => key !== target.key);
        } else {
          state.containers = state.containers.filter(key => key !== target.key);
          state.outdated = (state.outdated ?? []).filter(key => key !== target.key);
        }
        state.actions = [...(state.actions ?? []), { action, target: target.key }];
        writeFileAtomic(file, JSON.stringify(state), { durable: false });
        return containerComputerStatus(_run, _platform, target);
      }
    ` };
    const result = nextLoad(url, context);
    if (url.endsWith('/computer-control.ts') && process.env.OMB_TEST_LEASE_CLOCK) {
      // A hold's grace runs on the test's clock: <state file>.lease-ms says how much time has passed, .lease-seen the last
      // of it every grace was held against, .lease-beat when one last began.
      return { ...result, source: `import { readFileSync as readLease, writeFileSync as writeLease } from 'node:fs';
        const leaseFile = ${JSON.stringify(state)}, graces = new Set();
        const leaseMs = () => { try { return Number(readLease(leaseFile + '.lease-ms', 'utf8')); } catch { return 0; } };
        const startGrace = (end, ms) => { const at = leaseMs(), grace = { end, until: at + ms }; graces.add(grace); writeLease(leaseFile + '.lease-beat', String(at)); return grace; };
        setInterval(() => {
          const now = leaseMs();
          for (const grace of graces) if (grace.until <= now) { graces.delete(grace); grace.end(); }
          writeLease(leaseFile + '.lease-seen', String(now));
        }, 40).unref();\n` + String(result.source).replaceAll('clearTimeout(entry.expiry)', 'graces.delete(entry.expiry)').replace('setTimeout(() => this.releaseLease', 'startGrace(() => this.releaseLease') };
    }
    if (url.endsWith('/server/index.ts') && (process.env.OMB_TEST_SCREEN_POLL_MS || process.env.OMB_TEST_STALL_RELEASE_MS)) {
      let source = String(result.source);
      const seam = (anchor, replacement, count = 1) => {
        if (source.split(anchor).length !== count + 1) throw new Error(`Clock seam changed: ${anchor}`);
        source = source.replaceAll(anchor, replacement);
      };
      if (process.env.OMB_TEST_SCREEN_POLL_MS) seam('const SCREEN_POLL_MS = 6000;', `const SCREEN_POLL_MS = ${Number(process.env.OMB_TEST_SCREEN_POLL_MS)};`);
      // The interrupt grace a stalled or timed-out turn keeps its computer and busy flag for: the watchdog's and a room turn's.
      if (process.env.OMB_TEST_STALL_RELEASE_MS) seam('const release = setTimeout(releaseOwnership, 6_000);', `const release = setTimeout(releaseOwnership, ${Number(process.env.OMB_TEST_STALL_RELEASE_MS)});`, 2);
      return { ...result, source };
    }
    if (url.endsWith('/routes/desktop-viewer.ts') && process.env.OMB_TEST_VIEWER_RECHECK_MS) {
      return { ...result, source: String(result.source).replace('const RECHECK_MS = 5_000;', `const RECHECK_MS = ${Number(process.env.OMB_TEST_VIEWER_RECHECK_MS)};`) };
    }
    if (url.endsWith('/host/computer-call-gate.ts')) return { ...result, source: `import { readFileSync as readVmCallWait } from 'node:fs';\n` +
      String(result.source).replace('askedAt + COMPUTER_CALL_WAIT_MS;', `askedAt + (JSON.parse(readVmCallWait(${JSON.stringify(state)}, 'utf8')).callWaitMs ?? COMPUTER_CALL_WAIT_MS);`) };
    // How soon a starting desktop and a waking Boat are looked at again.
    if (url.endsWith('/local-vm-availability.ts')) return { ...result, source: String(result.source).replace('const DESKTOP_POLL_MS = 2_000;', 'const DESKTOP_POLL_MS = 100;') };
    if (url.endsWith('/boat-wake.ts')) return { ...result, source: String(result.source).replace('const POLL_MS = 2_500;', 'const POLL_MS = 100;') };
    if (url.endsWith('/computer-idle.ts')) {
      return { ...result, source: `import { readFileSync as readVmIdle } from 'node:fs';\n` +
        String(result.source).replaceAll('checkedIdleMs(idleMs)', `(JSON.parse(readVmIdle(${JSON.stringify(state)}, 'utf8')).idleMs ?? checkedIdleMs(idleMs))`) };
    }
    if (url.endsWith('/local-vm-lease.ts')) {
      return { ...result, source: `import { readFileSync as readVmClock } from 'node:fs';\n` +
        String(result.source).replaceAll('Date.now()', `(Date.now() + (JSON.parse(readVmClock(${JSON.stringify(state)}, 'utf8')).clockOffset || 0))`) };
    }
    if (url.endsWith('/drivers/claude.ts')) {
      return { ...result, source: `import { existsSync as existsVmRelease, readFileSync as readVmEvents, writeFileSync as writeVmEvent } from 'node:fs';\n` +
        String(result.source).replace('for (const l of Array.from(listeners)) l(event);',
          `if (event.type === 'turn.completed') {\n        const fixture = JSON.parse(readVmEvents(${JSON.stringify(state)}, 'utf8'));\n        if (fixture.dropCompletion) return;\n        if (fixture.holdCompletion) { writeVmEvent(${JSON.stringify(state)} + '.completionheld', event.turnId ?? ''); const timer = setInterval(() => { if (!existsVmRelease(${JSON.stringify(state)} + '.releasecompletion')) return; clearInterval(timer); writeVmEvent(${JSON.stringify(state)} + '.latecompleted', event.turnId ?? ''); for (const l of Array.from(listeners)) l(event); }, 10); return; }\n      }\n      for (const l of Array.from(listeners)) l(event);`) };
    }
    if (url.endsWith('/turn-watchdog.ts')) {
      return { ...result, source: `import { readFileSync as readVmWatch } from 'node:fs';\n` +
        String(result.source).replace('this.opts = opts;', 'this.opts = { ...opts, checkMs: 30 };')
          .replace('at - turn.lastEventAt < silentMs', `at - turn.lastEventAt < (JSON.parse(readVmWatch(${JSON.stringify(state)}, 'utf8')).stall ? 0 : JSON.parse(readVmWatch(${JSON.stringify(state)}, 'utf8')).stallThread === turn.threadId ? 100 : silentMs)`) };
    }
    if (url.endsWith('/turn-dispatch-guard.ts')) {
      // wedgeClear parks a room turn inside waitForClear; the clearwait marker proves it got there.
      return { ...result, source: `import { readFileSync as readVmClear, writeFileSync as writeVmClear } from 'node:fs';\n` +
        String(result.source).replace('async waitForClear(threadId: string): Promise<void> {',
          `async waitForClear(threadId: string): Promise<void> {\n      writeVmClear(${JSON.stringify(state)} + '.clearwait', '1');\n      while (JSON.parse(readVmClear(${JSON.stringify(state)}, 'utf8')).wedgeClear) await new Promise((resolve) => setTimeout(resolve, 20));`) };
    }
    if (url.endsWith('/room-turn-timeout.ts')) {
      return { ...result, source: `import { readFileSync as readVmDeadline } from 'node:fs';\n` +
        String(result.source).replace('this.limitMs = roomTurnTimeoutMs(minutes);',
          `this.limitMs = JSON.parse(readVmDeadline(${JSON.stringify(state)}, 'utf8')).timeout ? 5000 : roomTurnTimeoutMs(minutes);`) };
    }
    return result;
  },
});
