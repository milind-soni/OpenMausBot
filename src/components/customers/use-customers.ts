import { useCallback, useEffect, useRef, useState } from "react";
import type { CustomersView } from "../../../shared/customers";
import { useStableCallback } from "@/hooks/use-stable-callback";
import { withPlainNames } from "@/lib/customers";
import { api } from "@/state/api";

const READ_EVERY_MS = 30_000;
const READ_TIMEOUT_MS = 20_000;

/** The customers as the server last told them: read when the page opens, then every half minute while it can be seen and
 * each time the person comes back to it. One read at a time, and none that began before a change is shown after it.
 * `open`: the customer on the screen. `load` reads because the person did something; `show` takes a change's own answer. */
export function useCustomers(open: string | null): { view: CustomersView | "failed" | null; load: () => void; show: (next: CustomersView) => void } {
  const [view, setView] = useState<CustomersView | "failed" | null>(null);
  const reading = useRef<AbortController | null>(null);
  const stop = useCallback(() => { reading.current?.abort(); reading.current = null; }, []);
  const show = useCallback((next: CustomersView) => { stop(); setView(withPlainNames(next)); }, [stop]);

  /** Whether a list nobody asked for would take something from the person: an open dialog with what is typed in it, or the
   * customer on the screen. Their next press tells them what changed. */
  const takesAway = useStableCallback((next?: CustomersView) => document.querySelector("[data-settings-dialog]") !== null
    || Boolean(next && open !== null && !(next.shown && next.customers.some((customer) => customer.id === open))));

  const read = useCallback((asked: boolean) => {
    stop();
    const mine = reading.current = new AbortController();
    const latest = () => reading.current === mine;
    void api<CustomersView>("/api/customers", { signal: mine.signal, timeoutMs: READ_TIMEOUT_MS, background: !asked })
      .then((next) => { if (latest() && (asked || !takesAway(next))) setView(withPlainNames(next)); })
      .catch(() => { if (latest()) setView((now) => now ?? "failed"); })
      .finally(() => { if (latest()) reading.current = null; });
  }, [stop, takesAway]);
  const load = useCallback(() => read(true), [read]);

  useEffect(() => {
    load();
    const again = () => { if (!reading.current && !takesAway()) read(false); };
    const timer = window.setInterval(again, READ_EVERY_MS);
    window.addEventListener("focus", again);
    document.addEventListener("visibilitychange", again);
    return () => {
      window.clearInterval(timer);
      window.removeEventListener("focus", again);
      document.removeEventListener("visibilitychange", again);
      stop();
    };
  }, [load, read, stop, takesAway]);

  return { view, load, show };
}
