import { createGateway } from "./server.ts";

const tokenSha256 = process.env.OMB_COMPUTER_GATEWAY_TOKEN_SHA256;
if (!tokenSha256 || !/^[0-9a-f]{64}$/.test(tokenSha256)) {
  console.error("OMB_COMPUTER_GATEWAY_TOKEN_SHA256 must be set to a 64-character hex SHA-256 hash");
  process.exit(1);
}

const port = parseInt(process.env.OMB_COMPUTER_GATEWAY_PORT ?? "8787", 10);
const workspace = process.env.OMB_COMPUTER_WORKSPACE ?? "/home/cua/workspace";
const cuaExecutable = process.env.OMB_CUA_EXECUTABLE ?? "/usr/local/libexec/openmausbot/cua-driver";
const cuaSocket = process.env.OMB_CUA_SOCKET ?? "/run/user/1000/openmausbot-cua.sock";

const { server, close } = createGateway({ tokenSha256, port, workspace, cuaExecutable, cuaSocket });

server.listen(port, "0.0.0.0", () => {
  console.error(`computer-gateway listening on 0.0.0.0:${port}`);
});

const onSignal = async () => {
  await close();
  process.exit(0);
};

process.on("SIGINT", onSignal);
process.on("SIGTERM", onSignal);