# Ritmo deployment look

`brand.json` is the company configuration for OpenMausBot's existing
`whitelabel` deployment theme support. It contains the deployment-default
`ThemeFile` directly; no additional palette format or renderer change is
needed. The configuration keeps the bundled Geist fonts, existing logos and
icons, semantic status colors, bot identity colors, typography, spacing, and
interaction styling.

## Deploy

A server with the `whitelabel` entitlement can load the file either by copying
it to `brand.json` in its OpenMausBot data directory (`OMB_DATA_DIR`, or the
`/data` volume in Docker), or by setting an absolute path:

```sh
export OMB_BRAND_FILE=/absolute/path/to/company/ritmo/brand.json
```

Restart is not required: the server reads the file for each brand request, so
reload the app after changing it. The app fetches the configuration before its
first paint. An invalid file or missing entitlement leaves the built-in brand
and look in place and reports the reason in `/api/brand` and the startup log.

The Ritmo theme follows the person's Light/Dark choice. An explicitly selected
personal theme takes precedence over this deployment default. **Take off** and
**Reset look** reveal the Ritmo default again; `?safe-look` retains only the
built-in recovery skin for that tab.

## Validate

From the repository root, with the repository's pinned dependencies already
installed:

```sh
pnpm exec vitest run --config company/ritmo/vitest.config.mjs
pnpm exec vitest run \
  server/brand.test.ts \
  src/lib/brand.test.ts \
  src/lib/theme/palette.test.ts \
  src/lib/theme/runtime.dom.test.ts
pnpm check:contrast
```

The company test validates the JSON through both generic theme validators and
the licensed brand loader, checks the Ritmo color contrast pairs, and exercises
deployment/default, personal-theme precedence, reset, dark mode, and safe-look
behavior. The generic contrast command checks the built-in skins; the company
test separately measures the configured Ritmo roles.

## Packaging boundary

This configuration does not rename native bundles, installers, helpers,
permission prompts, or protocol handlers, and it does not replace application,
tray, talk-panel, manifest, or touch icons. Those remain separate customer
packaging and asset tasks. No remote font or image is loaded by this file.
