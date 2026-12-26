import { expect, it } from "vitest";
import { platformKeysText } from "./platform-keys.ts";

it("is the file the command writes, whatever else the answer carries", () => {
  const keys = { key: "omp_a", workerKey: "omw_b", monitorKey: "ommon_c", tenant: "north", endpoint: "https://maus.example.test/hooks/platform/v1/bot-0001", id: "id-1", botId: "bot-0001", extra: "no" };
  expect(platformKeysText(keys)).toBe(`{
  "botId": "bot-0001",
  "id": "id-1",
  "tenant": "north",
  "endpoint": "https://maus.example.test/hooks/platform/v1/bot-0001",
  "key": "omp_a",
  "workerKey": "omw_b",
  "monitorKey": "ommon_c"
}
`);
});
