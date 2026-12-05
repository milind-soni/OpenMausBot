# F6: Pin the connector base image by digest

## Purpose
`connector/Dockerfile` uses `FROM node:24-bookworm-slim` unpinned; the image runs as root with the Docker socket, so a poisoned tag is host root on every customer server.

## Architecture
- Pin to the same digest `relay/Dockerfile` already uses (`node:24-bookworm-slim@sha256:01d566e8…`), so the repo has one Node base to bump.

## Impact map
- `connector/Dockerfile` only. Renovate/Dependabot (if configured for relay) will bump both together.
- Risk: digest is single-arch? Check it is a multi-arch index (connector ships amd64 + arm64).

## Acceptance criteria
1. `FROM` line carries a digest that resolves to a multi-arch index containing linux/amd64 and linux/arm64.
2. Digest equals relay's.
