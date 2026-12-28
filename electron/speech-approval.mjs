import { sign } from "node:crypto";

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

function isId(value) {
  return typeof value === "string" && uuid.test(value);
}

function requireApproval(ok) {
  if (!ok) throw new Error("Speech approval denied");
}

async function challengeFrame(reader) {
  const chunks = [];
  let length = 0;
  for (;;) {
    const { done, value } = await reader.read();
    requireApproval(!done);
    length += value.length;
    requireApproval(length <= 150_000);
    chunks.push(value);
    const newline = value.indexOf(10);
    if (newline < 0) continue;
    requireApproval(newline === value.length - 1);
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  }
}

// Only main has the enrolled key. Reconstruct the signed bytes from native consent.
export async function approveSpeech(mac, call, fetch, line, desktop) {
  const origin = new URL(call.endpoint).origin;
  const server = desktop ?? origin;
  const { audience, signal, stop } = call;
  const scope = line ? ["quick", line.sendId, line.text] : ["call"];
  async function post(step, data) {
    requireApproval(call.current());
    const response = await fetch(origin + "/api/speech/devices/" + step, {
      method: "POST", redirect: "error", cache: "no-store", signal,
      headers: { "Content-Type": "application/json" }, body: JSON.stringify(data),
    });
    requireApproval(response.status === 200 && !response.redirected && call.current());
    return response;
  }
  try {
    requireApproval(desktop === undefined ? server.startsWith("https://") :
      /^desktop:[a-f0-9]{32}$/.test(desktop) && /^http:\/\/127\.0\.0\.1:\d+$/.test(origin));
    requireApproval(server === mac.server && mac.privateKey.asymmetricKeyType === "ed25519");
    const response = await post("challenge", { server, device: mac.device, audience, line });
    requireApproval(response.headers.get("content-type") === "application/x-ndjson");
    requireApproval(call.current());
    const reader = response.body.getReader();
    signal.addEventListener("abort", () => { void reader.cancel().catch(() => {}); }, { once: true });
    const { id, payload } = await challengeFrame(reader);
    const nonce = JSON.parse(Buffer.from(payload, "base64").toString("utf8"))[1];
    const expected = Buffer.from(JSON.stringify(["speech-v1", nonce, mac.registration, audience, ...scope, server]));
    requireApproval(isId(id) && isId(nonce) && expected.toString("base64") === payload && call.current());
    // EOF, a second frame, or a transport error invalidates the grant.
    void reader.read().then(stop, stop);
    const signature = sign(null, expected, mac.privateKey).toString("base64");
    const confirmed = await post("confirm", { id, signature });
    const { grant } = await confirmed.json();
    requireApproval(isId(grant) && call.current());
    return grant;
  } catch (error) {
    stop();
    throw error;
  }
}
