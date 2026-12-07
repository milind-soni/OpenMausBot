// mammoth 1.9 ships no type declarations; this covers the one call the Word viewer makes.
declare module "mammoth" {
  const mammoth: {
    convertToHtml(input: { arrayBuffer: ArrayBuffer }): Promise<{ value: string; messages: unknown[] }>;
  };
  export default mammoth;
}
