import mammoth, { type WordNode } from "mammoth";
import { assertOfficeZipInflates } from "./office-limits";

const HTML_MAX_CHARS = 30 * 1024 * 1024;

function unlink(node: WordNode): WordNode {
  if (node.children) {
    node.children = node.children.flatMap((child) => {
      const value = unlink(child);
      return value.type === "hyperlink" ? value.children ?? [] : [value];
    });
  }
  return node;
}

self.onmessage = async (event: MessageEvent<{ bytes: ArrayBuffer }>) => {
  try {
    await assertOfficeZipInflates(new Uint8Array(event.data.bytes));
    const result = await mammoth.convertToHtml({ arrayBuffer: event.data.bytes }, { transformDocument: unlink, styleMap: ["br[type='page'] => br.omb-page-break:fresh"] });
    if (result.value.length > HTML_MAX_CHARS) throw new Error("size");
    self.postMessage({ html: result.value });
  } catch (error) {
    self.postMessage({ error: error instanceof Error ? error.message : "format" });
  }
};
