import { readdirSync, readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";

import { forWorker, workerPort } from "./worker-port.ts";

describe("a worker's ports", () => {
  it("never meet another worker's, the port above included, whatever range each picks from", () => {
    const taken = new Map<number, string>();
    for (const worker of ["1", "2", "3", "4", "5", "6", "7", "8", "16"]) {
      for (let picked = 18_800; picked < 19_800; picked++) {
        const base = forWorker(picked, worker);
        for (const port of [base, base + 1]) {
          expect(taken.get(port) ?? worker, `port ${port}`).toBe(worker);
          taken.set(port, worker);
        }
      }
    }
  });

  it("never meet another lane's on a Boat VM, where every shard's workers start at 1", () => {
    const taken = new Map<number, string>();
    // 8 shards of 4 workers, then the evals' and the packaged server's lanes (scripts/ci-linux-lanes.mjs)
    const lanes = [...Array.from({ length: 8 }, (_, lane) => ({ base: lane * 4, workers: 4 })), { base: 32, workers: 1 }, { base: 33, workers: 1 }];
    for (const { base, workers } of lanes) {
      for (const worker of [...Array.from({ length: workers }, (_, i) => String(i + 1)), ""]) {
        const who = `${base}+${worker || "1"}`;
        for (let picked = 18_800; picked < 19_800; picked++) {
          const port = forWorker(picked, worker, String(base));
          for (const one of [port, port + 1]) {
            expect(taken.get(one) ?? who, `port ${one}`).toBe(who);
            taken.set(one, who);
          }
        }
      }
    }
  });

  it("stays near what was picked", () => {
    for (const picked of [18_800, 18_831, 19_999, 38_799]) expect(Math.abs(forWorker(picked, "4", "") - picked)).toBeLessThan(32);
    for (const picked of [18_800, 18_831, 19_999, 38_799]) expect(Math.abs(forWorker(picked, "4", "28") - picked)).toBeLessThan(128);
  });

  it("is what was picked outside a worker", () => {
    expect(forWorker(19_999, "", "")).toBe(19_999);
    expect(forWorker(19_999, "not a worker", "")).toBe(19_999);
  });

  it("picks from this worker's own", () => {
    for (let i = 0; i < 200; i++) {
      const port = workerPort(18_800, 10_000);
      expect(forWorker(port), "already this worker's").toBe(port);
    }
  });
});

it("hands a port out once while its server boots, also to two runs on one computer", async () => {
  const handedOut: number[] = [];
  for (let run = 0; run < 2; run++) {
    vi.resetModules();
    const { freePortBlock } = await import("./ports.ts");
    for (let i = 0; i < 15; i++) handedOut.push(await freePortBlock([0, 1], 12_000, 3_200));
  }
  expect(new Set(handedOut).size).toBe(30);
});

it("leaves no suite picking a raw random port another worker could pick too", () => {
  const raw = /\d[\d_]{3,5} *\+ *Math\.floor\(Math\.random\(\) *\*/;
  const root = new URL("../../", import.meta.url);
  const offenders = ["server", "companion", "enterprise", "shared"].flatMap((dir) =>
    (readdirSync(new URL(dir, root), { recursive: true }) as string[])
      .filter((file) => /\.test\.[cm]?ts$/.test(file) && !file.includes("node_modules"))
      .filter((file) => raw.test(readFileSync(new URL(`${dir}/${file}`, root), "utf8")))
      .map((file) => `${dir}/${file}`));
  expect(offenders).toEqual([]);
});
