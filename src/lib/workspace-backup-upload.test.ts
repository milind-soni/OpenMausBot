import { describe, expect, it, vi } from "vitest";
import { previewUploadedBackup, UPLOAD_PART_BYTES, uploadBackupFile } from "./workspace-backup-upload";

const refusal = (status: number, body: Record<string, unknown> = {}) => Object.assign(new Error(String(status)), { status, body });
const wait = () => Promise.resolve();
type Api = Parameters<typeof uploadBackupFile>[2]["api"] & { mock: { calls: unknown[][] } };
/** A server that holds what it is sent in turn, as /api/workspace-backup/uploads does; `fail` may refuse a request first. */
function holder(fail: (path: string, init: RequestInit | undefined, held: { received: number }) => unknown = () => null) {
  const held = { received: 0, total: 0, parts: [] as number[], asked: 0, cancelled: [] as (RequestInit & { timeoutMs?: number })[] };
  const api = vi.fn(async (path: string, init?: RequestInit) => {
    // A cancel is answered whatever else is wrong, and noted: `fail` is never asked about one.
    if (init?.method === "DELETE") { held.cancelled.push(init); return { id: path.split("/").at(-1) }; }
    const refused = fail(path, init, held);
    if (refused) throw refused;
    if (!init?.method) { held.asked++; if (!held.total) throw refusal(404, { error: "This upload is no longer held." }); return { received: held.received, total: held.total, complete: held.received === held.total }; }
    const query = new URL(path, "http://localhost").searchParams, offset = Number(query.get("offset"));
    held.total = Number(query.get("total"));
    if (offset !== held.received) throw refusal(409, { received: held.received, total: held.total, complete: false, error: "This part of the upload was not the next one." });
    held.received += (init.body as Blob).size;
    held.parts.push(offset);
    return { received: held.received, total: held.total, complete: held.received === held.total };
  });
  return { held, api: api as never as Api };
}

describe("a backup file uploaded in parts", () => {
  const file = new Blob([new Uint8Array(UPLOAD_PART_BYTES * 2 + 5)]);

  it("sends each part once, in turn, and says how far it is", async () => {
    const { held, api } = holder(), progress: number[] = [];
    const id = await uploadBackupFile(file, (sent) => progress.push(sent), { api, wait });
    expect(id).toMatch(/^[a-f0-9-]{36}$/);
    expect(held.parts).toEqual([0, UPLOAD_PART_BYTES, UPLOAD_PART_BYTES * 2]);
    expect(progress).toEqual([0, UPLOAD_PART_BYTES, UPLOAD_PART_BYTES * 2, file.size]);
    expect(held.cancelled).toEqual([]);
  });

  it("goes on from where the server says it stands when a part is answered as out of turn", async () => {
    // An earlier try of the second part arrived whole while this one was on its way: the server stands past it.
    let told = false;
    const { held, api } = holder((path, init, state) => {
      if (init?.method !== "PUT" || told || !path.includes(`offset=${UPLOAD_PART_BYTES}&`)) return null;
      told = true;
      state.received = UPLOAD_PART_BYTES * 2;
      return refusal(409, { received: UPLOAD_PART_BYTES * 2, total: file.size, complete: false, error: "This part of the upload was not the next one." });
    });
    const waits: number[] = [];
    await uploadBackupFile(file, () => {}, { api, wait: async (ms) => { waits.push(ms); } });
    expect(held.parts).toEqual([0, UPLOAD_PART_BYTES * 2]);
    expect(waits).toEqual([]);
  });

  it("sends a part cut on the way again (a bare 408, no answer at all), and nothing before it", async () => {
    let cuts = 0;
    const { held, api } = holder((path, init) => (init?.method === "PUT" && path.includes(`offset=${UPLOAD_PART_BYTES}&`) && cuts++ < 2 ? (cuts === 1 ? refusal(408) : new TypeError("Failed to fetch")) : null));
    await uploadBackupFile(file, () => {}, { api, wait });
    expect(held.parts).toEqual([0, UPLOAD_PART_BYTES, UPLOAD_PART_BYTES * 2]);
    expect(held.asked).toBe(2);
  });

  it("goes on from where the server stands when a part arrived but its answer did not", async () => {
    let lost = false;
    const { held, api } = holder((path, init, state) => {
      if (init?.method !== "PUT" || lost || !path.includes("offset=0&")) return null;
      lost = true;
      state.received = UPLOAD_PART_BYTES;
      (state as { total?: number }).total = file.size;
      return new TypeError("Failed to fetch");
    });
    await uploadBackupFile(file, () => {}, { api, wait });
    expect(held.parts).toEqual([UPLOAD_PART_BYTES, UPLOAD_PART_BYTES * 2]);
  });

  it("starts again from the first byte when the server holds nothing of it any more", async () => {
    let restarted = false;
    const { held, api } = holder((path, init, state) => {
      if (init?.method !== "PUT" || restarted || !path.includes(`offset=${UPLOAD_PART_BYTES}&`)) return null;
      restarted = true;
      Object.assign(state, { received: 0, total: 0 });
      return refusal(502);
    });
    await uploadBackupFile(file, () => {}, { api, wait });
    expect(held.parts).toEqual([0, 0, UPLOAD_PART_BYTES, UPLOAD_PART_BYTES * 2]);
  });

  it("starts again when a part is answered that nothing is held, and waits while the server still writes an earlier try", async () => {
    let gone = false;
    const lost = holder((path, init, state) => {
      if (init?.method !== "PUT" || gone || !path.includes(`offset=${UPLOAD_PART_BYTES}&`)) return null;
      gone = true;
      Object.assign(state, { received: 0, total: 0 });
      return refusal(404, { error: "This upload is no longer held. Select the file again." });
    });
    await uploadBackupFile(file, () => {}, { api: lost.api, wait });
    expect(lost.held.parts).toEqual([0, 0, UPLOAD_PART_BYTES, UPLOAD_PART_BYTES * 2]);

    // The server answers "not the next one" with the very offset sent while an earlier try of that part is being written.
    let writing = 3;
    const waits: number[] = [];
    const busy = holder((path, init) => (init?.method === "PUT" && path.includes("offset=0&") && writing-- > 0
      ? refusal(409, { received: 0, total: file.size, complete: false, error: "This part of the upload was not the next one." }) : null));
    await uploadBackupFile(file, () => {}, { api: busy.api, wait: async (ms) => { waits.push(ms); } });
    expect(waits).toHaveLength(3);
    expect(busy.held.parts).toEqual([0, UPLOAD_PART_BYTES, UPLOAD_PART_BYTES * 2]);
  });

  it("gives up with the server's refusal, and after too many failures in a row", async () => {
    const refused = holder(() => refusal(413, { error: "Select a backup containing no more than 50 GB of workspace data." }));
    await expect(uploadBackupFile(file, () => {}, { api: refused.api, wait })).rejects.toMatchObject({ status: 413 });
    expect(refused.api.mock.calls.map((call) => (call[1] as RequestInit).method)).toEqual(["PUT", "DELETE"]);
    const down = holder(() => new TypeError("Failed to fetch"));
    await expect(uploadBackupFile(file, () => {}, { api: down.api, wait })).rejects.toThrow("Failed to fetch");
    expect(down.held.parts).toEqual([]);
  });

  it("ends on the first answer that no room is left, or that another upload is under way, and waits for neither", async () => {
    for (const [status, error] of [[400, "The disk ran out of room."], [413, "The disk ran out of room."], [409, "Another backup is being uploaded here. Wait for it to finish, then try again."]] as const) {
      // After a part has arrived, as at the first one.
      for (const at of [0, UPLOAD_PART_BYTES]) {
        const waits: number[] = [];
        const { api, held } = holder((path, init) => (init?.method === "PUT" && path.includes(`offset=${at}&`) ? refusal(status, { error }) : null));
        await expect(uploadBackupFile(file, () => {}, { api, wait: async (ms) => { waits.push(ms); } })).rejects.toMatchObject({ status, message: String(status) });
        expect([waits, held.asked, held.parts, held.cancelled.length]).toEqual([[], 0, at ? [0] : [], 1]);
      }
    }
  });

  it("does not start over for ever when the server keeps losing the upload", async () => {
    // Each time the second part is sent the server holds nothing (another upload took its place): the first part
    // arrives again every time, which must not make the next restart free.
    const { api, held } = holder((path, init, state) => {
      if (init?.method !== "PUT" || !path.includes(`offset=${UPLOAD_PART_BYTES}&`)) return null;
      Object.assign(state, { received: 0, total: 0 });
      return refusal(404, { error: "This upload is no longer held. Select the file again." });
    });
    await expect(uploadBackupFile(file, () => {}, { api, wait })).rejects.toMatchObject({ status: 404 });
    expect(held.parts).toEqual([0, 0, 0, 0]);
    expect(held.cancelled).toHaveLength(1);
  });

  it("cancels at the server an upload that is given up or abandoned, with a request of its own that is not waited on", async () => {
    const stop = new AbortController();
    const { api, held } = holder((path) => { if (path.includes(`offset=${UPLOAD_PART_BYTES}&`)) stop.abort(); return null; });
    await expect(uploadBackupFile(file, () => {}, { api, wait, signal: stop.signal })).rejects.toMatchObject({ name: "AbortError" });
    expect(held.cancelled).toHaveLength(1);
    // Not under the signal that ended the upload, and sent even as the page goes.
    expect([held.cancelled[0].signal, held.cancelled[0].keepalive]).toEqual([undefined, true]);
    const [path] = api.mock.calls.at(-1) as [string];
    expect(path).toBe((api.mock.calls[0] as [string])[0].split("?")[0]);
    // A cancel that fails changes nothing about how the upload ended.
    const gone = vi.fn(async (_path: string, init?: RequestInit) => { throw init?.method === "DELETE" ? new TypeError("Failed to fetch") : refusal(413); });
    await expect(uploadBackupFile(file, () => {}, { api: gone as never, wait })).rejects.toMatchObject({ status: 413 });
  });

  it("stops when it is abandoned", async () => {
    const stop = new AbortController();
    const { api, held } = holder(() => { stop.abort(); return null; });
    await expect(uploadBackupFile(file, () => {}, { api, wait, signal: stop.signal })).rejects.toMatchObject({ name: "AbortError" });
    expect(held.parts).toEqual([0]);
  });
});

describe("an uploaded backup checked by a job", () => {
  const summary = { files: 3 } as never;

  it("starts the job once and asks after it until it is ready, through answers that do not come", async () => {
    const api = vi.fn()
      .mockRejectedValueOnce(new TypeError("Failed to fetch"))
      .mockResolvedValueOnce({ state: "running" })
      .mockRejectedValueOnce(refusal(408))
      .mockResolvedValueOnce({ state: "running" })
      .mockResolvedValueOnce({ state: "ready", id: "stage-id", summary });
    await expect(previewUploadedBackup("upload-id", "the password 123", { api: api as never, wait })).resolves.toEqual({ id: "stage-id", summary });
    const [first, second, third] = api.mock.calls;
    expect(first[0]).toMatch(/^\/api\/workspace-backup\/preview-jobs\/[a-f0-9-]{36}$/);
    // Until the start is answered it is sent again under the same id, where the server finds the first.
    expect([second[0], second[1].method, JSON.parse(second[1].body)]).toEqual([first[0], "POST", { id: "upload-id", password: "the password 123" }]);
    expect([third[0], third[1].method]).toEqual([first[0], undefined]);
  });

  it("fails with the job's own words, and with a refusal", async () => {
    const failed = vi.fn().mockResolvedValueOnce({ state: "failed", error: "The backup password is incorrect.", errorKey: "serverError.some" });
    await expect(previewUploadedBackup("upload-id", "x", { api: failed as never, wait })).rejects.toMatchObject({ message: "The backup password is incorrect.", failed: { errorKey: "serverError.some" } });
    const gone = vi.fn().mockRejectedValueOnce(refusal(404, { error: "This backup has expired." }));
    await expect(previewUploadedBackup("upload-id", "x", { api: gone as never, wait })).rejects.toMatchObject({ status: 404 });
  });

  it("stops asking once the server has not answered for ten minutes", async () => {
    let clock = 0;
    const api = vi.fn().mockResolvedValueOnce({ state: "running" }).mockRejectedValue(refusal(502));
    await expect(previewUploadedBackup("upload-id", "x", { api: api as never, wait: async (ms) => { clock += ms * 100; }, now: () => clock })).rejects.toMatchObject({ status: 502 });
    expect(api.mock.calls.length).toBeGreaterThan(2);
  });
});
