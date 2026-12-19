# @openmausbot/computer-gateway

Authenticated HTTP gateway for a managed Cua desktop. Protocol v1.

## Usage

```sh
export OMB_COMPUTER_GATEWAY_TOKEN_SHA256="<64-char hex SHA-256 of a 32+ byte secret>"
node --experimental-strip-types src/index.ts
```

## Environment

| Variable | Default | Description |
|---|---|---|
| `OMB_COMPUTER_GATEWAY_TOKEN_SHA256` | (required) | Hex-encoded SHA-256 of the bearer token (64 hex chars) |
| `OMB_PROJECT_COMPUTER_NAME` / `OMB_PROJECT_COMPUTER_NAMESPACE` | Project Pods | Enable authenticated-use patches to `Computer.status.lastActivityAt` through the Pod's narrowly scoped Kubernetes service account |
| `OMB_COMPUTER_GATEWAY_PORT` | 8787 | HTTP listen port |
| `OMB_COMPUTER_WORKSPACE` | /home/cua/workspace | Workspace root |
| `OMB_CUA_EXECUTABLE` | /usr/local/libexec/openmausbot/cua-driver | Cua driver path |
| `OMB_CUA_SOCKET` | /run/user/1000/openmausbot-cua.sock | Cua Unix socket |

## Routes

- `GET /health` - unauthenticated health check
- `GET /v1/capabilities` - protocol capabilities
- `POST /v1/exec` - shell command execution
- `POST /v1/mcp` - MCP JSON-RPC forwarding to Cua
- `POST /v1/screenshot` - desktop screenshot via Cua
- `GET/PUT /v1/files?path=<relative>` - file read/write

## Development

```sh
pnpm test
pnpm typecheck
```