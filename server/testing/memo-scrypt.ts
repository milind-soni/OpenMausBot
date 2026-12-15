// A backup's password key is scrypt at N=2^17: a few hundred milliseconds of CPU each time, and a test that makes and
// reads backups derives the same key from the same password and salt again and again. This node:crypto keeps each key it
// derived, by its inputs, so the second derivation is free. Only a speed-up: every key is still the real scrypt of its
// inputs, a wrong password or another salt still derives its own (different) key, and the asynchronous scrypt still
// answers on a later turn of the event loop.
//
//   vi.mock("node:crypto", async (original) => memoScrypt(await original()));
import type * as Crypto from "node:crypto";

type Binary = string | NodeJS.ArrayBufferView;

const bytes = (value: Binary) => typeof value === "string"
  ? Buffer.from(value)
  : Buffer.from(value.buffer, value.byteOffset, value.byteLength);

export function memoScrypt(crypto: typeof Crypto): typeof Crypto {
  const keys = new Map<string, Buffer>();
  const id = (password: Binary, salt: Binary, keylen: number, options: unknown) =>
    JSON.stringify([bytes(password).toString("base64"), bytes(salt).toString("base64"), keylen, options ?? null]);
  function scryptSync(password: Binary, salt: Binary, keylen: number, options?: Crypto.ScryptOptions): Buffer {
    const key = id(password, salt, keylen, options);
    let found = keys.get(key);
    if (!found) keys.set(key, found = crypto.scryptSync(password, salt, keylen, options));
    return Buffer.from(found);
  }
  function scrypt(password: Binary, salt: Binary, keylen: number, ...rest: unknown[]): void {
    const callback = rest.at(-1) as (error: Error | null, key: Buffer) => void;
    const options = rest.length > 1 ? rest[0] as Crypto.ScryptOptions : undefined;
    const key = id(password, salt, keylen, options);
    const found = keys.get(key);
    if (found) {
      setImmediate(() => callback(null, Buffer.from(found)));
      return;
    }
    crypto.scrypt(password, salt, keylen, options ?? {}, (error, derived) => {
      if (!error) keys.set(key, Buffer.from(derived));
      callback(error, derived);
    });
  }
  return { ...crypto, scrypt: scrypt as typeof Crypto.scrypt, scryptSync, default: { ...(crypto as { default?: object }).default, scrypt, scryptSync } } as typeof Crypto;
}
