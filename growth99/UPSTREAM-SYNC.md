# Taking upstream changes

Upstream is `milind-soni/OpenMausBot`. Growth99's fork is `Growth99ops/OpenMausBot`.

## One-time setup in a clone

```sh
git remote add upstream https://github.com/milind-soni/OpenMausBot.git
```

## Each update

1. Get the latest upstream code:

   ```sh
   git fetch upstream
   git checkout main
   git merge upstream/main          # or a release tag, for example v0.1.191
   ```

   Merge, do not rebase: `main` is shared, and a merge keeps the Growth99 commits as they are.

2. If git reports conflicts, they can only be in the files listed in [CUSTOMIZATIONS.md](CUSTOMIZATIONS.md).
   Keep upstream's version of the surrounding code and put the `growth99:` hook back. Never resolve a conflict by
   moving Growth99 logic into the upstream file.

3. Check that every hook is still in place, and that nothing else outside `growth99/` differs from upstream:

   ```sh
   git grep -n "growth99" -- ':!growth99'
   git diff --stat upstream/main -- . ':!growth99'
   ```

   The second command must list only the files in CUSTOMIZATIONS.md.

4. Install, typecheck and test (Node 24, pnpm 10):

   ```sh
   pnpm install --frozen-lockfile
   pnpm exec tsc -p tsconfig.server.json
   pnpm exec tsc -b
   pnpm exec vitest run growth99 src/components/settings scripts/testing/index-route-ratchet.test.ts
   ```

   A failure in `growth99/` after an upstream update usually means upstream renamed something the hook in
   `server/index.ts` passes (`broadcast`, `publicGroupState`, `audienceChanged`, `signInAllowList`, `adminActorFor`,
   `appendAdminAction`, `ROUTES`, `store`). Fix the hook call, not the upstream code.

5. Build the Docker image from the merged code and deploy it. The image is built the same way as upstream's (see
   [docs/self-hosting.md](../docs/self-hosting.md)); `growth99/` is included automatically.

6. Push `main`.

## Upstream features to watch

- **Bot visibility** (`server/bot-visibility.ts`, "Who can see a bot" in `docs/self-hosting.md`). Department access
  writes the bots' `visibility` field. If upstream changes what that field means, re-read
  `growth99/server/department-access/` and run its tests.
- **Departments** (`store.sections`, `server/section-context.ts`). Department access keys roles by department name and
  follows renames.
