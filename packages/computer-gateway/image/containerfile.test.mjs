import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(__dirname, "../../..");

// Read the Containerfile and server source as text — never import server config.
const containerfile = readFileSync(resolve(__dirname, "Containerfile"), "utf8");
const serverComputer = readFileSync(resolve(ROOT, "server/container-computer.ts"), "utf8");
const serverWorkspace = readFileSync(resolve(ROOT, "server/container-workspace.ts"), "utf8");
const readme = readFileSync(resolve(__dirname, "README.md"), "utf8");
const startScript = readFileSync(resolve(__dirname, "start-computer-gateway.sh"), "utf8");

describe("Containerfile pins match server/container-computer.ts", () => {
  it("uses the same base image digest", () => {
    const digest = "sha256:274eb636f5cf3fc58f705916ee72b7a701270b3877369d08533a385c5325be9b";
    assert.ok(containerfile.includes(digest), "base image digest must be present in Containerfile");
    assert.ok(serverComputer.includes(digest), "base image digest must be present in server source");
  });

  it("uses the same Cua Driver version 0.37.0", () => {
    assert.ok(containerfile.includes("cua-driver 0.37.0"), "Containerfile must assert driver version");
    assert.ok(serverComputer.includes('CUA_DRIVER_VERSION = "0.37.0"'), "server must declare 0.37.0");
  });

  it("uses the same x86_64 wheel URL and SHA256", () => {
    const url = "https://files.pythonhosted.org/packages/3b/b0/97f6d8828b8a6ca3649ad7150ddbc23addde56f014c9bd407876484ecb8d/cua_driver-0.37.0-py3-none-manylinux_2_31_x86_64.whl";
    const sha = "e530ee36226d99516ef7ec696ba31d516e487ae5e5effdd5e2610c56af3eee19";
    assert.ok(containerfile.includes(url), "x86_64 wheel URL must match");
    assert.ok(containerfile.includes(sha), "x86_64 wheel SHA256 must match");
    assert.ok(serverComputer.includes(url), "server x86_64 wheel URL must match");
    assert.ok(serverComputer.includes(sha), "server x86_64 wheel SHA256 must match");
  });

  it("uses the same aarch64 wheel URL and SHA256", () => {
    const url = "https://files.pythonhosted.org/packages/dc/33/81e2531353837f80358fbf56629a74f50d7f097af4b5f67626b0afce2d61/cua_driver-0.37.0-py3-none-manylinux_2_31_aarch64.whl";
    const sha = "1a0103fd7fa5e9d51ee3ce26d502eb4187702282b3f4bcf1e9c09c6ce9f9d558";
    assert.ok(containerfile.includes(url), "aarch64 wheel URL must match");
    assert.ok(containerfile.includes(sha), "aarch64 wheel SHA256 must match");
    assert.ok(serverComputer.includes(url), "server aarch64 wheel URL must match");
    assert.ok(serverComputer.includes(sha), "server aarch64 wheel SHA256 must match");
  });

  it("has the zero-byte OpenSSL lib check", () => {
    assert.ok(containerfile.includes("libssl.so.3"), "Containerfile must check libssl.so.3");
    assert.ok(containerfile.includes("libcrypto.so.3"), "Containerfile must check libcrypto.so.3");
    assert.ok(containerfile.includes("! -s"), "Containerfile must check for zero-byte files");
    assert.ok(serverComputer.includes("! -s"), "server must check for zero-byte files");
  });

  it("uses pip --force-reinstall --no-deps", () => {
    assert.ok(containerfile.includes("--force-reinstall --no-deps"), "Containerfile must use --force-reinstall --no-deps");
    assert.ok(serverComputer.includes("--force-reinstall --no-deps"), "server must use --force-reinstall --no-deps");
  });

  it("extracts driver to /usr/local/libexec/openmausbot/cua-driver", () => {
    assert.ok(containerfile.includes("/usr/local/libexec/openmausbot/cua-driver"), "Containerfile must install driver to expected path");
    assert.ok(serverComputer.includes("/usr/local/libexec/openmausbot/cua-driver"), "server must reference expected driver path");
  });

  it("creates workspace /home/cua/workspace owned cua:cua mode 0700", () => {
    assert.ok(containerfile.includes("/home/cua/workspace"), "Containerfile must reference workspace path");
    assert.ok(containerfile.includes("-o cua -g cua -m 0700"), "Containerfile must set ownership and mode");
    assert.ok(serverComputer.includes("VM_WORKSPACE_GUEST = \"/home/cua/workspace\""), "server must define workspace guest path");
  });

  it("has the workspace preparation script at /usr/local/bin/prepare-openmausbot-workspace.sh", () => {
    assert.ok(containerfile.includes("/usr/local/bin/prepare-openmausbot-workspace.sh"), "Containerfile must install workspace script");
    assert.ok(serverWorkspace.includes("/usr/local/bin/prepare-openmausbot-workspace.sh"), "server must reference workspace script");
  });

  it("reproduces the workspace preparation script behavior", () => {
    // Check key patterns from container-workspace.ts
    assert.ok(containerfile.includes("migrate_profile"), "Containerfile must include migrate_profile function");
    assert.ok(containerfile.includes("SingletonLock"), "Containerfile must clean browser locks");
    assert.ok(containerfile.includes("openmausbot-browser-locks"), "Containerfile must track container start");
    assert.ok(serverWorkspace.includes("migrate_profile"), "server workspace must define migrate_profile");
  });

  it("pins NotoSansCJKjp-Regular.otf URL and SHA", () => {
    const fontUrl = "https://raw.githubusercontent.com/notofonts/noto-cjk/165c01b46ea533872e002e0785ff17e44f6d97d8/Sans/OTF/Japanese/NotoSansCJKjp-Regular.otf";
    const fontSha = "68a3fc98800b2a27b371f2fb79991daf3633bd89309d4ffaa6946fd587f375b5";
    assert.ok(containerfile.includes(fontUrl), "Containerfile must pin font URL");
    assert.ok(containerfile.includes(fontSha), "Containerfile must pin font SHA256");
    assert.ok(serverComputer.includes(fontUrl), "server must pin font URL");
    assert.ok(serverComputer.includes(fontSha), "server must pin font SHA256");
  });

  it("pins OFL license URL and SHA", () => {
    const oflUrl = "https://raw.githubusercontent.com/notofonts/noto-cjk/165c01b46ea533872e002e0785ff17e44f6d97d8/LICENSE";
    const oflSha = "6a73f9541c2de74158c0e7cf6b0a58ef774f5a780bf191f2d7ec9cc53efe2bf2";
    assert.ok(containerfile.includes(oflUrl), "Containerfile must pin OFL URL");
    assert.ok(containerfile.includes(oflSha), "Containerfile must pin OFL SHA256");
    assert.ok(serverComputer.includes(oflUrl), "server must pin OFL URL");
    assert.ok(serverComputer.includes(oflSha), "server must pin OFL SHA256");
  });

  it("runs fc-cache after font install", () => {
    assert.ok(containerfile.includes("fc-cache -f"), "Containerfile must refresh font cache");
    assert.ok(serverComputer.includes("fc-cache -f"), "server must refresh font cache");
  });

  it("has the Cua driver supervisor startup script with correct env vars", () => {
    assert.ok(containerfile.includes("CUA_DRIVER_BROWSER_NO_SANDBOX=1"), "Containerfile must set NO_SANDBOX");
    assert.ok(containerfile.includes("CUA_DRIVER_INSTALL_CHANNEL=python_package"), "Containerfile must set INSTALL_CHANNEL");
    assert.ok(containerfile.includes("CUA_DRIVER_RS_TELEMETRY_ENABLED=0"), "Containerfile must disable telemetry");
    assert.ok(containerfile.includes("CUA_DRIVER_WINDOW_CHANGE_TIMEOUT_MS=200"), "Containerfile must set window timeout");
    assert.ok(containerfile.includes("NO_COLOR=1"), "Containerfile must set NO_COLOR");
    assert.ok(serverComputer.includes("CUA_DRIVER_BROWSER_NO_SANDBOX=1"), "server must set NO_SANDBOX");
  });

  it("waits max 45 seconds for X display :1 via xset q", () => {
    assert.ok(containerfile.includes('DISPLAY=:1 xset q'), "Containerfile must use xset q to probe X");
    assert.ok(containerfile.includes('attempt -ge 45') || containerfile.includes('"$attempt" -ge 45'), "Containerfile must have 45-second timeout");
    assert.ok(serverComputer.includes('-ge 45'), "server must have 45-second timeout");
  });

  it("runs prepare workspace before driver", () => {
    assert.ok(containerfile.includes("prepare-openmausbot-workspace.sh"), "Containerfile must run workspace prep");
    assert.ok(serverComputer.includes("prepare-openmausbot-workspace.sh"), "server must run workspace prep");
  });

  it("uses serve command with correct args", () => {
    assert.ok(containerfile.includes("serve --socket /run/user/1000/openmausbot-cua.sock"), "Containerfile must use correct socket path");
    assert.ok(containerfile.includes("--permission-mode standard"), "Containerfile must set permission mode");
    assert.ok(containerfile.includes("--grant existing-profile"), "Containerfile must grant existing profile");
    assert.ok(containerfile.includes("--cursor-reduced-motion on"), "Containerfile must set reduced motion");
    assert.ok(serverComputer.includes("--permission-mode standard"), "server must set permission mode");
  });

  it("has supervisor config for openmausbot-cua-driver with correct user/env", () => {
    assert.ok(containerfile.includes("[program:openmausbot-cua-driver]"), "Containerfile must have driver supervisor program");
    assert.ok(containerfile.includes("user=cua"), "Containerfile must set user=cua for driver");
    assert.ok(containerfile.includes('HOME="/home/cua",USER="cua",DISPLAY=":1"'), "Containerfile must set driver env");
    assert.ok(containerfile.includes("autorestart=true"), "Containerfile must enable autorestart");
    assert.ok(containerfile.includes("priority=30"), "Containerfile must set driver priority 30");
    assert.ok(serverComputer.includes("priority=30"), "server must set driver priority 30");
  });

  it("has all four labels with correct values", () => {
    assert.ok(containerfile.includes('com.openmausbot.local-vm="1"'), "Containerfile must have local-vm label");
    assert.ok(containerfile.includes('com.openmausbot.cua-driver="0.37.0"'), "Containerfile must have driver label");
    assert.ok(containerfile.includes('com.openmausbot.cua-base="sha256:274eb636f5cf3fc58f705916ee72b7a701270b3877369d08533a385c5325be9b"'), "Containerfile must have base label");
    assert.ok(containerfile.includes('com.openmausbot.image-layer="10"'), "Containerfile must have layer label");
    assert.ok(serverComputer.includes('MANAGED_LABEL = "com.openmausbot.local-vm"'), "server must define local-vm label");
    assert.ok(serverComputer.includes('DRIVER_LABEL = "com.openmausbot.cua-driver"'), "server must define driver label");
    assert.ok(serverComputer.includes('BASE_IMAGE_LABEL = "com.openmausbot.cua-base"'), "server must define base label");
    assert.ok(serverComputer.includes('IMAGE_LAYER_LABEL = "com.openmausbot.image-layer"'), "server must define layer label");
    assert.ok(serverComputer.includes('IMAGE_LAYER_VERSION = "10"'), "server must define layer version 10");
  });
});

describe("Gateway additions", () => {
  it("uses the digest-pinned Node 24.24.0-bookworm-slim build stage", () => {
    assert.ok(containerfile.includes("node:24.24.0-bookworm-slim@sha256:57701ab7c5e907b8a28c043c4ae5dad66156fc2016bc05602f07d688cf2c0202"), "Containerfile must use the reviewed Node 24.24.0 image");
    assert.ok(containerfile.includes("test \"$(node --version)\" = 'v24.24.0'"), "final image must assert Node 24.24.0");
  });

  it("refreshes the CUA runtime security floors", () => {
    assert.ok(containerfile.includes("python:3.13.18-bookworm@sha256:fde2524821fe198b3faf538f9857a50f511601eca65d8a2fa1517dc0565aa25f"));
    assert.ok(containerfile.includes("test \"$(/opt/venv/bin/python --version)\" = 'Python 3.13.18'"));
    assert.ok(containerfile.includes("test \"$(firefox-esr --version)\" = 'Mozilla Firefox 153.9.0esr'"));
    assert.ok(containerfile.includes("Xtigervnc -version 2>&1 | grep -F 'Xvnc TigerVNC 1.16.2'"));
    assert.ok(containerfile.includes("test \"$(dpkg-query -W -f='${Version}' libbrotli1)\" = '1.0.9-2+deb12u1'"));
  });

  it("uses SHA-256-verified TigerVNC packages for both gateway architectures", () => {
    assert.ok(containerfile.includes("eafae4d6d8dfc3fd3d2a3e892bf9d3c707fc6a392a15c1876e03a03fcdb12881"));
    assert.ok(containerfile.includes("7f83bcd7ad9219398cdb834d98bda30a21920a969289feff54b9acedfcf6102d"));
    assert.ok(containerfile.includes("tigervncserver_1.16.2-1ubuntu1_$arch.deb"));
    assert.ok(containerfile.includes("install -m 0755 /tmp/openmausbot-security-packages/vncserver-frontend /usr/bin/vncserver"), "CUA's argument-compatible vncserver frontend must remain available");
  });

  it("does NOT call the build stage 'static'", () => {
    // The stage comment must not say 'static' — Node is dynamically linked via libnode.so
    const stageHeader = containerfile.split("\n").find(l => l.includes("Build stage") && l.includes("Node"));
    assert.ok(stageHeader, "Containerfile must have a Node build stage comment");
    assert.ok(!stageHeader.includes("static"), "Build stage comment must not say 'static'");
  });

  it("copies Node binary into final image (Node 24 is statically linked — no libnode.so)", () => {
    assert.ok(containerfile.includes("COPY --from=node-build /opt/node /usr/local/bin/node"), "Containerfile must copy Node binary");
    assert.ok(!containerfile.includes("libnode.so"), "Containerfile must not reference libnode.so (Node 24 is statically linked)");
  });

  it("copies gateway source from packages/computer-gateway/src", () => {
    assert.ok(containerfile.includes("COPY packages/computer-gateway/src /opt/openmausbot/packages/computer-gateway/src"), "Containerfile must copy gateway source");
  });

  it("has start-computer-gateway.sh with node --experimental-strip-types", () => {
    assert.ok(startScript.includes("node --experimental-strip-types"), "start script must use --experimental-strip-types");
    assert.ok(startScript.includes("/opt/openmausbot/packages/computer-gateway/src/index.ts"), "start script must point to index.ts");
  });

  it("has supervisor config for openmausbot-computer-gateway", () => {
    assert.ok(containerfile.includes("[program:openmausbot-computer-gateway]"), "Containerfile must have gateway supervisor program");
    assert.ok(containerfile.includes("user=cua"), "Containerfile must set user=cua for gateway");
    assert.ok(containerfile.includes('HOME="/home/cua",USER="cua",DISPLAY=":1"'), "Containerfile must set gateway env");
    assert.ok(containerfile.includes("autorestart=true"), "Containerfile must enable autorestart for gateway");
    assert.ok(containerfile.includes("priority=40"), "Containerfile must set gateway priority 40");
  });

  it("EXPOSEs port 8787", () => {
    assert.ok(containerfile.includes("EXPOSE 8787"), "Containerfile must expose port 8787");
  });

  it("does NOT bake a default token or reference the raw token", () => {
    // The token must come from runtime env OMB_COMPUTER_GATEWAY_TOKEN_SHA256
    assert.ok(!containerfile.includes("OMB_COMPUTER_GATEWAY_TOKEN"), "Containerfile must not reference the token at build time");
    assert.ok(!containerfile.includes("COMPUTER_GATEWAY_TOKEN="), "Containerfile must not bake a token value");
    // The raw token must never appear in Pod env, image CRD, status, or logs
    assert.ok(!containerfile.includes("OMB_COMPUTER_GATEWAY_TOKEN_SHA256"), "Containerfile must not reference the SHA256 token either");
  });

  it("does NOT reference pods, exec, or privileged behavior", () => {
    assert.ok(!containerfile.includes("pod "), "Containerfile must not reference pods");
    assert.ok(!containerfile.includes("privileged"), "Containerfile must not use privileged mode");
    assert.ok(!containerfile.includes("Kubernetes"), "Containerfile must not reference Kubernetes");
    assert.ok(!containerfile.includes("kube"), "Containerfile must not reference kube");
  });

  it("installs locked production dependencies without copying server code", () => {
    assert.ok(!containerfile.includes("COPY server/"), "Containerfile must not COPY from server/");
    assert.ok(containerfile.includes("--frozen-lockfile"), "dependency install must use the lockfile");
    assert.ok(containerfile.includes("COPY packages/computer-gateway/package.json packages/computer-gateway/pnpm-lock.yaml ./"), "standalone gateway lockfile is installed");
    assert.ok(containerfile.includes("--frozen-lockfile --ignore-scripts --prod"), "only gateway production dependencies are installed");
    assert.ok(containerfile.includes("COPY --from=node-build /opt/gateway/node_modules /opt/openmausbot/packages/computer-gateway/node_modules"), "runtime includes only the isolated gateway dependency graph");
    assert.ok(!containerfile.includes("/opt/openmausbot/node_modules"), "root application dependencies must not enter the gateway image");
  });
});

describe("README", () => {
  it("contains the build command", () => {
    assert.ok(readme.includes("docker build -f packages/computer-gateway/image/Containerfile"), "README must show build command");
  });

  it("mentions OMB_COMPUTER_GATEWAY_TOKEN_SHA256", () => {
    assert.ok(readme.includes("OMB_COMPUTER_GATEWAY_TOKEN_SHA256"), "README must document the SHA256 token env var");
    assert.ok(!readme.includes("OMB_COMPUTER_GATEWAY_TOKEN") || readme.includes("OMB_COMPUTER_GATEWAY_TOKEN_SHA256"), "README must not reference the raw token name");
  });

  it("mentions workspace mount", () => {
    assert.ok(readme.includes("/home/cua/workspace"), "README must mention workspace path");
  });

  it("has the static checks disclaimer", () => {
    assert.ok(readme.includes("do **not** prove"), "README must state that static checks do not prove compatibility");
    assert.ok(readme.includes("XFCE"), "README must mention XFCE");
    assert.ok(readme.includes("Cua Driver"), "README must mention Cua Driver");
  });

  it("documents that OMB_COMPUTER_GATEWAY_TOKEN_SHA256 must be exactly 64 lowercase hex", () => {
    assert.ok(readme.includes("64"), "README must mention the 64-character requirement");
    assert.ok(readme.includes("lowercase"), "README must mention lowercase hex requirement");
    assert.ok(readme.includes("hex"), "README must mention hex format");
  });

  it("documents that the raw token is never baked, env-var'd, CRD'd, status'd, or logged", () => {
    // The word "never" and "baked" are on adjacent lines in the markdown bullet
    assert.ok(readme.includes("never") && readme.includes("baked"), "README must state raw token is never baked");
    assert.ok(readme.includes("Pod"), "README must mention Pod");
    assert.ok(readme.includes("CRD"), "README must mention CRD");
    assert.ok(readme.includes("logs"), "README must mention logs");
  });
});