FROM node:24-alpine AS build

WORKDIR /app

RUN corepack enable && corepack prepare pnpm@10.33.0 --activate

COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY packages/computer-controller/package.json ./packages/computer-controller/

RUN sed -i '/excludeLinksFromLockfile: false/a\  injectWorkspacePackages: true' pnpm-lock.yaml \
  && pnpm install --frozen-lockfile --ignore-scripts --filter @openmausbot/computer-controller --config.inject-workspace-packages=true

COPY packages/computer-controller/tsconfig.json ./packages/computer-controller/
COPY packages/computer-controller/tsconfig.build.json ./packages/computer-controller/
COPY packages/computer-controller/src/ ./packages/computer-controller/src/

RUN pnpm --filter @openmausbot/computer-controller check \
  && pnpm exec tsc -p packages/computer-controller/tsconfig.build.json \
  && pnpm deploy --filter @openmausbot/computer-controller --prod --config.inject-workspace-packages=true /prod/controller

FROM node:24-alpine

WORKDIR /app

RUN apk add --no-cache --upgrade \
  busybox=1.38.0-r13 \
  busybox-binsh=1.38.0-r13 \
  ssl_client=1.38.0-r13 \
  && rm -rf \
  /usr/local/bin/corepack \
  /usr/local/bin/npm \
  /usr/local/bin/npx \
  /usr/local/bin/yarn \
  /usr/local/bin/yarnpkg \
  /usr/local/lib/node_modules/corepack \
  /usr/local/lib/node_modules/npm \
  /opt/yarn-v1.22.22

COPY --from=build /prod/controller/package.json ./package.json
COPY --from=build /prod/controller/node_modules ./node_modules
COPY --from=build /app/packages/computer-controller/dist ./dist

USER nobody

CMD ["node", "dist/main.js"]
