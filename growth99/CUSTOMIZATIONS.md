# Upstream files that Growth99 changes

Every upstream file this fork edits, and why. Keep each edit a hook marked with `growth99:`. When an upstream
merge conflicts, these are the only places to look. After the merge, check that each hook below is still there
(`git grep -n "growth99"`).

| File | Hook | Why |
| --- | --- | --- |
| `server/index.ts` | `import { installGrowth99 } …` appended to the end of the last import line (the `thread-presence.ts` one); `/* growth99: … */ installGrowth99({ … });` at the start of the `ROUTES.push(createDataRoutes({` line. Both share existing lines on purpose: upstream's `scripts/testing/file-size-ratchet.test.ts` forbids `server/index.ts` from growing by even one line. | Registers every Growth99 server feature: routes, store listeners. The call passes the store, the routes table, the data folder, `signInAllowList`, `broadcast`/`publicGroupState`/`audienceChanged` (tell open apps that who sees a bot changed) and `appendAdminAction` (Settings → Activity). If upstream renames one of these, rename it in the call. |
| `src/components/settings/pages/DataPages.tsx` | One `import { DepartmentAccessCard } …`; one JSX line under the Members group in `PeoplePage`. | Shows Settings → People → Department access to admins on a self-hosted server. |
| `tsconfig.server.json` | `"growth99/server"` in `include`. | Typechecks the server customizations and their tests. |
| `tsconfig.json` | `"growth99/src"` in `include`. | Typechecks the UI customizations. |
| `vite.config.ts` | `"growth99/**/*.test.ts"` in the test `include` list. | Runs the customizations' tests with `vitest`. |
| `AGENTS.md` | A "Growth99 fork" section at the end. | Points coding agents at `growth99/README.md` first. |
| `CLAUDE.md` (new file at the root; upstream has none) | Imports `AGENTS.md` and `growth99/README.md`. | Claude Code reads `CLAUDE.md`, not `AGENTS.md`. If upstream adds its own root `CLAUDE.md`, keep theirs and add the `growth99/README.md` line. |

No other upstream file is changed. The Dockerfile copies the whole repository (`COPY . .`), and the server bundle
follows imports, so `growth99/` is in the image without any Docker change.
