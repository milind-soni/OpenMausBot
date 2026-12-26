// One encrypted session over any message transport: the handshake, then records carrying yamux frames, each stream
// a Node Duplex. The computer pipes every stream to its own origin socket; the phone hands streams to an HTTP stack.
import { Duplex } from "node:stream";

import {
  CLOSE,
  computerAccept,
  encodePayload1,
  HANDSHAKE_DEADLINE_MS,
  newConn,
  NoiseError,
  NONCE_LIMIT,
  phoneHello,
  type KeyPair,
  type Payload1,
  type PhoneHello,
  type PskCandidate,
  type SessionKeys,
  type TransportByte,
} from "./noise.ts";
import { b64u } from "./credentials.ts";
import { decodeFrame, encodeFrame, GO_AWAY, Mux, PING_INTERVAL_MS, PING_TIMEOUT_MS, YamuxError, type Frame, type Role } from "./yamux.ts";

/** A sender stops writing records while the socket holds more than this. */
export const SEND_BUFFER_HIGH = 1024 * 1024;
/** When more than this has gone either way since the last answered ping, a ping or its answer may wait behind it, in a
 * socket or in the relay. */
const BUSY_BYTES = 64 * 1024;

/** A WebSocket, as the session needs it: binary messages out, a close, and backpressure. */
export interface RecordTransport {
  send(message: Uint8Array): void;
  close(code: number, reason?: string): void;
  readonly bufferedAmount: number;
  onceDrained(listener: () => void): void;
}

export class SessionClosed extends Error {
  readonly code: number;
  constructor(code: number) {
    super(`e2e session closed (${code})`);
    this.code = code;
  }
}

interface Timers {
  pingIntervalMs?: number;
  pingTimeoutMs?: number;
  handshakeDeadlineMs?: number;
}

export interface ComputerSessionOptions<Id> extends Timers {
  transport: RecordTransport;
  transportByte: TransportByte;
  staticKey: KeyPair;
  /** Read when message 1 arrives, so a revoke or a closed pairing window applies at once. */
  candidates(): ReadonlyArray<PskCandidate<Id>>;
  /** A fresh connection to the private origin listener, per stream. */
  connectOrigin(): Promise<Duplex>;
  opened?(id: Id, payload1: Payload1): void;
}

export interface PhoneSessionOptions extends Timers {
  transport: RecordTransport;
  transportByte: TransportByte;
  remoteStatic: Uint8Array;
  psk: Uint8Array;
  app: string;
  /** Test-only. */
  ephemeral?: KeyPair;
}

const noop = () => {};

export class MuxStream extends Duplex {
  readonly streamId: number;
  readonly #session: E2ESession<unknown>;
  #pending: Buffer | null = null;
  #pendingDone: ((error?: Error | null) => void) | null = null;
  #ungranted = 0;

  constructor(session: E2ESession<unknown>, streamId: number) {
    super({ allowHalfOpen: true, readableHighWaterMark: 256 * 1024 });
    this.#session = session;
    this.streamId = streamId;
    // A reset reaches whoever listens; without a listener it must not take the process down.
    this.on("error", noop);
  }

  override _write(chunk: Buffer, _encoding: BufferEncoding, done: (error?: Error | null) => void): void {
    this.#pending = chunk;
    this.#pendingDone = done;
    this.flush();
  }

  override _final(done: (error?: Error | null) => void): void {
    this.#session.mux?.finish(this.streamId);
    done();
  }

  override _read(): void {
    if (this.#ungranted === 0) return;
    const bytes = this.#ungranted;
    this.#ungranted = 0;
    this.#session.mux?.consumed(this.streamId, bytes);
  }

  override _destroy(error: Error | null, done: (error?: Error | null) => void): void {
    const mux = this.#session.mux;
    if (mux?.has(this.streamId)) mux.reset(this.streamId);
    this.#session.forget(this.streamId);
    const pendingDone = this.#pendingDone;
    this.#pending = null;
    this.#pendingDone = null;
    pendingDone?.(error ?? new Error("stream reset"));
    done(error);
  }

  /** Granted back as the reader takes it, so a slow reader slows the sender. */
  deliver(data: Buffer): void {
    if (this.push(data)) this.#session.mux?.consumed(this.streamId, data.length);
    else this.#ungranted += data.length;
  }

  remoteEnded(): void {
    this.push(null);
  }

  remoteReset(): void {
    if (!this.destroyed) this.destroy(new Error("stream reset"));
  }

  flush(): void {
    const mux = this.#session.mux;
    while (this.#pending && this.#pending.length > 0) {
      if (!mux || !mux.has(this.streamId)) return void this.destroy(new Error("stream reset"));
      if (this.#session.congested) return this.#session.whenDrained(() => this.flush());
      
      const taken = mux.write(this.streamId, this.#pending);
      if (taken === 0) return;
      this.#pending = this.#pending.subarray(taken);
    }
    const done = this.#pendingDone;
    this.#pending = null;
    this.#pendingDone = null;
    done?.();
  }
}

type State = "handshake" | "open" | "closed";

export class E2ESession<Id> {
  readonly role: Role;
  readonly #transport: RecordTransport;
  readonly #streams = new Map<number, MuxStream>();
  readonly #timers: Required<Timers>;
  #state: State = "handshake";
  #keys: SessionKeys | null = null;
  #mux: Mux | null = null;
  #accept: ((message: Buffer) => void) | null = null;
  #deadline: ReturnType<typeof setTimeout> | null = null;
  #pingTimer: ReturnType<typeof setInterval> | null = null;
  #pongTimer: ReturnType<typeof setTimeout> | null = null;
  #pingCounter = 0;
  /** The ping that waits for its answer, and what had gone either way before it. */
  #awaited: { value: number; moved: number } | null = null;
  /** Bytes of records, both ways: so far, and before the last answered ping. */
  #moved = 0;
  #movedAnswered = 0;
  /** When the peer's last record arrived. */
  #heardAt = 0;
  #drainWaiters: Array<() => void> = [];
  #settleReady!: (error?: Error) => void;
  #settleClosed!: (code: number) => void;
  #connectOrigin: (() => Promise<Duplex>) | null = null;
  #removed = false;
  /** The computer side: which device (or pairing window) this is. */
  peer: Id | null = null;
  readonly ready: Promise<void>;
  readonly closed: Promise<number>;

  private constructor(role: Role, transport: RecordTransport, timers: Timers) {
    this.role = role;
    this.#transport = transport;
    this.#timers = {
      pingIntervalMs: timers.pingIntervalMs ?? PING_INTERVAL_MS,
      pingTimeoutMs: timers.pingTimeoutMs ?? PING_TIMEOUT_MS,
      handshakeDeadlineMs: timers.handshakeDeadlineMs ?? HANDSHAKE_DEADLINE_MS,
    };
    this.ready = new Promise((resolve, reject) => {
      this.#settleReady = (error) => (error ? reject(error) : resolve());
    });
    this.ready.catch(noop);
    this.closed = new Promise((resolve) => {
      this.#settleClosed = resolve;
    });
    this.#deadline = setTimeout(() => this.close(CLOSE.deadline), this.#timers.handshakeDeadlineMs);
    this.#deadline.unref?.();
  }

  /** Waits for message 1. Anything wrong with it closes 4001 and nothing else is sent. */
  static computer<Id>(options: ComputerSessionOptions<Id>): E2ESession<Id> {
    const session = new E2ESession<Id>("computer", options.transport, options);
    session.#connectOrigin = options.connectOrigin;
    session.#accept = (message) => {
      const accepted = computerAccept({ staticKey: options.staticKey, transport: options.transportByte, candidates: options.candidates() }, message);
      if (!accepted) return session.close(CLOSE.rejected);
      options.transport.send(accepted.message2);
      session.peer = accepted.id;
      session.#start(accepted.keys);
      options.opened?.(accepted.id, accepted.payload1);
    };
    return session;
  }

  /** Sends message 1 now. `ready` rejects with a NoiseError when the computer can't be verified: a hard stop. */
  static phone(options: PhoneSessionOptions): E2ESession<never> {
    const session = new E2ESession<never>("phone", options.transport, options);
    const conn = newConn();
    const hello: PhoneHello = phoneHello(
      { remoteStatic: options.remoteStatic, psk: options.psk, transport: options.transportByte, ephemeral: options.ephemeral },
      encodePayload1(conn, options.app),
      b64u(conn),
    );
    session.#accept = (message) => {
      let keys: SessionKeys;
      try {
        keys = hello.finish(message);
      } catch (error) {
        session.#settleReady(error as Error);
        return session.close(CLOSE.protocol);
      }
      session.#start(keys);
    };
    options.transport.send(hello.message1);
    return session;
  }

  get mux(): Mux | null {
    return this.#mux;
  }

  /** The phone side: the computer said, inside the encryption, that this device was removed. Only this, or a 4001 on
   * a direct route, means "pair again"; a bare 4001 through the relay may be the relay's own and means "keep trying". */
  get removed(): boolean {
    return this.#removed;
  }

  get state(): State {
    return this.#state;
  }

  /** Records each way so far, for diagnostics. */
  get records(): { sent: number; received: number } {
    return { sent: this.#keys?.send.nonce ?? 0, received: this.#keys?.receive.nonce ?? 0 };
  }

  get congested(): boolean {
    return this.#transport.bufferedAmount > SEND_BUFFER_HIGH;
  }

  get activeStreams(): number {
    return this.#streams.size;
  }

  whenDrained(listener: () => void): void {
    this.#drainWaiters.push(listener);
    if (this.#drainWaiters.length > 1) return;
    this.#transport.onceDrained(() => {
      const waiters = this.#drainWaiters;
      this.#drainWaiters = [];
      for (const waiter of waiters) waiter();
    });
  }

  forget(streamId: number): void {
    this.#streams.delete(streamId);
  }

  /** Every message the transport receives, in order. */
  receive(message: Uint8Array, binary: boolean): void {
    if (this.#state === "closed") return;
    if (this.#state === "handshake") {
      const accept = this.#accept;
      this.#accept = null;
      if (!binary || !accept) return this.close(this.role === "computer" ? CLOSE.rejected : CLOSE.protocol);
      return accept(Buffer.from(message));
    }
    if (!binary) return this.close(CLOSE.protocol);
    let plaintext: Buffer;
    try {
      plaintext = (this.#keys as SessionKeys).receive.open(message);
    } catch {
      return this.close(CLOSE.protocol);
    }
    this.#moved += message.length;
    this.#heardAt = performance.now();
    try {
      (this.#mux as Mux).receive(decodeFrame(plaintext));
    } catch (error) {
      if (!(error instanceof YamuxError)) throw error;
      this.#mux?.protocolError();
      this.close(CLOSE.protocol);
    }
  }

  /** The phone side. */
  openStream(): MuxStream {
    if (this.#state !== "open" || !this.#mux) throw new SessionClosed(CLOSE.normal);
    const streamId = this.#mux.open();
    const stream = new MuxStream(this as E2ESession<unknown>, streamId);
    this.#streams.set(streamId, stream);
    return stream;
  }

  /** The computer side: the device was removed. The phone hears it authenticated, then the 4001 close. */
  remove(): void {
    if (this.#state === "open") this.#mux?.goAway(GO_AWAY.removed);
    this.close(CLOSE.rejected);
  }

  /** A planned close (quit, sleep, restart): GoAway first, so the peer knows it isn't an error. */
  shutdown(): void {
    if (this.#state === "open") this.#mux?.goAway(GO_AWAY.normal);
    this.close(CLOSE.normal);
  }

  close(code: number, reason?: string): void {
    if (this.#state === "closed") return;
    this.#transport.close(code, reason);
    this.#end(code);
  }

  /** The transport closed under us. */
  transportClosed(code: number): void {
    this.#end(code);
  }

  #end(code: number): void {
    if (this.#state === "closed") return;
    const wasHandshake = this.#state === "handshake";
    this.#state = "closed";
    if (this.#deadline) clearTimeout(this.#deadline);
    if (this.#pingTimer) clearInterval(this.#pingTimer);
    if (this.#pongTimer) clearTimeout(this.#pongTimer);
    this.#mux?.closeAll();
    for (const stream of this.#streams.values()) stream.remoteReset();
    this.#streams.clear();
    const waiters = this.#drainWaiters;
    this.#drainWaiters = [];
    for (const waiter of waiters) waiter();
    if (wasHandshake) this.#settleReady(new SessionClosed(code));
    this.#settleClosed(code);
  }

  #start(keys: SessionKeys): void {
    if (this.#deadline) clearTimeout(this.#deadline);
    this.#keys = keys;
    this.#state = "open";
    this.#mux = new Mux(this.role, {
      send: (frame) => this.#send(frame),
      opened: (streamId) => this.#openOrigin(streamId),
      data: (streamId, data) => this.#streams.get(streamId)?.deliver(Buffer.from(data.buffer, data.byteOffset, data.byteLength)),
      ended: (streamId) => this.#streams.get(streamId)?.remoteEnded(),
      reset: (streamId) => {
        const stream = this.#streams.get(streamId);
        this.#streams.delete(streamId);
        stream?.remoteReset();
      },
      writable: (streamId) => this.#streams.get(streamId)?.flush(),
      goAway: (code) => {
        if (code === GO_AWAY.removed && this.role === "phone") this.#removed = true;
        else if (code !== GO_AWAY.normal) this.close(CLOSE.protocol);
      },
      pong: (value) => {
        if (!this.#awaited || value !== this.#awaited.value) return;
        this.#movedAnswered = this.#awaited.moved;
        this.#awaited = null;
        if (this.#pongTimer) clearTimeout(this.#pongTimer);
      },
    });
    this.#heardAt = performance.now();
    this.#pingTimer = setInterval(() => this.#ping(), this.#timers.pingIntervalMs);
    this.#pingTimer.unref?.();
    this.#settleReady();
  }

  #ping(): void {
    if (this.#state !== "open" || !this.#mux) return;
    const moved = this.#moved;
    this.#pingCounter = (this.#pingCounter + 1) >>> 0;
    this.#mux.ping(this.#pingCounter);
    // While an earlier one waits for its answer, this one only shows the peer that this end is there.
    if (this.#awaited) return;
    this.#awaited = { value: this.#pingCounter, moved };
    const { pingIntervalMs, pingTimeoutMs } = this.#timers;
    this.#awaitPong(moved - this.#movedAnswered > BUSY_BYTES ? pingIntervalMs + 2 * pingTimeoutMs : pingTimeoutMs);
  }

  /** Ends the session when a ping has no answer and nothing at all has arrived for `silentMs`. Behind a file that is long
   * enough for the peer's own next ping: its way is free then, or full of its own records. It looks twice, so that a
   * process that was held up, or a computer that slept, first reads what came in meanwhile. */
  #awaitPong(silentMs: number): void {
    const answerBy = performance.now() + this.#timers.pingTimeoutMs;
    const lastLookMs = this.#timers.pingTimeoutMs / 10;
    let looked = false;
    const look = () => {
      const left = Math.max(answerBy, this.#heardAt + silentMs) - performance.now();
      if (left <= 0 && looked) return this.close(CLOSE.goingAway);
      looked = left <= lastLookMs;
      this.#pongTimer = setTimeout(look, looked ? lastLookMs : left - lastLookMs);
      this.#pongTimer.unref?.();
    };
    look();
  }

  #send(frame: Frame): void {
    if (this.#state !== "open" || !this.#keys) return;
    let record: Buffer;
    try {
      record = this.#keys.send.seal(encodeFrame(frame));
    } catch (error) {
      if (error instanceof NoiseError) return this.close(CLOSE.normal);
      throw error;
    }
    this.#moved += record.length;
    this.#transport.send(record);
    // Well before the counter could repeat; the phone reconnects.
    if (this.#keys.send.nonce >= NONCE_LIMIT - 1024) queueMicrotask(() => this.close(CLOSE.normal));
  }

  #openOrigin(streamId: number): void {
    const stream = new MuxStream(this as E2ESession<unknown>, streamId);
    this.#streams.set(streamId, stream);
    const connect = this.#connectOrigin;
    if (!connect) return void stream.destroy();
    connect().then(
      (socket) => {
        if (stream.destroyed || this.#state !== "open") return void socket.destroy();
        this.#mux?.accept(streamId);
        socket.on("error", () => stream.destroy());
        socket.on("close", () => {
          if (!socket.readableEnded) stream.destroy();
        });
        stream.on("close", () => socket.destroy());
        stream.pipe(socket);
        socket.pipe(stream);
      },
      () => stream.destroy(),
    );
  }
}
