import { readWorkbook } from "./workbook";

self.onmessage = async (event: MessageEvent<{ bytes: ArrayBuffer }>) => {
  try {
    await readWorkbook(new Uint8Array(event.data.bytes), (message) => self.postMessage(message));
  } catch (error) {
    self.postMessage({ error: error instanceof Error ? error.message : "format" });
  }
};
