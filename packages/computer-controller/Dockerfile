FROM node:24-alpine AS build

WORKDIR /app

# Install pnpm via corepack
RUN corepack enable && corepack prepare pnpm@10.33.0 --activate

# Copy package manifests
COPY package.json pnpm-lock.yaml ./

# Install dependencies (package-local only)
RUN pnpm install --frozen-lockfile

# Copy source
COPY tsconfig.json ./
COPY src/ ./src/

# TypeScript check (noEmit — we run via tsx/node --experimental-strip-types)
RUN pnpm check

# --- Runtime image ---
FROM node:24-alpine

WORKDIR /app

RUN corepack enable && corepack prepare pnpm@10.33.0 --activate

COPY package.json ./
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/src ./src

USER nobody

CMD ["node", "--experimental-strip-types", "src/main.ts"]