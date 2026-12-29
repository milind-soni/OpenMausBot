import type { Hue } from '@/components/face';

/** The colour of each part of the docs: its maus, its steps and the ground behind its pictures. */
const SECTIONS: Record<string, { name: string; hue: Hue }> = {
  'getting-started': { name: 'Start here', hue: 'orange' },
  bots: { name: 'Bots', hue: 'blue' },
  automations: { name: 'Automations', hue: 'yellow' },
  'connected-apps': { name: 'Connections', hue: 'teal' },
  providers: { name: 'AI and usage', hue: 'pink' },
  computers: { name: 'Computers', hue: 'purple' },
  cloud: { name: 'MausBot Cloud', hue: 'cyan' },
  mobile: { name: 'Phone', hue: 'red' },
  customize: { name: 'Make it yours', hue: 'coral' },
  security: { name: 'Privacy and security', hue: 'green' },
  troubleshooting: { name: 'Help', hue: 'orange' },
  changelog: { name: 'What’s new', hue: 'purple' },
  examples: { name: 'Examples', hue: 'yellow' },
  teams: { name: 'Teams', hue: 'purple' },
  'self-hosting': { name: 'Self-host', hue: 'teal' },
  developers: { name: 'Developers', hue: 'green' },
};

/** An example wears the colour of the bot that does the job; null is MausBot's steel. */
const EXAMPLES: Record<string, Hue | null> = {
  'morning-brief': 'blue',
  'inbox-triage': 'blue',
  'watch-a-page': 'purple',
  'plan-a-trip': 'orange',
  'research-report': 'purple',
  'writer-and-checker': 'coral',
  'weekly-numbers': 'pink',
  'meeting-to-tasks': 'teal',
  'small-app': null,
  'fix-a-bug': 'cyan',
};

export function sectionOf([folder, page]: string[]): { name: string; hue: Hue | null } | undefined {
  const section = SECTIONS[folder];
  return section && folder === 'examples' && page ? { ...section, hue: page in EXAMPLES ? EXAMPLES[page] : section.hue } : section;
}
