// Security: these lines land in a report that people paste into public issues, so they hold numbers and names from MAIN_STEPS only.
export const MAIN_STEPS = Object.freeze(["files-pass"]);

const BEAT_MS = 1_000;
const STALL_MS = 1_000;
/** A computer that slept without saying so (Windows modern standby) reads as a longer gap than any freeze a person waits for. */
const LONGEST_MS = 10 * 60_000;
const LINES_PER_HOUR = 20;

const cpuNow = () => {
  const used = process.cpuUsage();
  return (used.user + used.system) / 1000;
};

export function createMainStalls({ record, now = () => performance.now(), cpu = cpuNow, setTimer = setInterval, clearTimer = clearInterval }) {
  const running = new Map();
  let ranSinceBeat = new Set(), written = [];
  let timer = null, beatAt = 0, cpuAt = 0;
  const beat = () => {
    const at = now(), used = cpu(), late = at - beatAt - BEAT_MS;
    if (late >= STALL_MS && late <= LONGEST_MS) {
      written = written.filter((then) => at - then < 3_600_000);
      if (written.length < LINES_PER_HOUR) {
        written.push(at);
        record({ kind: "stall", ms: Math.round(late), cpuMs: Math.round(used - cpuAt), steps: [...ranSinceBeat] });
      }
    }
    beatAt = at;
    cpuAt = used;
    ranSinceBeat = new Set(running.keys());
  };
  return {
    start() {
      if (timer) return;
      beatAt = now();
      cpuAt = cpu();
      ranSinceBeat = new Set(running.keys());
      timer = setTimer(beat, BEAT_MS);
    },
    stop() {
      if (!timer) return;
      beat();
      clearTimer(timer);
      timer = null;
    },
    step(name) {
      running.set(name, (running.get(name) ?? 0) + 1);
      ranSinceBeat.add(name);
      let over = false;
      return () => {
        if (over) return;
        over = true;
        const left = running.get(name) - 1;
        if (left) running.set(name, left); else running.delete(name);
      };
    },
  };
}

export function installMainStalls({ app, powerMonitor, record, focused }) {
  const stalls = createMainStalls({ record });
  app.on("browser-window-focus", stalls.start);
  app.on("browser-window-blur", stalls.stop);
  for (const away of ["suspend", "lock-screen"]) powerMonitor.on(away, stalls.stop);
  for (const back of ["resume", "unlock-screen"]) powerMonitor.on(back, () => { if (focused()) stalls.start(); });
  return stalls;
}
