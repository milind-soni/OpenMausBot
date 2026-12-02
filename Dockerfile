# OpenMausBot harness server — hosted/self-hosted tenant image, and the
# OMB Cloud Pro home machine (docs/cloud-pro.md).
#
# Build the renderer + the self-contained server bundle, then ship only those
# artifacts on a slim Node runtime. The runtime stage holds what changes
# rarely (Chrome's libraries, agent-browser and its Chrome), and each image
# adds its engine CLIs before the app files, which change with every commit:
# a code-only change rebuilds only the small app layers, so a pull downloads
# only those. The server keeps binding 127.0.0.1 inside the container (the
# loopback-trust invariant is the auth model); deploy/docker-compose.yml puts
# Caddy in the same network namespace to terminate TLS and authentication at
# the edge.
#
#   docker build -t openmausbot .
#   docker build --build-arg ENGINES="@anthropic-ai/claude-code @openai/codex" -t openmausbot .
#   docker build --target cloud-home -t omb-cloud-home .
#   docker buildx build --platform linux/arm64 -t openmausbot .   # Raspberry Pi 4/5, ARM servers
#
# HOME is the /data volume, so engine CLI logins (~/.claude, ~/.codex, ~/.grok,
# ...) and OpenMausBot's own state (~/.openmausbot) persist across container
# restarts.
#
# The bots' browsers, engines and shells leave exited processes for an init to
# collect (docs/browser-packaging.md, "Process hygiene"). The server image
# brings its own, tini, as its entrypoint: a container platform runs an image
# with no `--init`, and Node as PID 1 waits only for its own children, so the
# rest stay as zombies until the container's pids limit refuses every spawn.
# The compose files' `init: true` on top of it is harmless. The Cloud home
# image has the same entrypoint: a host that starts it with a plain
# `docker run` gives it no init, and under Fly's own init tini collects as a
# subreaper. Chrome keeps its shared memory out of a small /dev/shm by itself
# (server/browser/chrome/shm.ts).

FROM caddy:2.10.2 AS edge
# Official Caddy carries a privileged-port file capability. The Cloud home's
# edge uses the unprivileged 8080, and a plain copy to a fresh inode drops the
# capability (and the build user's ownership).
RUN cp /usr/bin/caddy /caddy

# The Cloudflare tunnel's connector, for a Cloud home on a server with no
# inbound port: the release pinned in scripts/prepare-cloudflared.mjs, checked
# against its digest and run once on the image's own CPU before it is copied.
FROM node:24-bookworm-slim AS tunnel
COPY scripts/prepare-cloudflared.mjs /stage/prepare-cloudflared.mjs
RUN node /stage/prepare-cloudflared.mjs --current --root /stage \
 && cp /stage/dist-native/cloudflared/linux-*/cloudflared /cloudflared

# The JavaScript build is the same for every CPU, so it runs once on the build
# host's own; only the Data engine's native tree below follows the image's CPU.
FROM --platform=$BUILDPLATFORM node:24-bookworm-slim AS build
WORKDIR /src
# pinned to package.json#packageManager; corepack is being removed from Node
RUN npm install -g pnpm@10.33.0 --no-audit --no-fund
# The image never runs Electron, so skip its ~100MB postinstall download.
ENV ELECTRON_SKIP_BINARY_DOWNLOAD=1
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
# every workspace member's manifest must exist before install resolves the lockfile
COPY apps/docs/package.json ./apps/docs/package.json
COPY cloudflare/control-plane/package.json ./cloudflare/control-plane/package.json
# package.json's `prepare` runs during install. The script itself is written to
# no-op without a .git (it exits 0 here), but node still has to be able to LOAD
# it, and .dockerignore keeps .git out — so copy it in before install or the
# whole build dies on MODULE_NOT_FOUND.
COPY scripts/install-git-hooks.mjs ./scripts/install-git-hooks.mjs
RUN pnpm install --frozen-lockfile
COPY . .
# The Cloud home runs these as root, so nobody else may write them. The web app's
# build needs more heap than Node gives itself on a 4 GB server, where it ran out
# of memory: a fixed limit, which such a server meets with swap (docs/deploy-vps.md).
RUN pnpm build:server && NODE_OPTIONS=--max-old-space-size=6144 pnpm exec vite build && chmod -R go-w dist dist-server skills
# The Data engine's native modules (server/data/engine.ts), staged like the
# desktop app's extraResources for the image's CPU (amd64 -> x64, arm64), into
# one tree the runtime stages copy. pnpm installed both CPUs' packages
# (pnpm-workspace.yaml supportedArchitectures).
ARG TARGETARCH
RUN arch=x64 && if [ "$TARGETARCH" = arm64 ]; then arch=arm64; fi \
  && OMB_DUCKDB_ARCH=$arch node scripts/prepare-duckdb.mjs \
  && mv "dist-native/duckdb/linux-$arch" dist-native/duckdb/target && chmod -R go-w dist-native/duckdb

FROM node:24-bookworm-slim AS runtime
# Install Chrome's Bookworm libraries directly: agent-browser --with-deps
# invokes sudo even as root, and this image deliberately does not ship sudo.
# git + openssh-client: agent CLIs shell out to git, and the VPS desktop reaches
# servers over ssh; curl backs the healthcheck. tini is
# the server image's init, and what its launcher falls back to as PID 1.
RUN apt-get update \
  && apt-get install -y --no-install-recommends ca-certificates curl git openssh-client tini \
    libxcb-shm0 libx11-xcb1 libx11-6 libxcb1 libxext6 libxrandr2 \
    libxcomposite1 libxcursor1 libxdamage1 libxfixes3 libxi6 libgtk-3-0 \
    libpangocairo-1.0-0 libpango-1.0-0 libatk1.0-0 libcairo-gobject2 \
    libcairo2 libgdk-pixbuf-2.0-0 libxrender1 libasound2 libfreetype6 \
    libfontconfig1 libdbus-1-3 libnss3 libnss3-tools libnspr4 \
    libatk-bridge2.0-0 libdrm2 libxkbcommon0 libatspi2.0-0 libcups2 \
    libxshmfence1 libgbm1 fonts-noto-color-emoji fonts-noto-cjk fonts-freefont-ttf \
  && rm -rf /var/lib/apt/lists/* \
  && useradd --create-home --home-dir /data --shell /bin/bash maus
# The bots' browser (docs/plans/browser-engine.md): the pinned agent-browser
# and a Chrome for Testing with its libraries, so a server bot can browse.
# Pin here and in server/browser-engine-release.ts together.
ARG AGENT_BROWSER_VERSION=0.39.0
# `agent-browser install` fetches Chrome for Testing's last-known-good Stable;
# the publish job passes that version so a Chrome release rebuilds this layer.
ARG CHROME_CACHE_TAG=""
# Chrome for Testing has no Linux ARM64 build, so an arm64 image takes
# Debian's Chromium instead, linked at the same path; the publish job passes
# its newest bookworm version so a Debian security update rebuilds it too.
# A browser on a private display reads Chrome's lock-down policy from a folder
# its own mount namespace covers (server/browser/desktop/policy.ts); Debian's
# Chromium makes no /etc/chromium/policies, so the image does.
ARG CHROMIUM_CACHE_TAG=""
ARG TARGETARCH
# The global link must be the native binary for this platform (agent-browser's
# postinstall points it there); the other platforms' binaries are never run.
RUN echo "agent-browser ${AGENT_BROWSER_VERSION}, Chrome for Testing ${CHROME_CACHE_TAG:-Stable}, Debian Chromium ${CHROMIUM_CACHE_TAG:-latest}" \
  && npm install -g --cache /tmp/npm-cache agent-browser@${AGENT_BROWSER_VERSION} --no-audit --no-fund \
  && if [ "$TARGETARCH" = arm64 ]; then \
       apt-get update && apt-get install -y --no-install-recommends chromium && rm -rf /var/lib/apt/lists/* \
       && mkdir -p /opt/openmausbot-browser /etc/chromium/policies && ln -s /usr/lib/chromium/chromium /opt/openmausbot-browser/chrome; \
     else HOME=/opt/openmausbot-browser agent-browser install \
       && ln -s /opt/openmausbot-browser/.agent-browser/browsers/chrome-*/chrome /opt/openmausbot-browser/chrome; \
     fi \
  && native="$(readlink -f "$(command -v agent-browser)")" \
  && case "$native" in */agent-browser/bin/agent-browser-linux-*) ;; *) echo "agent-browser is not a native binary: $native" >&2; exit 1;; esac \
  && [ "$(head -c 4 "$native")" = "$(printf '\177ELF')" ] \
  && for binary in "${native%/*}"/agent-browser-*; do [ "$binary" = "$native" ] || rm "$binary"; done \
  && agent-browser --version \
  && rm -rf /tmp/npm-cache /tmp/node-compile-cache
# Keep the baked-in browser outside both root's private home and /data,
# which may be an existing mounted volume. Session state still lives in HOME,
# which each image sets after its last build step, so no build step writes
# into what a fresh volume starts with.
#  OMB_DUCKDB_DIR: the DuckDB binding tree the server requires (no node_modules here).
ENV AGENT_BROWSER_EXECUTABLE_PATH=/opt/openmausbot-browser/chrome \
    OMB_DUCKDB_DIR=/app/duckdb \
    OMB_DATA_DIR=/data/.openmausbot \
    OMB_STATIC_DIR=/app/dist \
    OMB_PORT=8799 \
    OMB_WEBHOOK_PORT=8800 \
    NODE_ENV=production
WORKDIR /app

FROM runtime AS cloud-home
# Tools bots reach for in their shell on a My Cloud: Python, pdftotext and
# unzip (about 28 MB unpacked), and the bot box (server/bot-box): bubblewrap
# runs every bot turn in its own namespaces, socat bridges a box's loopback
# ports to the server's gates. Their own layer, so the Chrome layers beneath
# stay cached. pnpm, so a bot's shell can install what its project asks for.
# Xvnc (TigerVNC, run unmodified as its own process), for browserEngine.cloudDisplay: the bots' Chrome shows its window
# on a private display that the browser panel shows as a remote desktop (server/browser/desktop). It only runs while a
# browser does, and that Chrome alone starts under bubblewrap with Chrome's lock-down policy in its policy folders.
# uv and uvx, so a connector someone runs with uvx comes along when they move here
# (server/cloud-connections.ts) as an npx one does: about 32 MB, on every user's
# PATH and out of the volume. What it downloads lives in the volume's cache.
ARG UV_VERSION=0.13.4
ARG TARGETARCH
RUN apt-get update \
  && apt-get install -y --no-install-recommends python3 poppler-utils unzip bubblewrap socat tigervnc-standalone-server \
  && rm -rf /var/lib/apt/lists/* \
  && HOME=/tmp/omb-build-home npm install -g pnpm@10.33.0 --no-audit --no-fund \
  && uv_arch=x86_64 && if [ "$TARGETARCH" = arm64 ]; then uv_arch=aarch64; fi \
  && mkdir -p /tmp/uv-install \
  && curl -fsSL "https://github.com/astral-sh/uv/releases/download/${UV_VERSION}/uv-${uv_arch}-unknown-linux-gnu.tar.gz" | tar -xz -C /tmp/uv-install --strip-components=1 \
  && install -m 0755 /tmp/uv-install/uv /tmp/uv-install/uvx /usr/local/bin/ \
  && bwrap --version && socat -V | head -1 && test -x /usr/bin/Xvnc && { Xvnc -version 2>&1 | head -1; } && HOME=/tmp/omb-build-home pnpm --version && uv --version | grep -qF "uv ${UV_VERSION}" \
  && rm -rf /tmp/omb-build-home /tmp/uv-install /tmp/node-compile-cache
# Caddy and Grok are pinned, so they sit beneath the engines, which change
# more often.
COPY --from=edge /caddy /usr/local/bin/caddy
COPY --from=tunnel /cloudflared /usr/local/bin/cloudflared
# cloudflared's own user: its token rides its environment, which maus can't read.
RUN useradd --system --no-create-home --home-dir /nonexistent --shell /usr/sbin/nologin omb-tunnel
# Grok Build, the grok.com subscription engine: xAI's own installer, pinned to
# the version the Grok driver is verified against (server/drivers/acp/grok.ts).
# People sign it in from the app with a device code; its login lands in
# ~/.grok on the volume. Only the binary goes to /usr/local/bin, on every
# user's PATH and out of the volume; the installer's PATH links and shell
# setup stay in a throwaway home that the same step removes. If xAI's
# installer cannot be reached, the build fails: an image without Grok would
# offer a sign-in that cannot run. GROK_VERSION= (empty) leaves Grok out on
# purpose.
ARG GROK_VERSION=1.0.41
RUN if [ -n "$GROK_VERSION" ]; then \
      mkdir -p /tmp/grok-install \
      && curl -fsSL https://x.ai/cli/install.sh -o /tmp/grok-install/install.sh \
      && HOME=/tmp/grok-install PATH="/tmp/grok-install/.grok/bin:$PATH" bash /tmp/grok-install/install.sh "$GROK_VERSION" \
      && install -m 0755 "$(readlink -f /tmp/grok-install/.grok/bin/grok)" /usr/local/bin/grok \
      && HOME=/tmp/grok-install grok --version | grep -qF "grok $GROK_VERSION " \
      && rm -rf /tmp/grok-install; \
    fi
# Engine CLIs baked into the image (space-separated npm packages). The publish
# job passes each one's current version, or names only and today's date as
# ENGINES_CACHE_TAG when it cannot look them up. Build-time CLI caches must
# not end up in the image or a customer's volume. npm can leave out an engine's
# platform package when its download fails and still succeed, and a Cloud's
# /usr/local is read-only, so nobody can repair it there: each engine CLI must
# start, else the install runs once more, else the build fails.
ARG CLOUD_HOME_ENGINES="@anthropic-ai/claude-code @openai/codex"
ARG ENGINES_CACHE_TAG=""
RUN echo "engines: ${CLOUD_HOME_ENGINES:-none} ${ENGINES_CACHE_TAG}" \
  && engines_start() { \
       for package in $CLOUD_HOME_ENGINES; do \
         case "$package" in \
           @anthropic-ai/claude-code|@anthropic-ai/claude-code@*) cli=claude ;; \
           @openai/codex|@openai/codex@*) cli=codex ;; \
           *) continue ;; \
         esac; \
         HOME=/tmp/omb-build-home "$cli" --version || { echo "$package installed, but $cli does not start" >&2; return 1; }; \
       done; \
     } \
  && if [ -n "$CLOUD_HOME_ENGINES" ]; then \
       HOME=/tmp/omb-build-home npm install -g --no-audit --no-fund $CLOUD_HOME_ENGINES \
       && { engines_start || { HOME=/tmp/omb-build-home npm install -g --no-audit --no-fund $CLOUD_HOME_ENGINES && engines_start; }; }; \
     fi \
  && rm -rf /tmp/omb-build-home /tmp/node-compile-cache
COPY deploy/fly/Caddyfile deploy/fly/Caddyfile.tls deploy/fly/Caddyfile.tunnel deploy/fly/edge-routes.caddy /app/cloud/
# The root supervisor runs /app's code and hands the server its secrets, so
# no file there may be one `maus` can change: unlike the server image's, these
# copies stay root's. Only the /data volume is maus's; the launcher refuses to
# start otherwise (codeTrustProblem), and this check refuses to build.
# DuckDB and resvg change on a version bump, not per commit: beneath the app files.
COPY --from=build /src/dist-native/duckdb/target ./duckdb
COPY --from=build /src/dist-server ./dist-server
COPY --from=build /src/dist ./dist
# The bundled skills (server/skill-library.ts reads ./skills from /app).
COPY --from=build /src/skills ./skills
RUN export HOME=/tmp/omb-build-home \
 && chmod go-w /app/cloud /app/cloud/Caddyfile /app/cloud/Caddyfile.tls /app/cloud/Caddyfile.tunnel /app/cloud/edge-routes.caddy \
 && caddy version \
 && cloudflared version \
 && OMB_CLOUD_PUBLIC_HOST=validate.fly.dev caddy validate --config /app/cloud/Caddyfile --adapter caddyfile \
 && OMB_CLOUD_PUBLIC_HOST=validate.example.com OMB_CLOUD_EDGE_STORAGE=/tmp/omb-build-home/edge caddy validate --config /app/cloud/Caddyfile.tls --adapter caddyfile \
 && OMB_CLOUD_PUBLIC_HOST=validate.example.com OMB_CLOUD_EDGE_STORAGE=/tmp/omb-build-home/edge OMB_CLOUD_EDGE_CERT_ISSUERS="$(OMB_CLOUD_EDGE_ACME_EMAIL=validate@example.com node --input-type=module -e 'import { edgeCertIssuers } from "/app/dist-server/cloud-home-start.js"; process.stdout.write(edgeCertIssuers(process.env));')" caddy validate --config /app/cloud/Caddyfile.tls --adapter caddyfile \
 && OMB_CLOUD_PUBLIC_HOST=validate.example.com caddy validate --config /app/cloud/Caddyfile.tunnel --adapter caddyfile \
 && test -f /app/dist-server/cloud-home-start.js \
 && untrusted="$(find /app /usr/local/bin/caddy /usr/local/bin/cloudflared \( ! -user root -o ! -type l -perm /022 \) -print)" \
 && if [ -n "$untrusted" ]; then echo "not root's, or writable by others:" >&2; echo "$untrusted" >&2; exit 1; fi \
 && rm -rf /tmp/omb-build-home
ENV HOME=/data
VOLUME ["/data"]
EXPOSE 8080
# Fly uses the checks in fly.toml; this one serves a plain `docker run`.
HEALTHCHECK --interval=30s --timeout=5s --start-period=30s --retries=5 \
  CMD curl -sf http://127.0.0.1:8080/api/health | grep -q openmausbot || exit 1
# Starts as root: hands a fresh volume to `maus`, runs the server and the edge
# as `maus`, and hands the server its secrets over a pipe, never an
# environment `maus` could read (server/cloud-home-start.ts). It runs only
# root's code from the image, never anything on the volume.
USER root
# tini is PID 1 where the host gives the container no init, and collects the
# orphans of everything beneath it: the server's, the edge's and the bots'.
# It passes signals on to the supervisor and exits with its code. -s: under
# Fly's init, or `docker run --init`, it is not PID 1 and collects as a
# subreaper instead of warning.
ENTRYPOINT ["/usr/bin/tini", "-s", "--"]
CMD ["node", "/app/dist-server/cloud-home-start.js"]

# The self-hosted server, last so a plain `docker build .` builds it.
FROM runtime AS server
# Tools bots reach for in their shell on a self-hosted server: jq for JSON, ripgrep and fd to search, sqlite3,
# zstd, xz, zip and unzip for archives, file, less and ps. gh, so a bot can work with GitHub once someone signs it
# in (its login lands in ~/.config/gh on the volume). uv and uvx, at the Cloud home's version, so a connector or
# script someone runs with uvx works here as it does there. Without them a bot installs its own copies into
# the volume, where nothing pins or updates them. The release binaries are pinned and checked against their
# digests. Their own layer, beneath the app files, so a code-only change leaves it cached.
ARG GH_VERSION=2.106.0
ARG GH_SHA256_AMD64=a476449fa9625413c54a3734eded62e9e480e49f421ff08e7f3b3879c059a033
ARG GH_SHA256_ARM64=5e8a0c51e1a8345f36bd0b8bb88604b6a5388df16f3ab3e3b9b6d794fa223a67
ARG UV_VERSION=0.13.4
ARG UV_SHA256_AMD64=2b428396f12572d4429cf210ca234dd599a33b3af0958a4d5ed569d63e3f344f
ARG UV_SHA256_ARM64=1ae72b4718729e2ccc4f1ae2c6d1e531ca8467800e0546e9130b3886023a60ab
ARG TARGETARCH
RUN apt-get update \
  && apt-get install -y --no-install-recommends jq ripgrep fd-find sqlite3 zstd xz-utils zip unzip file less procps \
  && rm -rf /var/lib/apt/lists/* \
  && ln -s /usr/bin/fdfind /usr/local/bin/fd \
  && if [ "$TARGETARCH" = arm64 ]; then \
       gh_arch=arm64 gh_sha="$GH_SHA256_ARM64" uv_arch=aarch64 uv_sha="$UV_SHA256_ARM64"; \
     else \
       gh_arch=amd64 gh_sha="$GH_SHA256_AMD64" uv_arch=x86_64 uv_sha="$UV_SHA256_AMD64"; \
     fi \
  && mkdir -p /tmp/tools-install && cd /tmp/tools-install \
  && curl -fsSLo gh.tar.gz "https://github.com/cli/cli/releases/download/v${GH_VERSION}/gh_${GH_VERSION}_linux_${gh_arch}.tar.gz" \
  && echo "$gh_sha  gh.tar.gz" | sha256sum -c - \
  && tar -xzf gh.tar.gz --strip-components=2 "gh_${GH_VERSION}_linux_${gh_arch}/bin/gh" \
  && curl -fsSLo uv.tar.gz "https://github.com/astral-sh/uv/releases/download/${UV_VERSION}/uv-${uv_arch}-unknown-linux-gnu.tar.gz" \
  && echo "$uv_sha  uv.tar.gz" | sha256sum -c - \
  && tar -xzf uv.tar.gz --strip-components=1 \
  && install -m 0755 gh uv uvx /usr/local/bin/ \
  && cd / && rm -rf /tmp/tools-install \
  && jq --version && rg --version | head -1 && fd --version && sqlite3 --version | cut -d' ' -f1 \
  && zstd --version && unzip -v | head -1 && file --version | head -1 \
  && gh --version | grep -qF "gh version ${GH_VERSION} " && uv --version | grep -qF "uv ${UV_VERSION}"
# Optional engine CLIs baked into the image (space-separated npm packages).
ARG ENGINES=""
RUN if [ -n "$ENGINES" ]; then HOME=/tmp/omb-build-home npm install -g --no-audit --no-fund $ENGINES && rm -rf /tmp/omb-build-home /tmp/node-compile-cache; fi
COPY --from=build --chown=maus:maus /src/dist-native/duckdb/target ./duckdb
COPY --from=build --chown=maus:maus /src/dist-server ./dist-server
COPY --from=build --chown=maus:maus /src/dist ./dist
COPY --from=build --chown=maus:maus /src/skills ./skills
# `docker compose exec omb openmausbot pair`: the commands the CLI prints start the same way.
RUN printf '#!/bin/sh\nexec node /app/dist-server/openmausbot.js "$@"\n' > /usr/local/bin/openmausbot && chmod 0755 /usr/local/bin/openmausbot
ENV HOME=/data \
    OMB_CLI_PREFIX="docker compose exec omb openmausbot"
VOLUME ["/data"]
USER maus
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD curl -sf http://127.0.0.1:8799/api/health | grep -q openmausbot || exit 1
# The launcher runs dist-server/index.js and starts it again when it asks to
# (a copied workspace committing, server/restart.ts), so the container, and a
# Caddy sharing its network, stays up through that restart.
# -s: under `docker run --init` or compose's `init: true` tini is not PID 1,
# and collects the server's orphans as a subreaper instead of warning.
ENTRYPOINT ["/usr/bin/tini", "-s", "--"]
CMD ["node", "dist-server/server-launcher.js"]
