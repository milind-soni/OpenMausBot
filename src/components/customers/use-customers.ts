import { useCallback, useEffect, useRef, useState } from "react";
import { flushSync } from "react-dom";
import type { CustomersView } from "../../../shared/customers";
import { useStableCallback } from "@/hooks/use-stable-callback";
import { withPlainNames } from "@/lib/customers";
import { api } from "@/state/api";

const READ_EVERY_MS = 30_000;
const READ_TIMEOUT_MS = 20_000;

/** Where the keyboard goes on once what had the focus is gone: in the list at `from`'s row or at the first thing there, on a
 * customer's page at the way back. */
export function focusNext(from: string | null): void {
  const list = document.querySelector("[data-settings-block=customers]");
  const row = from === null ? null : list?.querySelector<HTMLElement>(`[data-customer="${CSS.escape(from)}"]`);
  (row ?? (list ?? document).querySelector<HTMLElement>(list ? "button, a" : "[data-settings-sub-back], [data-settings-back]"))?.focus();
}

/** The bots a test message to the customer can go to, which is what its form is made of. */
const testable = (list: CustomersView | "failed" | null, id: string): string =>
  list && list !== "failed" && list.shown && !list.locked
    ? (list.customers.find((customer) => customer.id === id)?.bots ?? []).flatMap((bot) => bot.state === "on" ? bot.botId : []).join() : "";

/** The customers as the server last told them: read when the page opens, then every half minute while it can be seen and
 * each time the person comes back to it. One read at a time, and none that began before a change is shown after it.
 * `open`: the customer on the screen. `load` reads because the person did something; `show` takes a change's own answer. */
export function useCustomers(open: string | null): { view: CustomersView | "failed" | null; load: () => void; show: (next: CustomersView) => void } {
  const [view, setView] = useState<CustomersView | "failed" | null>(null);
  const reading = useRef<AbortController | null>(null);
  const stop = useCallback(() => { reading.current?.abort(); reading.current = null; }, []);
  const show = useCallback((next: CustomersView) => { stop(); setView(withPlainNames(next)); }, [stop]);

  /** Whether a list nobody asked for would take something from the person: an open dialog with what is typed in it, the
   * customer on the screen, or the test message they are in the middle of. Their next press tells them what changed. */
  const takesAway = useStableCallback((next?: CustomersView) => {
    if (document.querySelector("[data-settings-dialog]")) return true;
    if (!next || open === null) return false;
    if (!next.shown || !next.customers.some((customer) => customer.id === open)) return true;
    return Boolean(document.activeElement?.closest("[data-settings-block=customer-test]")) && testable(next, open) !== testable(view, open);
  });

  const read = useCallback((asked: boolean) => {
    stop();
    const mine = reading.current = new AbortController();
    const latest = () => reading.current === mine;
    void api<CustomersView>("/api/customers", { signal: mine.signal, timeoutMs: READ_TIMEOUT_MS, background: !asked })
      .then((next) => {
        if (!latest() || !asked && takesAway(next)) return;
        const at = document.activeElement;
        flushSync(() => setView(withPlainNames(next)));
        if (at !== document.body && document.activeElement === document.body) focusNext(null);
      })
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
