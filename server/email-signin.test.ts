import { spawn, type ChildProcess } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createHash, randomBytes } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { removeTempDir, waitForExit } from "./testing/cleanup.ts";
import { startControlPlaneStub, type ControlPlaneStub } from "./testing/control-plane-stub.ts";
import { openSse } from "./testing/sse.ts";
import { workerPort } from "./testing/worker-port.ts";

const SERVER_DIR = dirname(fileURLToPath(import.meta.url));
const ROOT = join(SERVER_DIR, "..");
const PORT = workerPort(24000, 5000);
const HOST = "agentada.test";
const EXTENSION_ID = "gphcbacmfpoamenenhjhmpfdhikhghak";
const EXTENSION = `chrome-extension://${EXTENSION_ID}`;
const MBX = "mbx_" + "M".repeat(22);

let home: string;
let child: ChildProcess;
let stub: ControlPlaneStub;
let stderr = "";

interface Reply {
  status: number;
  headers: Record<string, string | string[] | undefined>;
  body: any;
}

/** A remote browser: a foreign Host and a forwarded address, like a proxy or tunnel hands us. */
function call(path: string, init: { method?: string; body?: unknown; headers?: Record<string, string>; from?: string } = {}): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const payload = init.body === undefined ? undefined : JSON.stringify(init.body);
    const req = httpRequest(
      {
        hostname: "127.0.0.1",
        port: PORT,
        path,
        method: init.method ?? (payload ? "POST" : "GET"),
        headers: {
          host: HOST,
          "x-forwarded-for": init.from ?? "203.0.113.7",
          "x-forwarded-proto": "https",
          ...(payload ? { "content-type": "application/json" } : {}),
          ...init.headers,
        },
      },
      (res) => {
        let raw = "";
        res.on("data", (chunk) => (raw += chunk));
        res.on("end", () => {
          let body: unknown = raw;
          try {
            body = JSON.parse(raw);
          } catch {
          }
          resolve({ status: res.statusCode ?? 0, headers: res.headers, body });
        });
      },
    );
    req.on("error", reject);
    if (payload) req.write(payload);
    req.end();
  });
}

const cookieOf = (reply: Reply): string => {
  const raw = reply.headers["set-cookie"];
  const first = Array.isArray(raw) ? raw[0] : raw;
  return (first ?? "").split(";")[0];
};

async function signIn(email: string): Promise<string> {
  expect((await call("/api/auth/email/start", { body: { email } })).status).toBe(200);
  const reply = await call("/api/auth/email/verify", { body: { email, code: stub.otp } });
  expect(reply.status).toBe(200);
  return cookieOf(reply);
}

async function openEvents(cookie: string, query = "") {
  const stream = await openSse(`http://127.0.0.1:${PORT}/api/events${query}`, {
    "x-forwarded-for": "203.0.113.7", "x-forwarded-proto": "https", cookie,
  });
  await stream.until((frame) => frame.kind === "hello");
  return stream;
}

beforeAll(async () => {
  stub = await startControlPlaneStub();
  home = mkdtempSync(join(tmpdir(), "omb-email-signin-"));
  const staticDir = join(home, "static");
  mkdirSync(join(home, ".openmausbot"), { recursive: true });
  mkdirSync(join(staticDir, "assets"), { recursive: true });
  writeFileSync(join(staticDir, "index.html"), "<!doctype html><title>Served UI</title>");
  writeFileSync(join(home, ".openmausbot", "config.json"), JSON.stringify({
    instances: { fixture: { driver: "email-signin-test-shadow" } },
    signIn: { admins: ["her@example.test", "@agentada.test"], members: ["staff@example.test"] },
  }));
  child = spawn(process.execPath, [join(SERVER_DIR, "index.ts")], {
    cwd: ROOT,
    env: {
      ...(process.env.NODE_COMPILE_CACHE ? { NODE_COMPILE_CACHE: process.env.NODE_COMPILE_CACHE } : {}),
      ...(process.env.PATH ? { PATH: process.env.PATH } : {}),
      ...(process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}),
      HOME: home,
      USERPROFILE: home,
      OMB_PORT: String(PORT),
      OMB_WEBHOOK_PORT: String(PORT + 1),
      OMB_STATIC_DIR: staticDir,
      OMB_PUBLIC_URL: `https://${HOST}`,
      OMB_ENVIRONMENT_LABEL: "agentada",
      OMB_BROWSER_CONNECTION: join(home, "browser-test-connection.json"),
      OMB_CONTROL_PLANE_URL: stub.url,
      OMB_SSE_HEARTBEAT_MS: "50",
      OMB_EXTENSION_IDS: EXTENSION_ID,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  child.stderr?.on("data", (chunk) => (stderr += String(chunk)));
  const deadline = Date.now() + 20_000;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`http://127.0.0.1:${PORT}/api/health`);
      if (res.ok) return;
    } catch {
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`server did not start:\n${stderr}`);
}, 30_000);

afterAll(async () => {
  await waitForExit(child, { signal: "SIGTERM" });
  await stub.close();
  await removeTempDir(home);
});

describe("sign in with your email on a hosted server", () => {
  it("advertises the option in the public descriptor", async () => {
    const descriptor = await call("/.well-known/openmausbot/environment");
    expect(descriptor.status).toBe(200);
    expect(descriptor.body.capabilities.emailSignIn).toBe(true);
  });

  it("is JSON-only and refuses addresses that are not on the list", async () => {
    const form = await new Promise<Reply>((resolve, reject) => {
      const req = httpRequest({ hostname: "127.0.0.1", port: PORT, path: "/api/auth/email/start", method: "POST", headers: { host: HOST, "x-forwarded-for": "203.0.113.9", "content-type": "application/x-www-form-urlencoded" } }, (res) => {
        let raw = "";
        res.on("data", (c) => (raw += c));
        res.on("end", () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: raw }));
      });
      req.on("error", reject);
      req.end("email=her%40example.test");
    });
    expect(form.status).toBe(415);
    const stranger = await call("/api/auth/email/start", { body: { email: "stranger@example.test" } });
    expect(stranger.status).toBe(403);
    expect(stranger.body.error).toMatch(/not on this server's sign-in list/);
    expect(stub.calls).not.toContain("POST /api/auth/email-otp/send-verification-otp");
  });

  it("emails a code to a welcome address, then turns the code into an admin cookie session that shows its email", async () => {
    const started = await call("/api/auth/email/start", { body: { email: "her@example.test" } });
    expect(started.status).toBe(200);
    expect(stub.calls).toContain("POST /api/auth/email-otp/send-verification-otp");

    const wrong = await call("/api/auth/email/verify", { body: { email: "her@example.test", code: "00000000", label: "Her iPad" } });
    expect(wrong.status).toBe(401);
    expect(cookieOf(wrong)).toBe("");

    const right = await call("/api/auth/email/verify", { body: { email: "her@example.test", code: stub.otp, label: "Her iPad" } });
    expect(right.status).toBe(200);
    expect(right.body.session).toMatchObject({ label: "Her iPad", scopes: ["admin", "client"], email: "her@example.test" });
    expect(right.body.environment.environmentId).toBeTruthy();
    const cookie = cookieOf(right);
    expect(cookie).toMatch(/^omb_session_/);
    expect(String(right.headers["set-cookie"])).toMatch(/HttpOnly/);

    const me = await call("/api/auth/session", { headers: { cookie, origin: `https://${HOST}` } });
    expect(me.status).toBe(200);
    expect(me.body).toMatchObject({ kind: "session", email: "her@example.test", scopes: ["admin", "client"], via: "cookie" });
    expect(me.body).not.toHaveProperty("hosted");
    const config = await call("/api/config", { method: "PUT", body: { language: "en" }, headers: { cookie, origin: `https://${HOST}` } });
    expect(config.status).toBe(200);
    const listed = await call("/api/auth/sessions", { headers: { cookie, origin: `https://${HOST}` } });
    expect(listed.status).toBe(200);
    expect(listed.body.sessions.some((s: { email?: string }) => s.email === "her@example.test")).toBe(true);
  });

  it("a member address gets a chat-only session; a domain entry welcomes the whole company", async () => {
    await call("/api/auth/email/start", { body: { email: "staff@example.test" } });
    const member = await call("/api/auth/email/verify", { body: { email: "staff@example.test", code: stub.otp, label: "Staff phone" } });
    expect(member.status).toBe(200);
    expect(member.body.session.scopes).toEqual(["client"]);
    const cookie = cookieOf(member);
    const bots = await call("/api/bots", { headers: { cookie, origin: `https://${HOST}` } });
    expect(bots.status).toBe(200);
    const config = await call("/api/config", { method: "PUT", body: { language: "en" }, headers: { cookie, origin: `https://${HOST}` } });
    expect(config.status).toBe(403);

    await call("/api/auth/email/start", { body: { email: "anyone@agentada.test" } });
    const colleague = await call("/api/auth/email/verify", { body: { email: "anyone@agentada.test", code: stub.otp } });
    expect(colleague.status).toBe(200);
    expect(colleague.body.session.scopes).toEqual(["admin", "client"]);
    // no label and no browser user agent in this test client: the generic fallback
    expect(colleague.body.session.label).toBe("Unnamed device");
  });

  it("locks a source out after repeated wrong codes, like pairing does", async () => {
    let last = 0;
    for (let i = 0; i < 12; i += 1) {
      const reply = await call("/api/auth/email/verify", { body: { email: "her@example.test", code: "99999999" }, from: "198.51.100.42" });
      last = reply.status;
      if (last === 429) break;
    }
    expect(last).toBe(429);
    const other = await call("/api/auth/email/verify", { body: { email: "her@example.test", code: stub.otp }, from: "198.51.100.43" });
    expect(other.status).toBe(200);
  });

  it("revokes demoted email devices and live streams before the next frame, without changing paired devices", async () => {
    const owner = await signIn("her@example.test");
    const first = await signIn("anyone@agentada.test");
    const second = await signIn("anyone@agentada.test");
    const streams = await Promise.all([openEvents(first), openEvents(second)]);
    try {
      const ticket = await call("/api/auth/stream-ticket", { body: {}, headers: { cookie: first } });
      expect(ticket.status).toBe(200);
      const pairing = await call("/api/auth/pairing", { body: {}, headers: { cookie: owner } });
      expect(pairing.status).toBe(200);
      const paired = await call("/api/auth/pair", { body: { code: pairing.body.code, cookie: true, label: "QR device" } });
      expect(paired.status).toBe(200);
      const changed = await call("/api/config", {
        method: "PUT", headers: { cookie: owner },
        body: {
          signIn: { admins: ["her@example.test"], members: ["staff@example.test", "@agentada.test"] },
          profile: { name: "post-demotion-private-marker" },
        },
      });
      expect(changed.status).toBe(200);
      await Promise.all(streams.map((stream) => expect(stream.until(() => false, 2_000)).rejects.toThrow("SSE stream closed")));
      expect(JSON.stringify(streams.map((stream) => stream.frames))).not.toContain("post-demotion-private-marker");
      expect((await call("/api/bots", { headers: { cookie: first } })).status).toBe(401);
      expect((await call("/api/bots", { headers: { cookie: second } })).status).toBe(401);
      expect((await call(`/api/events?ticket=${ticket.body.ticket}`)).status).toBe(401);
      expect((await call("/api/auth/sessions", { headers: { cookie: cookieOf(paired) } })).status).toBe(200);

      const member = await signIn("anyone@agentada.test");
      expect((await call("/api/auth/session", { headers: { cookie: member } })).body.scopes).toEqual(["client"]);
      expect((await call("/api/config", { method: "PUT", headers: { cookie: member }, body: { language: "en" } })).status).toBe(403);
      expect((await call("/api/config", {
        method: "PUT", headers: { cookie: owner },
        body: { signIn: { admins: ["her@example.test", "@agentada.test"], members: ["staff@example.test"] } },
      })).status).toBe(200);
      expect((await call("/api/auth/session", { headers: { cookie: member } })).body.scopes).toEqual(["client"]);
    } finally { for (const stream of streams) stream.close(); }
  });

  it("sends an admin's app only the conversation that changed, and nothing more of an admins' bot once the role is gone", async () => {
    const APP = "?window=1&screens=off&frames=thread&changes=any&runs=active&replay=merged";
    const owner = await signIn("her@example.test"), email = "anyone@agentada.test";
    const asOwner = async (method: string, path: string, body: object) => {
      const answer = await call(path, { method, body, headers: { cookie: owner } });
      expect(answer.status, `${method} ${path}: ${JSON.stringify(answer.body)}`).toBeLessThan(300);
      return answer.body;
    };
    const lists = (admins: string[], members: string[]) => asOwner("PUT", "/api/config", { signIn: { admins: ["her@example.test", ...admins], members: ["staff@example.test", ...members] } });
    const board = (await asOwner("POST", "/api/bots", { name: "Board notes", visibility: "admins" })).bot.id as string;
    const desk = (await asOwner("POST", "/api/bots", { name: "Front desk", visibility: "everyone" })).bot.id as string;
    const opened = async (bot: string) => (await asOwner("POST", `/api/bots/${bot}/tasks`, { title: "Opened", select: false })).task.threadId as string;
    const [secret, open] = [await opened(board), await opened(desk)];
    const renamed = (bot: string, thread: string, title: string) => asOwner("PATCH", `/api/bots/${bot}/tasks/${thread}`, { title });
    const told = (stream: Awaited<ReturnType<typeof openEvents>>, title: string) => stream.until((frame) => frame.kind === "bot" && frame.bot.tasks.some((task: { title: string }) => task.title === title));

    const admin = await openEvents(await signIn(email), APP);
    let member: typeof admin | undefined;
    try {
      const { cursor } = admin.frames.find((frame) => frame.kind === "hello");
      await renamed(board, secret, "While an admin");
      const frame = await told(admin, "While an admin");
      expect([frame.tasksPartial, frame.bot.id, frame.bot.tasks.map((task: { threadId: string }) => task.threadId)]).toEqual([true, board, [secret]]);

      await lists([], ["@agentada.test"]);
      await renamed(board, secret, "After the role");
      await expect.poll(() => admin.closed).toBe(true);
      expect(JSON.stringify(admin.frames)).not.toContain("After the role");

      // Back as a member, from where the admin's app was: the whole of what a member may see, and of the rest nothing.
      const cookie = await signIn(email);
      member = await openEvents(cookie, `${APP}&since=${cursor}`);
      await renamed(board, secret, "While a member");
      await renamed(desk, open, "For everyone");
      const whole = await told(member, "For everyone");
      expect([whole.tasksPartial, whole.bot.id, whole.bot.tasks.length]).toEqual([undefined, desk, 2]);
      const listed = (await call("/api/bots", { headers: { cookie } })).body;
      expect(listed.bots.map((bot: { id: string }) => bot.id)).toContain(desk);
      for (const word of [board, secret, "Board notes", "While an admin", "After the role", "While a member"]) expect(JSON.stringify([listed, member.frames]), word).not.toContain(word);
    } finally {
      admin.close();
      member?.close();
      await lists(["@agentada.test"], []);
    }
  });

  it("ends an idle email stream after an external allow-list removal and never revives the old cookie", async () => {
    const cookie = await signIn("staff@example.test");
    const stream = await openEvents(cookie);
    const configPath = join(home, ".openmausbot", "config.json");
    const config = JSON.parse(readFileSync(configPath, "utf8"));
    try {
      // The fleet agent and CLI update this file outside the running server.
      writeFileSync(configPath, JSON.stringify({ ...config, signIn: { ...config.signIn, members: [] } }));
      await expect(stream.until(() => false, 2_000)).rejects.toThrow("SSE stream closed");
      expect((await call("/api/bots", { headers: { cookie } })).status).toBe(401);
      expect((await call("/api/auth/email/start", { body: { email: "staff@example.test" } })).status).toBe(403);
      writeFileSync(configPath, JSON.stringify(config));
      expect((await call("/api/bots", { headers: { cookie } })).status).toBe(401);
    } finally { stream.close(); writeFileSync(configPath, JSON.stringify(config)); }
  });
});

describe("MausBot's app sign-in for a self-hosted member", () => {
  const app = { origin: EXTENSION };
  const from = "198.51.100.77";
  const appVerify = async (email: string, headers: Record<string, string> = app, extra: Record<string, unknown> = {}) => {
    expect((await call("/api/auth/email/start", { body: { email }, from })).status).toBe(200);
    return call("/api/auth/email/app-verify", { body: { email, code: stub.otp, label: "MausBot (Chrome)", installation: MBX, platform: "chrome", ...extra }, headers, from });
  };
  const bearer = (token: string) => ({ authorization: `Bearer ${token}` });

  it("advertises the app sign-in, and gives MausBot a bearer token in the body and never a cookie", async () => {
    const probe = await call("/.well-known/openmausbot/environment");
    expect(probe.body.capabilities.extension).toMatchObject({ login: false, emailApp: true, hostedApp: false });
    const signedIn = await appVerify("staff@example.test");
    expect(signedIn.status).toBe(200);
    expect(signedIn.headers["set-cookie"]).toBeUndefined();
    expect(signedIn.body).toMatchObject({ token: expect.stringMatching(/^omb_sess_/), role: "member", session: { scopes: ["client"], email: "staff@example.test", installation: MBX } });
    expect(signedIn.body.environment.environmentId).toBeTruthy();
    expect((await call("/api/bots", { headers: bearer(signedIn.body.token) })).status).toBe(200);
  });

  it("refuses a web page, a bad installation, and keeps each existing refusal with a code", async () => {
    const page = await call("/api/auth/email/app-verify", { body: { email: "staff@example.test", code: stub.otp, installation: MBX, platform: "chrome" }, headers: { origin: `https://${HOST}` }, from });
    expect(page).toMatchObject({ status: 403, body: { code: "email_app_not_extension" } });
    expect((await appVerify("staff@example.test", app, { installation: "mbx_short" }))).toMatchObject({ status: 400, body: { code: "email_app_bad_request" } });
    const wrong = await call("/api/auth/email/app-verify", { body: { email: "staff@example.test", code: "00000000", installation: MBX, platform: "chrome" }, headers: app, from: "198.51.100.78" });
    expect(wrong).toMatchObject({ status: 401, body: { code: "email_code_wrong" } });
    expect((await call("/api/auth/email/start", { body: { email: "stranger@else.test" }, from: "198.51.100.79" }))).toMatchObject({ status: 403, body: { code: "email_not_allowed" } });
  });

  it("lets a member's own session make a code for itself, with the member's address and scopes and never more", async () => {
    const member = (await appVerify("staff@example.test")).body.token as string;
    const made = await call("/api/auth/member-code", { body: { scopes: ["admin", "client"], installation: MBX, renewal: true }, headers: bearer(member) });
    expect(made).toMatchObject({ status: 200, body: { member: true } });
    const paired = await call("/api/auth/pair", { body: { code: made.body.credential, label: "MausBot (Chrome)", installation: MBX } });
    expect(paired.status).toBe(200);
    expect(paired.body.session).toMatchObject({ scopes: ["client"], email: "staff@example.test", installation: MBX });
    expect((await call("/api/auth/member-code", { body: { installation: "mbx_" + "Q".repeat(22) }, headers: bearer(member) })).status, "a copy makes a code for itself only").toBe(403);
    expect((await call("/api/auth/member-code", { body: {}, headers: bearer(member) })).status, "and always names it").toBe(400);
  });

  it("ends an app session with session_revoked when the member leaves the sign-in list", async () => {
    const token = (await appVerify("staff@example.test")).body.token as string;
    const configPath = join(home, ".openmausbot", "config.json");
    const config = JSON.parse(readFileSync(configPath, "utf8"));
    try {
      writeFileSync(configPath, JSON.stringify({ ...config, signIn: { ...config.signIn, members: [] } }));
      await expect.poll(async () => (await call("/api/bots", { headers: bearer(token) })).body.code, { timeout: 5_000 }).toBe("session_revoked");
    } finally { writeFileSync(configPath, JSON.stringify(config)); }
  });

  it("gives the phone app a bearer token in the body, and still refuses any caller a browser sends", async () => {
    const probe = await call("/.well-known/openmausbot/environment");
    expect(probe.body.capabilities).toMatchObject({ emailSignIn: true, phoneEmail: 1 });
    const phone = async (extra: Record<string, unknown>, headers: Record<string, string> = {}, ip = "198.51.100.81") => {
      expect((await call("/api/auth/email/start", { body: { email: "staff@example.test" }, from: ip })).status).toBe(200);
      return call("/api/auth/email/app-verify", { body: { email: "staff@example.test", code: stub.otp, label: "Ada's iPhone", ...extra }, headers, from: ip });
    };
    const signedIn = await phone({ platform: "ios" });
    expect(signedIn.status).toBe(200);
    expect(signedIn.headers["set-cookie"]).toBeUndefined();
    expect(signedIn.body).toMatchObject({ token: expect.stringMatching(/^omb_sess_/), role: "member", session: { scopes: ["client"], email: "staff@example.test", label: "Ada's iPhone" } });
    expect(signedIn.body.session.installation).toBeUndefined();
    expect((await call("/api/bots", { headers: bearer(signedIn.body.token) })).status).toBe(200);
    expect((await phone({ platform: "android" }, {}, "198.51.100.82")).status).toBe(200);
    // Security: a browser always sends Origin on a POST, so no web page reaches the phone's door.
    expect((await phone({ platform: "ios" }, { origin: `https://${HOST}` }, "198.51.100.83"))).toMatchObject({ status: 403, body: { code: "email_app_not_extension" } });
    expect((await phone({ platform: "chrome", installation: MBX }, {}, "198.51.100.84"))).toMatchObject({ status: 400, body: { code: "email_app_bad_request" } });
    expect((await phone({}, {}, "198.51.100.85"))).toMatchObject({ status: 400, body: { code: "email_app_bad_request" } });
  });
});

describe("the one-click page for MausBot", () => {
  const verifier = randomBytes(32).toString("base64url");
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  const query = new URLSearchParams({ challenge, id: EXTENSION_ID, installation: MBX }).toString();
  const form = (cookie: string, body: string, origin = `https://${HOST}`) => new Promise<Reply>((resolve, reject) => {
    const req = httpRequest({ hostname: "127.0.0.1", port: PORT, path: "/pair/extension", method: "POST", headers: {
      host: HOST, "x-forwarded-for": "203.0.113.9", "x-forwarded-proto": "https", origin, cookie, "content-type": "application/x-www-form-urlencoded",
    } }, (res) => { let raw = ""; res.on("data", (c) => (raw += c)); res.on("end", () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: raw })); });
    req.on("error", reject); req.end(body);
  });

  it("asks a signed-in person, then sends a code bound to the challenge to MausBot's own address", async () => {
    expect((await call(`/pair/extension?${query}`)).status).toBe(401);
    expect((await call(`/pair/extension?${new URLSearchParams({ challenge, id: "a".repeat(32), installation: MBX })}`)).status, "an extension ID not let in").toBe(400);
    const cookie = await signIn("her@example.test");
    const shown = await call(`/pair/extension?${query}`, { headers: { cookie } });
    expect(shown.status).toBe(200);
    expect(shown.body).toContain("Connect MausBot?");
    expect(String(shown.headers["content-security-policy"])).toContain("frame-ancestors 'none'");
    expect((await form(cookie, `${query}&answer=connect`, "https://evil.test")).status, "a cross-site form").toBe(403);
    const target = (reply: Reply) => String(reply.body).match(/http-equiv="refresh" content="0;url=([^"]+)"/)?.[1]?.replace(/&#35;/g, "#") ?? "";
    expect(target(await form(cookie, `${query}&answer=cancel`))).toBe(`https://${EXTENSION_ID}.chromiumapp.org/#error=denied`);
    const sent = await form(cookie, `${query}&answer=connect`);
    expect(sent.status).toBe(200);
    expect(String(sent.headers["content-security-policy"])).toContain(`form-action 'self' https://${EXTENSION_ID}.chromiumapp.org/`);
    const location = new URL(target(sent));
    expect(location.origin).toBe(`https://${EXTENSION_ID}.chromiumapp.org`);
    const code = new URLSearchParams(location.hash.slice(1)).get("code")!;
    const without = await call("/api/auth/pair", { body: { code, label: "MausBot (Chrome)", installation: MBX }, from: "198.51.100.90" });
    expect(without.status, "no verifier, no session").toBe(401);
    const traded = await call("/api/auth/pair", { body: { code, label: "MausBot (Chrome)", installation: MBX, verifier }, from: "198.51.100.90" });
    expect(traded.status).toBe(200);
    expect(traded.body.session).toMatchObject({ label: "MausBot (Chrome)", installation: MBX, scopes: ["admin", "client"] });
  });
});
