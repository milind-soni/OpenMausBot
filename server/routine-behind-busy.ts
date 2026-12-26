// Queued runs whose bot, room or conversation is busy: they start once it is free.

/** Holds what the scheduler's last pass left waiting. A look costs no pass while every one of them is still blocked. */
export class BehindBusy {
  private readonly runs = new Set<string>();
  private timer: ReturnType<typeof setTimeout> | null = null;
  private passing = false;
  private lookOwed = false;
  private readonly freed: (waiting: ReadonlySet<string>) => boolean;
  private readonly wake: () => void;

  /** `freed` says whether one of the waiting runs may start now; `wake` asks for a pass. */
  constructor(freed: (waiting: ReadonlySet<string>) => boolean, wake: () => void) {
    this.freed = freed;
    this.wake = wake;
  }

  add(runId: string): void { this.runs.add(runId); }
  has(runId: string): boolean { return this.runs.has(runId); }

  /** A pass begins: it adds again what still waits. */
  passBegins(): void {
    this.runs.clear();
    this.passing = true;
  }

  /** The pass is over. A change that came while it was starting another run gets its look now. */
  passEnds(): void {
    this.passing = false;
    if (!this.lookOwed) return;
    this.lookOwed = false;
    this.look();
  }

  /** Call when a bot changed. Changes made together get one look, after the work that made them has settled. */
  look(): void {
    if (this.passing) { this.lookOwed = true; return; }
    if (this.runs.size === 0 || this.timer) return;
    this.timer = setTimeout(() => {
      this.timer = null;
      if (this.freed(this.runs)) this.wake();
    }, 0);
    this.timer.unref?.();
  }

  stop(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }
}
