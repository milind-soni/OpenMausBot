FROM node:24-alpine AS build

WORKDIR /app

# Install pnpm via corepack
RUN corepack enable && corepack prepare pnpm@10.33.0 --activate

# Copy workspace manifests
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY packages/computer-controller/package.json ./packages/computer-controller/

# Install dependencies (workspace-aware, skip irrelevant postinstalls)
RUN pnpm install --frozen-lockfile --ignore-scripts --filter @openmausbot/computer-controller

# Copy the controller package's tsconfig and source
COPY packages/computer-controller/tsconfig.json ./packages/computer-controller/
COPY packages/computer-controller/tsconfig.build.json ./packages/computer-controller/
COPY packages/computer-controller/src/ ./packages/computer-controller/src/

RUN pnpm --filter @openmausbot/computer-controller check \
  && pnpm exec tsc -p packages/computer-controller/tsconfig.build.json

# --- Runtime image ---
FROM node:24-alpine

WORKDIR /app

RUN corepack enable && corepack prepare pnpm@10.33.0 --activate

COPY package.json ./
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/packages/computer-controller/dist ./dist

USER nobody

CMD ["node", "dist/main.js"]