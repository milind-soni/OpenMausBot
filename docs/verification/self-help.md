# Bots that know OpenMausBot

Run the isolated recipe:

```sh
pnpm exec vitest run server/self-help.e2e.test.ts
pnpm exec vitest run server/self-help.test.ts server/self-doctor.test.ts server/host/self-help-host.test.ts server/app-settings/self-help.test.ts server/drivers/agents-app-settings-tool.test.ts server/self-help-features.test.ts
```

The e2e test starts its own temporary server with the scripted Claude fixture,
puts its one bot on Full access on disk, and drives `app_settings` through the
real injected agents proxy. Nothing touches live app data.

## What it checks

- **The tool.** `app_settings` opens with when to use `about`, and that line is
  in the turn's tool cues. `about` starts with this version and carries the
  `openmausbot-docs` guide's table of which page answers what, never its
  directions to the data folder's files. `doctor` reports engines and the data folder, and
  changes nothing: `config.json` and `doctor-backups/` are the same after it.
- **Who sees what** (`server/host/self-help-host.test.ts`). A turn that is not the
  owner's own sees only its bot, that bot's engine and its person's computers; the
  disk, data folder and other places checks are not run for it, and the settings
  check looks only at that bot. No
  secret's value, from config, the environment or an engine's reason, is in the
  report.

## Limits

The scripted engine stands in for the model. Whether a real model reaches for
`about` and `doctor` at the right times is `evals/tool-cues` (needs
`OMB_EVAL_LIVE=1` and a real engine).
