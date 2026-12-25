/**
 * Follows an organization's remote access policy while the app runs. The policy is read again about once a minute; when
 * it turns remote access off, the phone link stops with every way in it opened, and what the person set stays saved.
 * When it allows remote access again, the phone link comes back by the launch rule, so one the person had off stays off.
 * When the policy is only gone (access ended, the sign-in ran out, disconnected, none in the answer), a phone link it
 * stopped stays down until the person starts it, and one that runs keeps running.
 *
 * `policy()` is the one that applies now, or null; one that can't be fetched is not gone, the client keeps the last it
 * had. `resume()` returns false when it can't start yet, and is asked again on the next check. `share()` rechecks the
 * Tailscale share; `settled()` runs after a change, once both are done, so keeping the computer awake follows the result.
 */
export function createPhoneLinkPolicy({ policy, stop, resume, share = async () => {}, settled = async () => {}, log = () => {} }) {
  /** The policy stopped the phone link (or kept it from starting), and it has not been brought back. */
  let held = false;
  /** It stopped refusing since, so the person may have started the phone link by hand. */
  let liftedSince = false;
  let stopping = null;
  let before = false;
  const refused = () => policy()?.remoteAccess === false;
  const allowed = () => policy()?.remoteAccess === true;

  async function follow() {
    if (refused()) {
      if (!held) log("phone link: the organization's policy turned remote access off");
      held = true;
      if (liftedSince) stopping = null;
      liftedSince = false;
      // Kept once it worked; one that failed is tried again on the next check.
      stopping ??= Promise.resolve().then(stop).catch((error) => {
        stopping = null;
        log(`phone link: could not stop for the policy: ${error?.message ?? error}`);
      });
      return stopping;
    }
    if (!held) return;
    liftedSince = true;
    await stopping;
    if (!held || !allowed() || resume() === false) return;
    held = false;
    liftedSince = false;
    stopping = null;
    log("phone link: the organization's policy allows remote access again");
  }

  return {
    /** The policy stopped it and has not allowed it since, so nothing but the person may start it. */
    get held() { return held; },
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
