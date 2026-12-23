import mammoth from "mammoth";
import { assertOfficeZipInflates } from "./office-limits";

const HTML_MAX_CHARS = 30 * 1024 * 1024;

self.onmessage = async (event: MessageEvent<{ bytes: ArrayBuffer }>) => {
  try {
    await assertOfficeZipInflates(new Uint8Array(event.data.bytes));
    const result = await mammoth.convertToHtml({ arrayBuffer: event.data.bytes }, { styleMap: ["br[type='page'] => br.omb-page-break:fresh"] });
    if (result.value.length > HTML_MAX_CHARS) throw new Error("size");
    self.postMessage({ html: result.value });
  } catch (error) {
    self.postMessage({ error: error instanceof Error ? error.message : "format" });
  }
};
