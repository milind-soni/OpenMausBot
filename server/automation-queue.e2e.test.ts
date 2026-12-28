import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { expect, it } from "vitest";

import { launchVerificationServer } from "../scripts/control-omb.ts";

const python = process.platform === "win32" ? "python" : "python3";
const scripts = fileURLToPath(new URL("../integrations/automation-worker/", import.meta.url));

it("delivers original JSON to a pinned Python worker and holds ambiguous results without a model", async () => {
  const fixture = await launchVerificationServer();
  const { url, logPath, dataDir } = fixture.info;
  const dir = mkdtempSync(join(tmpdir(), "omb-worker-"));
  const root = url + "/api/automation-queues";
  const post = (path: string, body: string, credential?: string, key?: string) => fetch(path, {
    method: "POST", body, headers: { "Content-Type": "application/json", ...(credential && { Authorization: "Bearer " + credential }),
      ...(key && { "Idempotency-Key": key }) },
    signal: AbortSignal.timeout(10_000),
  });
  try {
    const before = await (await fetch(url + "/api/routines")).json() as { runs: unknown[] };
    const create = await post(root, JSON.stringify({ name: "demo" }));
    expect(create.status).toBe(201);
    const { id, producer, worker, url: address } = await create.json() as { id: string; producer: string; worker: string; url: string };
    expect(new URL(address).hostname).toBe("127.0.0.1");
    const status = () => fetch(root + "/" + id).then((r) => r.json()) as Promise<{ pending: number; head: { id: string; state: string; reviewId: string } | null }>;
    const body = '{ "amount": 9007199254740993, "sku": "✓", "value": "literal $HOME" }\r\n';
    expect((await post(address, body, worker, "first")).status).toBe(401);
    expect((await post(address, body, producer)).status).toBe(400);
    expect((await post(address, "{", producer, "first")).status).toBe(400);
    expect((await post(address, " ".repeat(262145), producer, "first")).status).toBe(413);
    const receipt = await post(address, body, producer, "first");
    expect(receipt.status).toBe(202);
    const first = await receipt.json() as { id: string };
    expect(await (await post(address, body, producer, "first")).json()).toEqual({ id: first.id, duplicate: true });
    expect((await post(address, "{}", producer, "first")).status).toBe(409);
    expect((await post(address + "/claim", JSON.stringify({ claimId: randomUUID() }), producer)).status).toBe(401);
    const config = join(dir, "config.json");
    const script = join(dir, "script.py");
    function approve(source: string) {
      writeFileSync(script, source);
      writeFileSync(config, JSON.stringify({ url: address, worker, folder: dir, script, sha256: createHash("sha256").update(source).digest("hex") }), { mode: 0o600 });
    }
    const run = () => promisify(execFile)(python, ["-I", "-B", join(scripts, "worker.py"), config, "--once"], { cwd: dir, timeout: 20_000 });
    approve("raise SystemExit(1)");
    writeFileSync(script, "raise SystemExit(0)");
    await expect(run()).rejects.toMatchObject({ code: 1 });
    expect((await status()).head?.state).toBe("queued");
    approve("import os, pathlib, sys\nassert 'OMB_DATA_DIR' not in os.environ\npathlib.Path('body').write_bytes(sys.stdin.buffer.read())\n");
    expect((await run()).stdout.trim()).toBe("done");
    expect(readFileSync(join(dir, "body"))).toEqual(Buffer.from(body));

    approve(readFileSync(join(scripts, "demo.py"), "utf8"));
    const order = (site: string, facility: string, sku: string, qty = 2) =>
      JSON.stringify({ site, facility, request: "request-1", lines: [{ sku, qty, unitCents: 450 }] });
    for (const [key, data] of [["north", order("demo-a", "north", "gloves")], ["south", order("demo-b", "south", "masks")],
      ["conflict", order("demo-b", "south", "masks", 3)]]) {
      expect((await post(address, data, producer, key)).status).toBe(202);
    }
    expect((await run()).stdout.trim()).toBe("done");
    expect((await run()).stdout.trim()).toBe("done");
    await expect(run()).rejects.toMatchObject({ code: 2 });
    const held = await status();
    expect(held.head?.state).toBe("review");
    const database = new DatabaseSync(join(dir, "demo.sqlite"), { readOnly: true });
    try {
      expect(database.prepare("SELECT site,qty,gl FROM lines ORDER BY site").all()).toEqual([
        { site: "demo-a", qty: 2, gl: "5010" }, { site: "demo-b", qty: 2, gl: "5020" },
      ]);
      expect(database.prepare("SELECT count(*) AS n FROM audit").get()?.n).toBe(2);
    } finally { database.close(); }
    const resolve = await post(root + "/" + id + "/resolve", JSON.stringify({ id: held.head!.id, reviewId: held.head!.reviewId, action: "skip" }));
    expect(resolve.status).toBe(200);
    const report = await (await fetch(root + "/" + id + "/report")).json() as { counts: unknown[] };
    expect(report.counts).toContainEqual({ action: "done", last24h: 3, last7d: 3 });
    const after = await status();
    expect(after.pending).toBe(0);
    expect((await (await fetch(url + "/api/routines")).json() as { runs: unknown[] }).runs).toEqual(before.runs);
    expect(existsSync(fixture.fixtureDumpPath)).toBe(false);
    const extra = await post(address, "{}", producer, "last");
    const last = await extra.json() as { id: string };
    const claim = () => post(address + "/claim", JSON.stringify({ claimId: randomUUID() }), worker);
    const competing = await Promise.all([claim(), claim()]);
    const outcomes = await Promise.all(competing.map((r) => r.json() as Promise<{ status: string }>));
    expect(outcomes.map((result) => result.status).sort()).toEqual(["busy", "claimed"]);
    expect((await post(root + "/" + id + "/pause", "{}")).status).toBe(200);
    expect((await post(address, "{}", producer, "late")).status).toBe(409);
    const rotated = await post(root + "/" + id + "/rotate", JSON.stringify({ role: "worker" }));
    expect(rotated.status).toBe(200);
    expect((await claim()).status).toBe(401);
    expect((await status()).head?.id).toBe(last.id);
    const audit = JSON.stringify({ logPath, first, held, after, report });
    for (const value of [producer, worker, "literal $HOME", "gloves", "masks"]) {
      expect(audit).not.toContain(value);
      expect(readFileSync(logPath, "utf8")).not.toContain(value);
    }
    expect(readFileSync(join(dataDir, "automation-queues.db")).includes("gloves")).toBe(false);
    writeFileSync(logPath + ".queues.json", audit, { mode: 0o600 });
    console.info(logPath + ".queues.json");
  } finally {
    await fixture.close();
    rmSync(dir, { recursive: true, force: true });
  }
}, 90_000);
