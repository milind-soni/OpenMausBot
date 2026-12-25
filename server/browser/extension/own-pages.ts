// Security: the person is signed in to this server in their Chrome, so a bot of this server using that Chrome could press
// this server's own buttons as them and read what they are shown (a tenant's new keys). It never opens, reads or acts on
// a page of this server there; it may only leave one.
import type { OpClient, OpOutcome } from "./ops.ts";

const LEAVES = new Set(["navigate", "close"]);

export function keepOffOwnPages(ops: OpClient, urlOf: (grant: string) => string | undefined, own: (url: string) => boolean): Pick<OpClient, "request"> {
  const refusal: OpOutcome = { ok: false, refusal: "consent-page", message: "" };
  const isOwn = (url: unknown) => typeof url === "string" && own(url);
  return {
    async request(input) {
      const at = "grant" in input.tab ? input.tab.grant : undefined;
      const here = () => at !== undefined && isOwn(urlOf(at));
      if (isOwn((input.args as { url?: unknown }).url) || (here() && !LEAVES.has(input.op))) return refusal;
      const outcome = await ops.request(input);
      // The page can have moved while the step ran, so what it says about where it ended decides.
      if (outcome.ok && input.op !== "close" && (isOwn(outcome.tab?.url) || isOwn((outcome.value as { url?: unknown } | null)?.url) || here())) return refusal;
      return outcome;
    },
  };
}
