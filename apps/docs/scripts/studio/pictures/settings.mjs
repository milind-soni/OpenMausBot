// Settings, as the desktop app shows it. The studio is a browser page, so these pictures start the real app a second time in
// the same tab with the desktop app's bridge, where the place on screen is "This computer". Nothing is exported.

/** Runs in the page. `used`: hours since a bot last used each saved login or secret, by its site or name; the studio's bots have no browser to fill one in. */
async function asDesktop({ used = {} }) {
  const { fetch: ask } = window;
  window.fetch = async (input, init) => {
    const answer = await ask.call(window, input, init);
    if (new URL(input?.url ?? input, location.href).pathname !== '/api/vault') return answer;
    const body = await answer.json();
    for (const item of [...body.logins, ...body.secrets]) if (used[item.site ?? item.name]) item.lastUsedAt = Date.now() - used[item.site ?? item.name] * 3_600_000;
    return new Response(JSON.stringify(body), { headers: { 'content-type': 'application/json' } });
  };
  const off = () => () => {};
  window.ogb = {
    platform: 'darwin', onCapabilitiesChanged: off, remoteClient: { active: false, state: async () => ({ active: false }) },
    getCapabilities: async () => ({
      host: { platform: 'darwin', label: 'macOS', session: 'aqua', packaged: true }, windowChrome: 'native', screenPreview: { available: true, interaction: 'none' },
      dictation: { available: false, engine: 'none', onDevice: false }, localComputer: { available: true, support: 'supported', enabled: true, status: 'ready' },
    }),
    companion: { state: async () => ({ devices: [], routes: {} }) },
    cloudAccount: { state: async () => ({ status: 'signed-out' }), onState: off, offer: async () => null }, desktopNotices: { state: async () => ({ seen: [], cloud: false }), seen: async () => {} },
  };
  const root = Object.assign(document.createElement('div'), { id: 'root' });
  document.getElementById('root').replaceWith(root);
  await import(`/scripts/testing/threads-preview.tsx?again=${Date.now()}`);
}

const there = (selector) => `until=document.querySelector(${JSON.stringify(selector)})`;
const block = (name) => `[data-settings-block=${name}]`;
/** Settings open at one page, once `ready` is on it. */
export const settings = (page, ready, options = {}) => [
  `js=void (${asDesktop})(${JSON.stringify(options)})`, there('#root textarea'), 'wait=700', 'name=Ada', there('[role=menu]'), 'name=Settings', there('[data-settings-search]'), `name=${page}`, there(ready), 'wait=700',
];

/** The studio's page never shares usage data. A new install does, so the switch is drawn on, like the one below it, and stays off underneath. */
function drawUsageDataOn() {
  const [usage, checkin] = ['Share usage data', 'Daily check-in'].map((name) => document.querySelector(`[role=switch][aria-label="${name}"]`));
  usage.setAttribute('aria-checked', checkin.getAttribute('aria-checked'));
  usage.className = checkin.className;
  usage.innerHTML = checkin.innerHTML;
}

const PASSWORD = 'type=Teasel-Lantern-Harbinger';
export const PICTURES = {
  appearance: { width: 1040, height: 860, crop: [block('look'), block('chat')], pad: 20, steps: settings('Appearance', block('chat')) },
  privacy: { width: 1040, height: 760, crop: block('privacy'), pad: 20, steps: [...settings('Privacy', block('privacy')), `js=(${drawUsageDataOn})()`] },
  vault: {
    width: 1040, height: 760, crop: block('saved-list'), pad: 20,
    steps: settings('Vault', '[data-logins-list] li', { used: { 'old-mill.example': 3, 'northfield-clay.example': 50, 'market-square.example': 26, 'Website key': 75 } }),
  },
  backup: {
    width: 1040, height: 760, crop: '#backup-export', pad: [54, 16, 16, 16],
    steps: [...settings('Import & export', '[data-backup-export]:not([disabled])'), '[data-backup-export]', there('#backup-export'), '#backup-export input', PASSWORD, 'key=Tab', PASSWORD, 'js=document.activeElement.blur()', 'wait=300'],
  },
};
