/** One run's usage, summed over every turn the ledger booked for it. */
export interface RoutineRunUsage {
  /** Fresh input plus output, the sum the Usage page's bars and the token caps count. */
  tokens: number;
  /** Null when no turn of the run had a price. */
  costUsd: number | null;
}

export interface RoutineCostSummary {
  /** Runs in the window whose usage had a price; the average is over these. */
  runs: number;
  perRunUsd: number;
  /** The average times the runs its schedule makes in the next 30 days. Missing for a routine that is off, runs once,
   * runs on a limit reset, or runs its AI only when its checks or script find something. */
  monthlyUsd?: number;
  /** The projection passes a monthly dollar cap that counts this routine's bot. */
  overCap?: true;
}

/** `GET /api/routine-costs`, admins only like the Usage page. `runs` reaches back to the oldest run still kept, up to a
 * year; `routines` averages the last 30 days. A run with no usage, and a routine with no priced run, is left out. */
export interface RoutineCosts {
  runs: Record<string, RoutineRunUsage>;
  routines: Record<string, RoutineCostSummary>;
}
