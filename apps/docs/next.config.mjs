import { createMDX } from 'fumadocs-mdx/next';

const withMDX = createMDX();

/** Addresses pages had before, under /docs. The app, the website and other people's links still use them. */
const MOVED = {
  'byo-vps': 'computers/byo-vps',
  'computers/cloud-and-vps': 'computers/cloud-desktop',
  'computers/lend-to-your-server': 'self-hosting/this-computer',
  'computers/local-computer': 'computers',
  'computers/local-vm': 'computers/private-desktop',
  'connected-apps/multiple-accounts': 'connected-apps',
  'connected-apps/self-hosted-composio': 'self-hosting',
  contributing: 'developers/contributing',
  'contributing/documentation': 'developers/contributing',
  features: 'getting-started/how-it-works',
  'features/approvals-and-inspector': 'bots/approvals',
  'features/attachments-and-search': 'bots/files-and-media',
  'features/automation': 'automations',
  'features/bots-and-tasks': 'bots/create',
  'features/chat-and-teams': 'bots/together',
  'features/platform': 'developers/sdk',
  'features/publish-to-netlify': 'bots/apps-and-pages',
  'features/skills': 'bots/skills',
  'features/themes': 'customize/themes',
  'features/voice-and-memory': 'bots/memory',
  'getting-started/configuration': 'developers/configuration',
  'getting-started/first-bot': 'bots/create',
  'getting-started/organisation': 'teams',
  'getting-started/quick-tour': 'getting-started/quickstart',
  'getting-started/this-computer-and-my-cloud': 'cloud',
  'getting-started/using-the-desktop-app-with-my-cloud': 'cloud',
  'mobile/android-control': 'computers/android',
  'mobile/ios-companion': 'mobile',
  'providers/custom-acp': 'developers/custom-ai',
  'providers/gateway': 'providers/model-providers',
  'providers/troubleshooting': 'troubleshooting',
  'security/permissions-and-secrets': 'security',
  'troubleshooting/connected-apps': 'troubleshooting',
  'troubleshooting/logs': 'troubleshooting/your-data',
  'troubleshooting/startup-and-ports': 'troubleshooting',
  'troubleshooting/updates': 'troubleshooting',
};

/** @type {import('next').NextConfig} */
const config = {
  reactStrictMode: true,
  redirects() {
    return Object.entries(MOVED).map(([from, to]) => ({ source: `/docs/${from}`, destination: `/docs/${to}`, permanent: true }));
  },
  headers() {
    // Markdown copies of every page for agents; Google should index the HTML page only.
    return [
      { source: '/llms.mdx/:path*', headers: [{ key: 'X-Robots-Tag', value: 'noindex' }] },
      { source: '/llms-full.txt', headers: [{ key: 'X-Robots-Tag', value: 'noindex' }] },
    ];
  },
};

export default withMDX(config);
