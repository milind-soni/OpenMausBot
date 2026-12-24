import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";

import { createVideoDailyCap, VIDEO_DAY_FILE } from "./video-daily-cap.ts";

const scratch = () => mkdtempSync(join(tmpdir(), "omb-video-cap-"));
const at = (day: number) => () => new Date(2026, 11, day, 12, 0, 0);

it("holds a clip's estimate while it is made, and frees the hold of one that never started", () => {
  const cap = createVideoDailyCap(scratch(), at(1));
  expect([cap.reserve(0.6, 1), cap.reserve(0.6, 1)]).toEqual([true, false]);
  cap.settle(0.6, 0);
  expect(cap.reserve(1, 1)).toBe(true);
});

it("counts what a clip really cost, on disk, so a restart does not reset it and the next day does", () => {
  const dir = scratch();
  const cap = createVideoDailyCap(dir, at(1));
  expect(cap.reserve(0.5, 1)).toBe(true);
  cap.settle(0.5, 0.8);
  expect(JSON.parse(readFileSync(join(dir, VIDEO_DAY_FILE), "utf8"))).toEqual({ day: "2026-12-01", usd: 0.8 });
  expect(createVideoDailyCap(dir, at(1)).reserve(0.3, 1)).toBe(false);
  expect(createVideoDailyCap(dir, at(1)).reserve(0.2, 1)).toBe(true);
  expect(createVideoDailyCap(dir, at(2)).reserve(1, 1)).toBe(true);
});

it("starts from nothing when the day file is unreadable", () => {
  const dir = scratch();
  writeFileSync(join(dir, VIDEO_DAY_FILE), "{ not json");
  expect(createVideoDailyCap(dir, at(1)).spentToday()).toBe(0);
});
