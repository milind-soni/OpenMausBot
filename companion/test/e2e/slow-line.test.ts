import { randomBytes } from "node:crypto";
import { PassThrough, type Duplex } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { credentialHash, keyId, psk } from "../../src/e2e/credentials.ts";
import { generateKeyPair, TRANSPORT_DIRECT } from "../../src/e2e/noise.ts";
import { E2ESession, SEND_BUFFER_HIGH, type RecordTransport } from "../../src/e2e/session.ts";
import { PING_INTERVAL_MS, PING_TIMEOUT_MS } from "../../src/e2e/yamux.ts";

const MB = 1024 * 1024;
const STEP_MS = 100;

/** One way of a line: what is sent waits in the sender's buffer, and `rate` bytes a second arrive at the other end. */
class Line implements RecordTransport {
  deliver: (message: Uint8Array) => void = () => {};
  closed: number | null = null;
  bufferedAmount = 0;
  /** False once the other end is gone: the line still takes bytes, and they arrive nowhere. */
  reaches = true;
  readonly #waiting: Uint8Array[] = [];
  #drained: Array<() => void> = [];
  #may = 0;
  rate: number;

  constructor(rate: number) {
    this.rate = rate;
  }

  send(message: Uint8Array): void {
    this.#waiting.push(message);
    this.bufferedAmount += message.length;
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
      this.bufferedAmount -= message.length;
      if (this.reaches) this.deliver(message);
    }
    if (this.bufferedAmount <= SEND_BUFFER_HIGH / 4) for (const listener of this.#drained.splice(0)) listener();
  }
}

const FAST = 100 * MB;

/** A paired phone and its computer, with a line of its own each way. */
function connect({ up = FAST, down = FAST } = {}) {
  const staticKey = generateKeyPair();
  const phonePsk = psk(credentialHash("fixture"), keyId(staticKey.publicKey));
  const toComputer = new Line(up);
  const toPhone = new Line(down);
  const origins: Duplex[] = [];
  const computer = E2ESession.computer<string>({
    transport: toPhone,
    transportByte: TRANSPORT_DIRECT,
    staticKey,
    candidates: () => [{ id: "phone", psk: phonePsk }],
    connectOrigin: async () => {
      const origin = new PassThrough();
      origins.push(origin);
      return origin;
    },
  });
  toComputer.deliver = (message) => computer.receive(message, true);
  const phone = E2ESession.phone({ transport: toComputer, transportByte: TRANSPORT_DIRECT, remoteStatic: staticKey.publicKey, psk: phonePsk, app: "test/1" });
  toPhone.deliver = (message) => phone.receive(message, true);
  const pass = async (ms: number) => {
    for (let gone = 0; gone < ms; gone += STEP_MS) {
      await vi.advanceTimersByTimeAsync(STEP_MS);
      toComputer.move(STEP_MS);
      toPhone.move(STEP_MS);
    }
  };
  return { phone, computer, toComputer, toPhone, pass };
}

describe("a session on a slow line", () => {
  beforeEach(() => { vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "performance"] }); });
  afterEach(() => { vi.useRealTimers(); });

  it.each([
    ["the phone sends", { up: MB / 16 }],
    ["the phone reads", { down: MB / 16 }],
  ])("stays open while a file %s takes minutes", async (_what, rates) => {
    const { phone, computer, pass } = connect(rates);
    await pass(1_000);
    // The origin hands back what it gets, so one stream loads whichever way is slow.
    const stream = phone.openStream();
    let back = 0;
    stream.on("data", (chunk: Buffer) => { back += chunk.length; });
    const file = randomBytes(6 * MB);
    stream.end(file);
    await pass(100_000);
    expect(back).toBe(file.length);
    expect([phone.state, computer.state]).toEqual(["open", "open"]);
  }, 60_000);

  it("ends when the other end takes nothing any more, also in the middle of a file", async () => {
    const { phone, computer, toComputer, toPhone, pass } = connect({ up: MB / 16 });
    await pass(1_000);
    phone.openStream().end(randomBytes(6 * MB));
    await pass(PING_INTERVAL_MS + PING_TIMEOUT_MS);
    expect(phone.state).toBe("open");
    toComputer.rate = toPhone.rate = 0;
    await pass(PING_INTERVAL_MS + 2 * PING_TIMEOUT_MS);
    expect([phone.state, computer.state]).toEqual(["closed", "closed"]);
    expect([toComputer.closed, toPhone.closed]).toEqual([1001, 1001]);
  }, 60_000);

  it("ends in time when the other end is gone although the line still takes what is written", async () => {
    const { phone, computer, toComputer, toPhone, pass } = connect();
    await pass(1_000);
    const events = phone.openStream();
    events.write("GET /api/events");
    await pass(1_000);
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
