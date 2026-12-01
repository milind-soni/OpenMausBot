# OpenMausBot Cua Computer Gateway Image

Prebuilt managed desktop image combining the Cua XFCE desktop environment with
the OpenMausBot Computer Gateway.

## Build

Build from the repository root:

```bash
docker build -f packages/computer-gateway/image/Containerfile \
  -t openmausbot/cua-computer-gateway .
```

## Runtime Requirements

- **OMB_COMPUTER_GATEWAY_TOKEN_SHA256**: The gateway listens on port 8787 and requires
  this SHA-256 hex digest of the token for authentication. The value must be exactly 64
  lowercase hexadecimal characters. Set it at container runtime; the raw token is never
  baked into the image, passed as a Pod environment variable, stored in a CRD status,
  or written to logs.
- **Workspace**: Mount a workspace at `/home/cua/workspace` (owned by uid 1000).
  The image creates this directory with mode 0700 during build, but a bind mount
  at runtime overrides it.

## Disclaimer

This Containerfile reproduces the managed image logic from
`server/container-computer.ts` and `server/container-workspace.ts` as a
prebuilt artifact. The static checks in this directory verify that critical
pins (base image digest, driver version, wheel URLs and SHA-256 hashes, font
URLs and hashes, labels, Node version, gateway supervisor configuration) match
the server source. They do **not** prove that the resulting image is compatible
with XFCE, Cua Driver, or the OpenMausBot runtime. A real build and
integration test against a running container runtime is required for that
validation.