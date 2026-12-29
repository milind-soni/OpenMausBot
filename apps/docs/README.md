# OpenMausBot documentation

The public documentation site is a Next.js 16 + Fumadocs app. Its pages are in `content/docs`; the repository's top-level `docs` folder is for implementation notes.

| Where | What |
|---|---|
| `content/docs` | The pages. The Guide's sections sit at the top; Examples, Teams, Self-host and Developers are folders of their own. |
| `components` | What a page can use: `<Prompt>`, `<Shot>`, `<Clip>`, `<Card>`, `<Steps>`, and the demos in `components/demos`. |
| `app/global.css` | The colours. Each section has its own, set in `lib/sections.ts`. |
| `scripts/studio` | Takes every picture and clip from the real app. [How it works](scripts/studio/README.md). |
| `next.config.mjs` | Where moved pages went. Add a line whenever you rename one: the app and the website link here. |

## Write a page

- Write for someone who has never used MausBot. One page, one job; the first sentence says what you can do.
- Use the app's own labels, in **bold**. `src/locales/en.json` has them.
- Show a message to send (`<Prompt to="Scout" face="scout">`) wherever there is one worth copying.
- Bots are always the maus, in any of its ten colours, matte.
- Say nothing twice. Link instead.

## Develop

From the repository root:

```bash
pnpm install
pnpm docs:dev
```

The site opens at `http://localhost:3000`.

## Verify

```bash
pnpm docs:build
pnpm --filter @openmausbot/docs types:check
pnpm --filter @openmausbot/docs lint
node apps/docs/scripts/check.mjs   # links, pictures and words per page
```

The changelog reads published releases from `milind-soni/OpenMausBot` plus the
legacy updater archive, deduplicates them into one complete history, and caches
the result for five minutes. If one repository is temporarily unavailable, the
other still renders; if both fail, the page links directly to GitHub.

## Deploy to Vercel

This deploys only the public documentation. It does not deploy the Electron app,
local harness, credentials, agents, or user data. The changelog page uses Next.js
incremental regeneration so published releases appear without a source commit.

Create a second Vercel project beside the existing `openmausbot.com` project:

1. Import the `milind-soni/OpenMausBot` repository.
2. Set **Root Directory** to `apps/docs`.
3. Keep the detected **Next.js** framework settings.
4. Set the production branch to `main` and deploy.
5. Add `docs.mausbot.com` and `docs.openmausbot.com` under **Settings → Domains**.
   The first is the main address (`siteUrl` in `lib/shared.ts`). Keep the second:
   the app and older links open it.

For an immediate changelog refresh after each desktop release, create a Vercel
Deploy Hook for the production branch and save it in the GitHub repository as
the `DOCS_DEPLOY_HOOK_URL` Actions secret. Without the optional hook, the next
normal docs deployment still pulls the current published releases.

Vercel will build the Next.js docs app, publish every push to `main`, and create
preview URLs for documentation pull requests. Keep `openmausbot.com` on the
existing marketing project and add a Docs link there after the new domain is
live.
