# Releasing

For a normal release, run **Actions → Prepare next release → Run workflow** and
choose a patch, minor, or custom version. It opens a tiny version-bump PR;
merging that PR automatically starts **Release** and assembles a draft from the
exact merge commit. Review and publish the draft when it is ready.

The existing **Actions → Release → Run workflow** button remains available for
reruns and recovery. It
builds macOS (arm64 + x64, signed, notarized, stapled), Windows, and Ubuntu
from a single pinned commit, verifies every artifact the way a user would
receive it, and assembles the canonical draft in
[OpenMausBot releases](https://github.com/milind-soni/OpenMausBot/releases).
The exact same assets are also staged in the public legacy releases repo so
installed builds from 0.1.46 and earlier can update across the repository
migration.

Tick **publish** to publish and verify the canonical release first, then make
the identical legacy updater bridge visible. Leave it unticked to review the
canonical draft; when you publish that draft in GitHub's UI, the **Sync
published release** workflow
verifies and publishes its legacy mirror automatically. Never publish only the
legacy draft.

The release commit must have passed CI on every platform: the **CI passed on
the release commit** job waits (while the platforms build) for a ci.yml run
whose `CI` check passed with every Linux, Windows and macOS shard, on the
pinned commit or a commit with the same tree, and stops the release before any
draft if the commit's CI failed. A push to main runs the Linux shards only, so
unless the release branch's own CI (started by **Prepare next release**) or a
nightly run covered the same tree, the job runs the full CI on the commit
itself on a temporary `release-ci/v<version>` branch, which takes about as
long as the platform builds. After a flaky failure, re-run the failed CI jobs;
a release still waiting picks up the new attempt, and a release that already
stopped needs only `gh run rerun <id> --failed`. `ship_without_ci` skips the
wait, for emergencies only. See [CI job selection](ci.md#main-and-releases).

The workflow refuses to overwrite an already-published version. Manual Release
runs still require `package.json`'s version to be bumped on the selected ref.
A release is rejected if any installer, stable download
name, updater feed, blockmap, size, or digest is absent or inconsistent.

GitHub generates the release body from pull requests since the previous
canonical tag. The docs changelog combines published canonical releases with
the legacy archive into one complete history and caches it for five minutes.
Configure the optional Vercel hook below to rebuild the docs immediately after
publication; otherwise the live cache or the next normal docs deployment
refreshes it.

Once a release is published, add its notes to the Announcements page's list with
`node scripts/release-notes-feed.mjs <version> <notes.md> --date <publishedAt>`
and merge that change ([Announcements](announcements.md#what-each-release-brought)).

## Data format and rollback

Each release records the data-folder formats it writes and reads:
**Prepare next release** resolves the latest published (non-draft,
non-prerelease) stable release and runs `scripts/record-data-format.mjs --published`,
refusing the bump if `DATA_FORMAT` would skip past an unpublished reader and
writing `server/data-format-released.json` into the version-bump commit. The
next release's changes are tested against that record, so a version never
writes data the last published release cannot read
([CONTRIBUTING.md, "Changing how data is stored"](../CONTRIBUTING.md#changing-how-data-is-stored)).
A version bump made by hand needs the same command, or
`server/data-format.test.ts` fails on the mismatched version.

## Promote a release to stable

Self-hosted servers do not follow the newest release: they follow `stable`.
A release becomes stable only after our own Clouds have run it for 48 hours.
Then run **Actions → Promote to stable → Run workflow** with the version
(`X.Y.Z`) and tick that the 48 hours are done.

The workflow builds nothing. It:

1. refuses a version that is not a published, full release, or that was
   published less than 48 hours ago (`urgent` skips the wait, for a fix that
   cannot wait);
2. checks that the release's server image has `linux/amd64` and `linux/arm64`,
   and reads its digest and the Cloud home image's;
3. refuses to move stable back to an older version unless `allow_older` is
   ticked;
4. moves the `stable` tag of `ghcr.io/milind-soni/openmausbot` and of
   `ghcr.io/milind-soni/openmausbot-cloud-home` to those digests;
5. commits `stable.json` (version, both images by digest, and every version
   that was stable in the last 90 days) to the `channels` branch. When that
   fails after the tags moved, the tags are put back to the digests the
   published record still names.

It reads the current record before it writes the next one. Only a `channels`
branch that does not exist counts as "no record yet"; any other failure to read
it stops the run, so a network error never skips the move-back check or drops
the history.

Servers read
`https://raw.githubusercontent.com/milind-soni/OpenMausBot/channels/stable.json`:
the update check (`server/update-check.ts`) for the version, and
`deploy/update.sh` for the image to pull. `latest` still follows `main` and is
never moved by this workflow. Running it again with the same version changes
nothing, and repairs a run that stopped between the tag and the record.
Until a first version is promoted, both fall back to the newest release. The
`channels` branch is written only by this workflow; do not edit it by hand.
The checks live in `scripts/stable-channel.mjs`.

### How a server takes an update

One routine, in the two places that can run it. A server cannot replace its
own container, so neither is the server process: a connected server's update
is the connector's `update` job, and a standalone Docker Compose install's is
`deploy/update.sh`, run on the host by its owner. They are two programs (the
connector drives a container it made itself through the Docker API and has no
shell; a Compose install has to be swapped by `docker compose` on the host),
held to the same steps and the same promises:

| Step | Connector (`connector/src/home.ts`) | Standalone (`deploy/update.sh`) |
| --- | --- | --- |
| Image by digest, before anything stops | `ensureImage`, `checkImage` | `docker pull` of the record's `…@sha256:…` |
| Room for the copy | `ensureRoomForCopy` | `room_for_copy` |
| Stop, copy `/data` aside | `stopAndCopy` → volume `mausbot-snapshot` | `stop_server` (checked stopped), `copy_aside` → a new volume `<project>_data-before-update-<time>`, compared with the data file by file; the copy before it is removed only then |
| Never older | the update runner refuses an older image (exit 5) | `older_reason`: by the version the server reports; exit 5 unless `--allow-older` |
| Start the new image | `createContainer`, `startHome` | `OMB_IMAGE` in `.env`, `docker compose up -d` |
| Healthy, and bots can start | signed health report names the image; the bot box still passes every check it passed before | `/api/health` three times running, the version it reports, `openmausbot doctor` if it passed before, Caddy |
| On failure | `rollBack`: old image and the copy, reply `update_rolled_back` | `roll_back`: the copy (into a new folder, checked, then swapped in), `.env` and the old image, exit 1 with the reason; a restore that fails keeps the journal, exit 2 |
| Interrupted | the operation in `home.json`; `recover` at the next start | `.update/journal`; a hangup is ignored, Ctrl-C undoes at once, and the next run keeps a healthy new version or asks before it puts data back |
| Run twice | a job id is answered again, never run again | "already runs …, nothing to do" |

`connector/test/home.test.ts` and `connector/e2e/run.sh` hold the connector to
this; `scripts/testing/deploy-update.test.ts` holds the script to it. A change
to one side's steps belongs in the other too.

## Updater migration invariant

`app-update.yml` is baked into every packaged desktop app. Builds through
0.1.46 point to `milind-soni/openmausbot-releases`; newer builds point to
`milind-soni/OpenMausBot`. For that reason:

1. Every new release is published byte-for-byte to both repositories during
   the bridge period.
2. `openmausbot-releases` must stay public. Do not delete its final bridge
   release, feeds, or assets.
3. README and docs downloads point at the canonical repo, while the legacy
   mirror exists only for installed updater clients and historical releases.

The npm package is published separately and its versioned `.tgz` is attached
only to the canonical release. It is not a desktop updater artifact; the
mirror checks permit that one extra file while still verifying the complete,
byte-identical desktop asset set.

## SDK package on npm

`@mausbot/sdk` (`packages/mausbot-sdk`) is released on its own, separately from
the app. Push a tag `mausbot-sdk-v<version>` whose version equals
`packages/mausbot-sdk/package.json`'s, and
`.github/workflows/mausbot-sdk.yml` builds it, runs the platform tests,
installs the packed tarball in an empty project, and publishes that tarball
with `npm publish --access public --provenance`. A version with a hyphen
(`0.2.0-rc.4`) gets the dist-tag `next`; a plain version gets `latest`. A
version npm already has stops the run before anything is sent. Run the
workflow by hand for a dry run; it publishes from a manual run only on a
`mausbot-sdk-v*` tag with "dry run" unticked. It does not create a GitHub
release: the `mausbot-sdk-v0.2.0-rc.1` to `rc.3` prereleases, with their
tarballs, were made by hand.

Until a plain version is out, clients install the newest prerelease with
`npm install @mausbot/sdk@next`. A bare `npm install @mausbot/sdk` follows
`latest`, which this workflow moves only for a plain version.

The workflow holds no npm token. npm trusts it through GitHub's OIDC token
([trusted publishing](https://docs.npmjs.com/trusted-publishers)), which needs
this one-time setup by an owner on npmjs.com:

1. **Account.** Sign in to npmjs.com with the account that will own the
   package, with two-factor authentication on.
2. **Organisation.** Profile picture → **Add an Organization** → name
   `mausbot` → the free **Unlimited public packages** plan → **Create**. The
   organisation's name is the package scope
   ([docs](https://docs.npmjs.com/creating-an-organization)).
3. **First publish, by hand.** npm can only trust a workflow for a package
   that already exists: "The package you're configuring must already exist on
   the npm registry" ([npm trust](https://docs.npmjs.com/cli/v11/commands/npm-trust)).
   The trusted-publishers page itself says nothing either way, and its setup
   lives in the package's own settings. So publish the version that is already
   released on GitHub, from your own machine, once:

   ```sh
   mkdir sdk-first && cd sdk-first
   gh release download mausbot-sdk-v0.2.0-rc.3 -R milind-soni/OpenMausBot \
     -p mausbot-sdk-0.2.0-rc.3.tgz -p SHA256SUMS
   shasum -a 256 -c SHA256SUMS
   npm login
   npm publish ./mausbot-sdk-0.2.0-rc.3.tgz --access public --tag next
   npm dist-tag ls @mausbot/sdk
   ```

   npm 11 refuses a prerelease without `--tag`. This version has no
   provenance (only a CI publish can have it), and the workflow can never
   publish 0.2.0-rc.3 again. `npm dist-tag ls` shows where `latest` points
   after a first publish under `next`.
4. **Trust the workflow.** npmjs.com → **Packages** → `@mausbot/sdk` →
   **Settings** → **Trusted publishing** → **GitHub Actions**: organization or
   user `milind-soni`, repository `OpenMausBot`, workflow filename
   `mausbot-sdk.yml`, environment empty. Every field is case-sensitive and npm
   does not check them when you save. Under **Allowed actions** tick direct
   **`npm publish`**: a configuration created since Sep 3, 2026 allows only
   `npm stage publish` unless you do, and this workflow runs `npm publish`.
   The same from a terminal with npm 11.15 or later:
   `npm trust github @mausbot/sdk --file mausbot-sdk.yml --repo milind-soni/OpenMausBot --allow-publish`.
5. **Publish once from CI within two days.** "A newly created trusted
   publisher configuration must complete its first successful publish within 2
   days"; after that it expires and can no longer be used or edited, so
   delete it and add it again. Raise
   `packages/mausbot-sdk/package.json` to the next version (`0.2.0-rc.4`),
   merge, and push `mausbot-sdk-v0.2.0-rc.4` on that commit.
6. **Then shut the token door.** Package → **Settings** → **Publishing
   access** → **Require two-factor authentication and disallow tokens**. The
   trusted publisher keeps working; tokens stop.

A failed publish leaves nothing behind: rerun the workflow by hand on the same
tag with "dry run" unticked.

## Why the gates exist

Each verification step in `release.yml` maps to a real incident from the
hand-cut releases (0.1.15–0.1.25): stale build output breaking the code
signature, a bare import killing the packaged server on launch while every
check stayed green, helper paths resolving outside the app after bundling,
stapling silently invalidating every published hash, and a finished release
sitting invisible as a draft. Don't remove a gate without reading the comment
above it.

## Bundled browser gates

Desktop builds also stage a pinned engine and Chromium Headless Shell before
packaging. Pre-signing checks validate complete resources and upstream hashes;
native browser smoke tests and macOS signature checks run on the packaged
output. See [browser packaging](browser-packaging.md) for update ownership,
license provenance and Linux sandbox constraints. Missing browser resources
must fail the build, not ship an installer that downloads them on first use.

## One-time setup: release secrets

Set these in **OpenMausBot → Settings → Secrets and variables → Actions**.

The **Prepare next release** workflow also needs
**Settings → Actions → General → Workflow permissions → Allow GitHub Actions
to create and approve pull requests** enabled. The workflow only creates the
version PR; it never approves or merges it.

### 1. `MAC_CERT_P12_BASE64` + `MAC_CERT_PASSWORD`

The Developer ID Application certificate, exported from the Mac that
currently signs releases:

```sh
# Keychain Access → My Certificates → "Developer ID Application: Milind Soni
# (993D98NH4J)" → right-click → Export… → .p12 with a strong password, then:
base64 -i DeveloperID.p12 | pbcopy   # → MAC_CERT_P12_BASE64
# the export password             → MAC_CERT_PASSWORD
```

### 2. `APPLE_API_KEY_P8_BASE64` + `APPLE_API_KEY_ID` + `APPLE_API_ISSUER_ID`

An App Store Connect API key for notarization (better than an app-specific
password for CI — revocable, scoped, no 2FA dance):

1. [App Store Connect → Users and Access → Integrations → App Store Connect API](https://appstoreconnect.apple.com/access/integrations/api)
2. Generate a **Team Key** with the **Developer** role
3. Download the `.p8` (one chance only), note the Key ID and Issuer ID

```sh
base64 -i AuthKey_XXXXXXXX.p8 | pbcopy   # → APPLE_API_KEY_P8_BASE64
```

### 3. `RELEASES_PAT`

A fine-grained personal access token that lets the workflow write to the
legacy updater mirror: **GitHub → Settings → Developer settings →
Fine-grained tokens** → repository access: only `openmausbot-releases` →
permissions: **Contents: Read and write**. Set a long expiry and a calendar
reminder. The canonical release uses the workflow's scoped `GITHUB_TOKEN` and
does not need a PAT.

### 4. Optional `DOCS_DEPLOY_HOOK_URL`

In Vercel, open the docs project and create a **Deploy Hook** for its production
branch. Store that private URL as the `DOCS_DEPLOY_HOOK_URL` repository secret.
Publishing a release then requests a fresh docs deployment so the generated
changelog appears immediately. Do not put the hook URL in source control.

### Local fallback

The hand-cut path still works when Actions is down or a release needs
surgery: `pnpm package:mac`, gate with `codesign --verify --deep --strict`,
notarize with the local keychain profile (`xcrun notarytool submit …
--keychain-profile AC_PASSWORD`), staple, re-zip, regenerate blockmaps and
`node scripts/regenerate-mac-feed.mjs`, upload the identical complete asset set
to both repositories, publish and verify the canonical release before the
legacy mirror, and always verify the published bytes against the published feed
by downloading them back.
