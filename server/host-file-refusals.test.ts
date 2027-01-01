import { expect, it } from "vitest";

import { COMPUTER_FILE_TOOL_REFUSED_WITH } from "../packages/phone-protocol/src/computer-file-tools.ts";
import { HOST_FILE_TOOLS } from "./host-file-tools.ts";

it("says for every file tool which older tool's refusal refuses it too", () => {
  expect(HOST_FILE_TOOLS.map((tool) => tool.name).sort()).toEqual(Object.keys(COMPUTER_FILE_TOOL_REFUSED_WITH).sort());
  const names = new Set<string>(HOST_FILE_TOOLS.map((tool) => tool.name));
  for (const [name, older] of Object.entries(COMPUTER_FILE_TOOL_REFUSED_WITH)) expect(older === null || (older !== name && names.has(older)), name).toBe(true);
});
