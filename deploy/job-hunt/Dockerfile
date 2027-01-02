# The two browsers a job hunt adds: CamoFox fills in application forms, Obscura reads postings (docs/job-hunting.md).
FROM node:24-bookworm-slim AS camofox
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates curl fonts-liberation fonts-noto-color-emoji \
      libasound2 libdbus-glib-1-2 libgtk-3-0 libpci3 libx11-xcb1 libxt6 libxtst6 tini xvfb \
  && rm -rf /var/lib/apt/lists/* && install -d -o node -g node /app /home/node/.camofox /home/node/.camofox/uploads
USER node
WORKDIR /app
# playwright-core is pinned: CamoFox accepts any 1.x, and 1.66 cannot read a page in its browser (every snapshot times out).
RUN echo '{"private":true,"dependencies":{"@askjo/camofox-browser":"1.19.0"},"overrides":{"playwright-core":"1.58.0"}}' > package.json \
  && npm install --ignore-scripts --no-audit --no-fund \
  && node node_modules/@askjo/camofox-browser/postinstall.js > /dev/null \
  && test -f /home/node/.cache/camoufox/version.json
# At its own 1500 MB limit CamoFox restarts its browser, which loses a half-filled application.
ENV CAMOFOX_CRASH_REPORT_ENABLED=false BROWSER_RSS_RESTART_THRESHOLD_MB=4000
EXPOSE 9377
ENTRYPOINT ["tini", "--"]
CMD ["node", "node_modules/@askjo/camofox-browser/server.js"]

FROM node:24-bookworm-slim AS obscura
ARG TARGETARCH
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates curl fonts-liberation tini && rm -rf /var/lib/apt/lists/* \
  && case "$TARGETARCH" in \
       amd64) arch=x86_64 sum=c96b3997f6a9993b113d3f680d4c0799583dace51bc6329803b34d9ec9c71b25 ;; \
       arm64) arch=aarch64 sum=ef709abd0ebe8f1c777c8bf6b143420a9469a4982e3426f3eb626adcf029a527 ;; \
       *) echo "Obscura has no build for $TARGETARCH" >&2; exit 1 ;; \
     esac \
  && curl -fsSLo /tmp/obscura.tar.gz "https://github.com/h4ckf0r0day/obscura/releases/download/v0.2.9/obscura-$arch-linux.tar.gz" \
  && echo "$sum  /tmp/obscura.tar.gz" | sha256sum -c - \
  && mkdir /opt/obscura && tar -xzf /tmp/obscura.tar.gz -C /opt/obscura && rm /tmp/obscura.tar.gz
USER node
EXPOSE 3000
ENTRYPOINT ["tini", "--"]
CMD ["/opt/obscura/obscura", "mcp", "--http", "--host", "0.0.0.0", "--port", "3000"]
