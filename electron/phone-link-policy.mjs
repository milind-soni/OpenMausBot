/**
 * Follows an organization's remote access policy while the app runs. The policy is read again about once a minute; when
 * it turns remote access off, the phone link stops with every way in it opened, and what the person set stays saved.
 * When it allows remote access again, the phone link comes back by the launch rule, so one the person had off stays off.
 *
 * `refused()` is true only for a policy that says no: one that can't be read or fetched right now is never a refusal, and
 * the client keeps the last one it had. `resume()` returns false when it can't start yet, and is asked again on the next
 * check. `share()` rechecks the Tailscale share; `settled()` runs after a change, once both are done, so keeping the computer
 * awake follows the result.
 */
export function createPhoneLinkPolicy({ refused, stop, resume, share = async () => {}, settled = async () => {}, log = () => {} }) {
  /** The policy stopped the phone link (or kept it from starting), and it has not been brought back. */
  let held = false;
  let stopping = null;
  let before = false;

  async function follow() {
    if (refused()) {
      if (!held) log("phone link: the organization's policy turned remote access off");
      held = true;
      // Kept once it worked; one that failed is tried again on the next check.
      stopping ??= Promise.resolve().then(stop).catch((error) => {
        stopping = null;
        log(`phone link: could not stop for the policy: ${error?.message ?? error}`);
      });
      return stopping;
    }
    if (!held) return;
    await stopping;
    if (!held || refused() || resume() === false) return;
    held = false;
    stopping = null;
    log("phone link: the organization's policy allows remote access again");
  }

  return {
    /** The policy may have changed. Never rejects. */
    async recheck() {
      try {
        const changed = refused() !== before;
        before = refused();
        await Promise.all([share(), follow()]);
        if (changed) await settled();
      } catch (error) {
        log(`phone link: policy check failed: ${error?.message ?? error}`);
      }
    },
  };
}
