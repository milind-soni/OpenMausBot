// Loaded with --import into a process a test starts. Its clocks and timers run as usual until the test sends it a number
// of milliseconds: that long then passes at once, each timer that falls due runs, in order, and the process answers.
const { setTimeout: start, clearTimeout: stop } = globalThis;
const monotonic = performance.now.bind(performance);
const wall = Date.now;
let ahead = Number(process.env.OMB_TEST_CLOCK_AHEAD) || 0;
// Together: the sidecar takes a wall clock that jumps alone for a computer that slept.
performance.now = () => monotonic() + ahead;
Date.now = () => wall() + ahead;

const armed = new Set();

class Timer {
  constructor(run, ms, repeats) {
    this.run = run;
    this.ms = Math.max(1, Number(ms) || 1);
    this.repeats = repeats;
    this.keepsAlive = true;
    this.refresh();
  }

  refresh() {
    this.due = performance.now() + this.ms;
    armed.add(this);
    this.arm();
    return this;
  }

  arm() {
    stop(this.real);
    this.real = start(() => this.fire(), this.due - performance.now());
    if (!this.keepsAlive) this.real.unref();
  }

  fire() {
    this.close();
    if (this.repeats) this.refresh();
    this.run();
  }

  close() {
    stop(this.real);
    armed.delete(this);
    return this;
  }

  ref() {
    this.keepsAlive = true;
    this.real.ref();
    return this;
  }

  unref() {
    this.keepsAlive = false;
    this.real.unref();
    return this;
  }

  hasRef() {
    return this.keepsAlive;
  }
}

globalThis.setTimeout = (run, ms, ...args) => new Timer(() => run(...args), ms, false);
globalThis.setInterval = (run, ms, ...args) => new Timer(() => run(...args), ms, true);
globalThis.clearTimeout = globalThis.clearInterval = (timer) => void (timer instanceof Timer ? timer.close() : stop(timer));

process.on("message", (ms) => {
  ahead += ms;
  const now = performance.now();
  for (const timer of [...armed].sort((a, b) => a.due - b.due)) {
    // One that ran just before may have cleared it.
    if (!armed.has(timer)) continue;
    if (timer.due <= now) timer.fire();
    else timer.arm();
  }
  process.send("passed");
});
