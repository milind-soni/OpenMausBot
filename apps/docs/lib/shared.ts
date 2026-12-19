export const docsRoute = '/docs';
// The docs are served at mausbot.com/docs through the website, which sends only /docs and this prefix here.
// So everything a page loads that is not under /docs carries the prefix; next.config.mjs maps it back to the root.
export const staticRoute = '/docs-static';
export const docsImageRoute = `${staticRoute}/og/docs`;
export const docsContentRoute = `${staticRoute}/llms.mdx/docs`;
export const appName = 'MausBot Docs';
export const siteUrl = 'https://mausbot.com';

export const gitConfig = {
  user: 'milind-soni',
  repo: 'OpenMausBot',
  branch: 'main',
};
