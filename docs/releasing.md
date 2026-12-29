# Releasing

For a normal release, run **Actions → Prepare next release → Run workflow** and
choose a patch, minor, or custom version. It opens a tiny version-bump PR;
merging that PR automatically starts **Release** and assembles a draft from the
exact merge commit. Review and publish the draft when it is ready.

The existing **Actions → Release → Run workflow** button remains available for
reruns and recovery. It
builds macOS (arm64 + x64, signed, notarized, stapled), Windows, and Ubuntu
from a single pinned commit (Apple notarizes the four macOS files at the same
time, `scripts/notarize-mac.mjs`), verifies every artifact the way a user would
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

After publishing a stable desktop release, update `Casks/openmausbot.rb` with
its version and the SHA-256 digests for the versioned arm64 and x64 DMGs. The
cask serves new Homebrew installs. Installed copies receive updates through
OpenMausBot's desktop updater.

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

The npm publish waits for your approval in the `npm-release` environment, which
takes only `v*` tags. **Approve it once the release commit is on `main`**: the
job refuses a commit that `main` doesn't contain. If you approved too early, run
the failed job again after the commit lands. The package's trusted publisher on
npmjs.com must name the same environment: workflow `npm-package.yml`,
environment `npm-release`.

## SDK package on npm

`@mausbot/sdk` (`packages/mausbot-sdk`) is released on its own, separately from
the app, by `.github/workflows/mausbot-sdk.yml`. Publishing stays disabled until
the repository variable `MAUSBOT_SDK_PUBLISH_ENABLED` is set to `true`.
Enable it only after configuring the protected `npm-sdk` environment and
npm trusted publishing as described below. Tests and dry runs work without it.

Push a tag
`mausbot-sdk-v<version>` on a commit that is already on `main`, where
`<version>` equals `packages/mausbot-sdk/package.json`'s version. The workflow
then:

- builds the package, runs the platform tests, and installs the packed tarball
  in an empty project;
- checks the registry and runs `npm publish --dry-run`, in a job with no
  publishing rights;
- waits for your approval in the `npm-sdk` environment, then publishes that
  same tarball with `npm publish --access public --provenance`.

A tag on a commit that is not on `main` stops before anything is built. A
version with a hyphen (`0.2.0-rc.5`) is published under the dist-tag `next`.
A plain version gets `latest`, applied by npm itself, which refuses to move
`latest` back below a higher version. A version npm already has stops the run
before anything is sent. Run the workflow by hand for a dry run. A manual run
publishes only on a `mausbot-sdk-v*` tag with "dry run" unticked, which is how
to retry a tag whose publish step failed (it asks for approval again). The
workflow does not create a GitHub release: the `mausbot-sdk-v0.2.0-rc.1` to
`rc.3` prereleases, with their tarballs, were made by hand.

**What `latest` points at.** CI never points `latest` at a prerelease. A
package's very first publish, though, very likely sets `latest` as well, even
with `--tag next`. npm's documentation does not say this, but the registry
records of new packages show it. So after the hand publish below, `latest` is
probably 0.2.0-rc.3, and it stays there while CI publishes rc.5, rc.6 and so
on under `next`. Until a plain version exists, a bare
`npm install @mausbot/sdk` gets whatever `latest` points at, and
`npm install @mausbot/sdk@next` gets the newest prerelease. To make the bare
install get the newest one, run
`npm dist-tag add @mausbot/sdk@<version> latest` by hand after each release
candidate (it asks for your 2FA code), and check with
`npm dist-tag ls @mausbot/sdk`. Leaving `latest` on the old version is also a
choice.

**Why the environment.** npm's trusted publisher matches only the GitHub user,
repository, workflow file and environment, not the branch or tag. Without the
environment, anyone with write access could copy the workflow onto a branch and
publish from there. With it, npm accepts only runs in `npm-sdk`, and GitHub lets
only `mausbot-sdk-v*` tags into that environment, after your approval.

### One-time setup, in this order

Sources: [trusted publishing](https://docs.npmjs.com/trusted-publishers),
[`npm trust`](https://docs.npmjs.com/cli/v11/commands/npm-trust),
[organisations](https://docs.npmjs.com/creating-an-organization),
[GitHub environments](https://docs.github.com/en/actions/how-tos/deploy/configure-and-manage-deployments/manage-environments),
[tag rulesets](https://docs.github.com/en/repositories/configuring-branches-and-merges-in-your-repository/managing-rulesets/creating-rulesets-for-a-repository).
Menu names marked *(unverified)* are not quoted in those pages.

1. **Merge** this workflow to `main`.
2. **GitHub: environment and tag ruleset.** Do this before the first tag:
   a run that names an environment that does not exist creates it with no
   protection.
   - Repository **Settings** → **Environments** → **New environment**, name
     `npm-sdk`. Tick **Required reviewers** and add yourself. Leave **Prevent
     self-review** unticked, since you push the tag and approve the run
     yourself. Under **Deployment branches**, choose **Selected branches and
     tags** → **Add deployment branch or tag rule** → **Ref type** Tag, name
     pattern `mausbot-sdk-v*` → **Add rule**. Save *(unverified: the save
     button's label)*.
   - **Settings** → **Rulesets** → **New ruleset** → **New tag ruleset**. Name
     it `sdk-release-tags` and set enforcement to **Active**.
     - **Add bypass**: add the repository admin role, so only admins may create
       these tags.
     - **Target tags** → **Add a target**: include the pattern
       `mausbot-sdk-v*`.
     - Under **Tag protections**, tick **Restrict creations**, **Restrict
       updates** and **Restrict deletions**.
     - Click **Create**.
3. **npm: sign in and create the organisation.** Sign in to npmjs.com with
   two-factor authentication on. Then profile picture → **Add an
   Organization** *(unverified wording)*, name `mausbot`, the free **Unlimited
   public packages** plan, **Create**. The organisation's name is the package
   scope.
4. **First publish, by hand.** npm can only trust a workflow for a package
   that already exists: "The package you're configuring must already exist on
   the npm registry" (`npm trust` page). Publish the rc.3 tarball that is
   already released on GitHub, from your own machine. Its bytes are already
   public, and npm's rc.3 then equals GitHub's rc.3:

   ```sh
   mkdir sdk-first && cd sdk-first
   gh release download mausbot-sdk-v0.2.0-rc.3 -R milind-soni/OpenMausBot \
     -p mausbot-sdk-0.2.0-rc.3.tgz -p SHA256SUMS
   shasum -a 256 -c SHA256SUMS
   npm login
   npm publish ./mausbot-sdk-0.2.0-rc.3.tgz --access public --tag next
   npm dist-tag ls @mausbot/sdk
   ```

   npm 11 refuses a prerelease without `--tag`. This version has no provenance
   (only a CI publish can have it), and CI can never publish 0.2.0-rc.3 again.
   Expect `next`, and very likely `latest`, on 0.2.0-rc.3.
5. **Raise the version.** Set `packages/mausbot-sdk/package.json` to
   `0.2.0-rc.5` in a pull request and merge it when green. Optionally run the
   workflow by hand on `main` as a dry run.
6. **Only now, add the trusted publisher.** A new one that has not published
   within 2 days expires and can no longer be used or edited; you would have to
   delete it and add it again (`npm trust list @mausbot/sdk` shows its ID,
   `npm trust revoke @mausbot/sdk --id=<id>` deletes it). Package page →
   **Settings** → **Trusted Publisher** → **GitHub Actions** *(unverified
   wording: npm's page calls the section "Trusted Publisher", with a "Select
   your publisher" choice)*. Fill in exactly, since every field is
   case-sensitive and npm does not check them when you save:
   - Organization or user: `milind-soni`
   - Repository: `OpenMausBot`
   - Workflow filename: `mausbot-sdk.yml`
   - Environment name: `npm-sdk`
   - Allowed actions: tick **`npm publish`**. A configuration created since
     Sep 3, 2026 otherwise allows only `npm stage publish`, and this workflow
     runs `npm publish`.

   The same from a terminal with npm 11.15 or later:

   ```sh
   npm trust github @mausbot/sdk --file mausbot-sdk.yml --repo milind-soni/OpenMausBot --env npm-sdk --allow-publish
   ```

7. **Tag and approve.** On the merged `main` commit that carries rc.5:

   ```sh
   git tag mausbot-sdk-v0.2.0-rc.5 <merged main commit>
   git push origin mausbot-sdk-v0.2.0-rc.5
   ```

   Then open the run under Actions, wait for "publish to npm" to ask for the
   `npm-sdk` deployment, and approve it. Do this first publish within the 2 days
   of step 6. Later ones can wait up to four weeks for your approval: the built
   package is kept for 30 days. Reject a run that still waits once a newer
   version is tagged, because approving it would move `next` back.
8. **Verify.** Run `npm dist-tag ls @mausbot/sdk`: `next` should be on
   0.2.0-rc.5. Run `npm view @mausbot/sdk@0.2.0-rc.5 dist.attestations`: it
   should print a provenance attestation, and the package page shows its
   provenance *(unverified wording)*.
9. **Optionally move `latest`.** Run
   `npm dist-tag add @mausbot/sdk@0.2.0-rc.5 latest`, then
   `npm dist-tag ls @mausbot/sdk` (see "What `latest` points at" above).
   Repeat after each release candidate if you want bare installs to follow.
10. **Close the token door.** Package **Settings** → **Publishing access** →
    **Require two-factor authentication and disallow tokens** → **Update
    Package Settings**. The trusted publisher keeps working; tokens stop. Then
    run `npm logout` on the machine you used in step 4.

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
