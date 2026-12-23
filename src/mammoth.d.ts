// mammoth 1.9 ships no type declarations; this covers the one call the Word viewer makes.
declare module "mammoth" {
  export interface WordNode { type: string; children?: WordNode[] }
  const mammoth: {
    convertToHtml(input: { arrayBuffer: ArrayBuffer }, options?: { styleMap?: string[]; transformDocument?: (document: WordNode) => WordNode }): Promise<{ value: string; messages: unknown[] }>;
  };
  export default mammoth;
}
