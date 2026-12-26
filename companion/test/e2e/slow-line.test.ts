import { randomBytes } from "node:crypto";
import { Duplex } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { credentialHash, keyId, psk } from "../../src/e2e/credentials.ts";
import { generateKeyPair, TRANSPORT_DIRECT } from "../../src/e2e/noise.ts";
import { E2ESession, SEND_BUFFER_HIGH, type RecordTransport } from "../../src/e2e/session.ts";
import { PING_INTERVAL_MS, PING_TIMEOUT_MS } from "../../src/e2e/yamux.ts";

const MB = 1024 * 1024;
const STEP_MS = 100;

/** One way of a line: `rate` bytes a second arrive at the other end. What is sent waits in the sender's buffer, or in
 * the relay, which takes 1 MiB without the sender noticing that it waits. */
class Line implements RecordTransport {
  deliver: (message: Uint8Array) => void = () => {};
  closed: number | null = null;
  relay = false;
  /** False once the other end is gone: the line still takes bytes, and they arrive nowhere. */
  reaches = true;
  readonly #waiting: Uint8Array[] = [];
  #bytes = 0;
  #drained: Array<() => void> = [];
  #may = 0;
  rate: number;

  constructor(rate: number) {
    this.rate = rate;
  }

  get bufferedAmount(): number {
    return this.relay ? Math.max(0, this.#bytes - MB) : this.#bytes;
  }

  send(message: Uint8Array): void {
    this.#waiting.push(message);
    this.#bytes += message.length;
  }

  close(code: number): void {
    this.closed = code;
  }

  onceDrained(listener: () => void): void {
    this.#drained.push(listener);
  }

  move(ms: number): void {
    this.#may = Math.min(this.#may + this.rate * ms / 1000, Math.max(this.rate * ms / 1000, this.#waiting[0]?.length ?? 0));
    while (this.#waiting.length > 0 && this.#waiting[0]!.length <= this.#may) {
      const message = this.#waiting.shift()!;
      this.#may -= message.length;
      this.#bytes -= message.length;
      if (this.reaches) this.deliver(message);
    }
    if (this.bufferedAmount <= SEND_BUFFER_HIGH / 4) for (const listener of this.#drained.splice(0)) listener();
  }
}

const FAST = 100 * MB;

/** What the computer's app does with a request: "GET <bytes>" is answered with a file, a file with how much came. */
function app(): Duplex {
  let request = "";
  let bytes = 0;
  return new Duplex({
    read() {},
    write(chunk: Buffer, _encoding, done) {
      if (bytes === 0) request = chunk.toString("latin1", 0, 20);
      bytes += chunk.length;
      done();
    },
    final(done) {
      const wanted = /^GET (\d+)$/.exec(request)?.[1];
      this.push(wanted ? Buffer.alloc(Number(wanted), 7) : `got ${bytes}`);
      this.push(null);
      done();
    },
  });
}

/** A paired phone and its computer, with a line of its own each way. */
function connect({ up = FAST, down = FAST, relay = false, phonePingMs = PING_INTERVAL_MS, pingTimeoutMs = PING_TIMEOUT_MS } = {}) {
  const staticKey = generateKeyPair();
  const phonePsk = psk(credentialHash("fixture"), keyId(staticKey.publicKey));
  const toComputer = new Line(up);
  const toPhone = new Line(down);
  toComputer.relay = toPhone.relay = relay;
  const computer = E2ESession.computer<string>({
    transport: toPhone,
    transportByte: TRANSPORT_DIRECT,
    staticKey,
    candidates: () => [{ id: "phone", psk: phonePsk }],
    connectOrigin: async () => app(),
  });
  toComputer.deliver = (message) => computer.receive(message, true);
  const phone = E2ESession.phone({ transport: toComputer, transportByte: TRANSPORT_DIRECT, remoteStatic: staticKey.publicKey, psk: phonePsk, app: "test/1", pingIntervalMs: phonePingMs, pingTimeoutMs });
  toPhone.deliver = (message) => phone.receive(message, true);
  const pass = async (ms: number) => {
    for (let gone = 0; gone < ms; gone += STEP_MS) {
      await vi.advanceTimersByTimeAsync(STEP_MS);
      toComputer.move(STEP_MS);
      toPhone.move(STEP_MS);
    }
  };
  /** Sends a request on a stream of its own; what has come back so far is in `answer`. */
  const ask = (request: Buffer | string) => {
    const got = { answer: Buffer.alloc(0) };
    const stream = phone.openStream();
    stream.on("data", (chunk: Buffer) => { got.answer = Buffer.concat([got.answer, chunk]); });
    stream.end(request);
    return got;
  };
  return { phone, computer, toComputer, toPhone, pass, ask };
}

describe("a session on a slow line", () => {
  beforeEach(() => { vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "performance"] }); });
  afterEach(() => { vi.useRealTimers(); });

  it.each([
    ["the phone sends", { up: MB / 16 }],
    ["the phone sends through the relay", { up: MB / 16, relay: true }],
    // So slow that the computer has nothing to say but its pings for minutes.
    ["the phone sends at a crawl", { up: MB / 100 }, 1],
  ])("stays open while a file %s takes minutes", async (_what, line, size = 6) => {
    const { phone, computer, pass, ask } = connect(line);
    await pass(1_000);
    const file = randomBytes(size * MB);
    const got = ask(file);
    await pass(110_000);
    expect(got.answer.toString()).toBe(`got ${file.length}`);
    expect([phone.state, computer.state]).toEqual(["open", "open"]);
  }, 60_000);

  it.each([
    ["the phone reads", { down: MB / 16 }],
    ["the phone reads through the relay", { down: MB / 16, relay: true }],
    // The phone apps wait for each answer before their next ping goes out.
    ["a phone app reads through the relay", { down: MB / 16, relay: true, phonePingMs: PING_INTERVAL_MS + PING_TIMEOUT_MS }],
  ])("stays open while a file %s takes minutes", async (_what, line) => {
    const { phone, computer, pass, ask } = connect(line);
    await pass(1_000);
    const got = ask(`GET ${6 * MB}`);
    await pass(110_000);
    expect(got.answer.length).toBe(6 * MB);
    expect([phone.state, computer.state]).toEqual(["open", "open"]);
  }, 60_000);

  it("stays open while many pictures come at once through the relay", async () => {
    const { phone, computer, pass, ask } = connect({ down: MB / 8, relay: true });
    await pass(1_000);
    const pictures = Array.from({ length: 10 }, () => ask("GET 800000"));
    await pass(80_000);
    expect(pictures.map(({ answer }) => answer.length)).toEqual(pictures.map(() => 800_000));
    expect([phone.state, computer.state]).toEqual(["open", "open"]);
  }, 60_000);

  it("stays open when many pictures are asked for right after a phone app's ping", async () => {
    // Its next ping goes out half a minute later, and until then the computer has to go on without a word from it.
    const phonePingMs = PING_INTERVAL_MS + PING_TIMEOUT_MS + 500;
    const { phone, computer, pass, ask } = connect({ down: MB / 16, relay: true, phonePingMs });
    await pass(phonePingMs + STEP_MS);
    const pictures = Array.from({ length: 10 }, () => ask("GET 800000"));
    await pass(150_000);
    expect(pictures.map(({ answer }) => answer.length)).toEqual(pictures.map(() => 800_000));
    expect([phone.state, computer.state]).toEqual(["open", "open"]);
  }, 60_000);

  it("goes on with a file after the line stood still for a while", async () => {
    const { phone, computer, toComputer, pass, ask } = connect({ up: MB / 16 });
    await pass(1_000);
    const file = randomBytes(3 * MB);
    const got = ask(file);
    await pass(PING_INTERVAL_MS);
    toComputer.rate = 0;
    await pass(2.5 * PING_TIMEOUT_MS);
    toComputer.rate = MB / 16;
    await pass(50_000);
    expect(got.answer.toString()).toBe(`got ${file.length}`);
    expect([phone.state, computer.state]).toEqual(["open", "open"]);
  }, 60_000);

  it.each([
    ["while the phone sends", { up: MB / 16 }, true],
    ["while the phone sends through the relay", { up: MB / 16, relay: true }, true],
    ["while the phone reads", { down: MB / 16 }, false],
    ["while the phone reads through the relay", { down: MB / 16, relay: true }, false],
  ])("ends when nothing comes from the other end any more, %s a file", async (_when, line, sends) => {
    const { phone, computer, toComputer, toPhone, pass, ask } = connect(line);
    await pass(1_000);
    ask(sends ? randomBytes(6 * MB) : `GET ${6 * MB}`);
    await pass(PING_INTERVAL_MS + PING_TIMEOUT_MS);
    expect([phone.state, computer.state]).toEqual(["open", "open"]);
    toComputer.reaches = toPhone.reaches = false;
    await pass(PING_INTERVAL_MS + 2.1 * PING_TIMEOUT_MS);
    expect([phone.state, computer.state]).toEqual(["closed", "closed"]);
    expect([toComputer.closed, toPhone.closed]).toEqual([1001, 1001]);
  }, 60_000);

  it("ends in time when the other end is gone although the line still takes what is written", async () => {
    const { phone, computer, toComputer, toPhone, pass, ask } = connect();
    await pass(1_000);
    // A file that has long arrived gives nobody more time.
    ask(randomBytes(MB));
    const events = phone.openStream();
    events.write("GET /api/events");
    await pass(2 * PING_INTERVAL_MS);
    toComputer.reaches = toPhone.reaches = false;
    // The computer goes on writing events, and the line goes on taking them.
    const writing = setInterval(() => computer.mux?.write(events.streamId, Buffer.from("data: 1\n\n")), 500);
    await pass(PING_INTERVAL_MS + 1.2 * PING_TIMEOUT_MS);
    clearInterval(writing);
    expect(computer.state).toBe("closed");
    expect(toPhone.closed).toBe(1001);
  });

  it("does not end an idle session that answers", async () => {
    const { phone, computer, pass } = connect();
    await pass(5 * PING_INTERVAL_MS);
    expect([phone.state, computer.state]).toEqual(["open", "open"]);
  });
});

it("reads what came in while its process was held up before it ends a session", async () => {
  const { phone, computer, toComputer, toPhone } = connect({ pingTimeoutMs: 500, phonePingMs: 100 });
  const arrive = () => { toComputer.move(1); toPhone.move(1); };
  // Until both ends know each other, and the phone's first ping is on its way.
  while (phone.records.sent < 1) await new Promise((resolve) => { arrive(); setTimeout(resolve, 1); });
  await new Promise<void>((resolve) => {
    setImmediate(() => {
      const until = performance.now() + 700;
      while (performance.now() < until);
      // As with a socket: timers that are due run first, then what came in is read.
      setImmediate(() => { arrive(); arrive(); resolve(); });
    });
  });
  await new Promise((resolve) => setTimeout(resolve, 100));
  expect(phone.state).toBe("open");
  phone.close(1000);
  computer.close(1000);
});
