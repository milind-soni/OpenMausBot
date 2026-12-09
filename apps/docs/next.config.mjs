import { createMDX } from 'fumadocs-mdx/next';

const withMDX = createMDX();

/** @type {import('next').NextConfig} */
const config = {
  reactStrictMode: true,
  redirects() {
    return [
      { source: '/docs/byo-vps', destination: '/docs/computers/byo-vps', permanent: true },
      {
        source: '/docs/getting-started/this-computer-and-my-cloud',
        destination: '/docs/getting-started/using-the-desktop-app-with-my-cloud',
        permanent: true,
      },
    ];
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
