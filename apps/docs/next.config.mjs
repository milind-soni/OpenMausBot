import { createMDX } from 'fumadocs-mdx/next';

const withMDX = createMDX();

// Same value as staticRoute in lib/shared.ts (a .ts file this config cannot import).
const staticRoute = '/docs-static';
// The host the docs used to live on. Build with DOCS_REDIRECT_OLD_HOST=1 only once mausbot.com/docs serves these pages:
// the website must proxy to this deployment's own address, not to this host, or the redirect would loop.
const oldHost = 'docs.openmausbot.com';

/** @type {import('next').NextConfig} */
const config = {
  reactStrictMode: true,
  assetPrefix: staticRoute,
  rewrites() {
    return [{ source: `${staticRoute}/:path*`, destination: '/:path*' }];
  },
  redirects() {
    return [
      { source: '/docs/byo-vps', destination: '/docs/computers/byo-vps', permanent: true },
      {
        source: '/docs/getting-started/this-computer-and-my-cloud',
        destination: '/docs/getting-started/using-the-desktop-app-with-my-cloud',
        permanent: true,
      },
      ...(process.env.DOCS_REDIRECT_OLD_HOST === '1'
        ? [
            { source: '/', has: [{ type: 'host', value: oldHost }], destination: 'https://mausbot.com/docs', permanent: true },
            { source: '/docs/:path*', has: [{ type: 'host', value: oldHost }], destination: 'https://mausbot.com/docs/:path*', permanent: true },
          ]
        : []),
    ];
  },
  headers() {
    // Markdown copies of every page for agents; Google should index the HTML page only.
    const noindex = [{ key: 'X-Robots-Tag', value: 'noindex' }];
    return [
      { source: '/llms.mdx/:path*', headers: noindex },
      { source: `${staticRoute}/llms.mdx/:path*`, headers: noindex },
      { source: '/llms-full.txt', headers: noindex },
    ];
  },
};

export default withMDX(config);
