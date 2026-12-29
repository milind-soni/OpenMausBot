// The same moment in every look the app comes with (src/lib/skins.ts), for the switcher on the themes page.
const LOOKS = {
  daylight: 'Daylight', midnight: 'Midnight', atelier: 'Atelier', foundry: 'Foundry', lagoon: 'Lagoon', graphite: 'Graphite', linen: 'Linen', dusk: 'Dusk',
  meadow: 'Meadow', pop: 'Pop', aurora: 'Aurora', halloween: 'Halloween', diwali: 'Diwali', christmas: 'Christmas', 'christmas-day': 'Christmas Day',
};
const colors = `(() => { const at = getComputedStyle(document.documentElement); return ['--color-app', '--color-panel', '--color-accent'].map((name) => at.getPropertyValue(name).trim()); })()`;

export const PICTURES = Object.fromEntries(Object.entries(LOOKS).map(([id, title]) => [`theme-${id}`, {
  once: true, width: 1120, height: 816, storage: { 'omb-skin': id }, steps: ['name=Sigma', 'wait=1200'],
  note: async (page) => ({ title, colors: await page.evaluate(colors) }),
}]));
