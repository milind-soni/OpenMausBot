// pdf.js 4.10 asks for a character map by name (for Japanese, Chinese and Korean text) and for a standard font by
// file name (for PDFs that use the 14 base fonts without embedding them). Both ship inside pdfjs-dist; the build emits
// each as its own asset, so the viewer reads them from the app and never from the network.
import { serverFetch } from "./relay-server";

const cMaps = import.meta.glob<string>("/node_modules/pdfjs-dist/cmaps/*.bcmap", { eager: true, query: "?url&no-inline", import: "default" });
const standardFonts = import.meta.glob<string>("/node_modules/pdfjs-dist/standard_fonts/*.{pfb,ttf}", { eager: true, query: "?url&no-inline", import: "default" });
// The character maps (Adobe, BSD), Foxit fonts (BSD) and Liberation fonts (OFL) ask that their notices travel with them.
const licenses = import.meta.glob<string>(["/node_modules/pdfjs-dist/cmaps/LICENSE", "/node_modules/pdfjs-dist/standard_fonts/LICENSE_*"], { eager: true, query: "?url&no-inline", import: "default" });

function byFileName(files: Record<string, string>): Map<string, string> {
  return new Map(Object.entries(files).map(([path, url]) => [path.slice(path.lastIndexOf("/") + 1), url]));
}

const cMapUrls = byFileName(cMaps);
const standardFontUrls = byFileName(standardFonts);

async function readBundled(urls: Map<string, string>, name: string): Promise<Uint8Array> {
  const url = urls.get(name);
  if (!url) throw new Error(`pdf.js asked for a file the app does not ship: ${name}`);
  const response = await serverFetch(url);
  if (!response.ok) throw new Error(`Could not read ${name}: ${response.status}`);
  return new Uint8Array(await response.arrayBuffer());
}

// pdf.js calls each factory's `fetch`; written as a field, so the bare-fetch guard (relay-server-callers.test.ts)
// does not read the method as a call to the global.
/** pdf.js `CMapReaderFactory`: the packed character maps bundled with the app. */
export class BundledCMapReader {
  fetch = async ({ name }: { name: string }): Promise<{ cMapData: Uint8Array; isCompressed: boolean }> =>
    ({ cMapData: await readBundled(cMapUrls, `${name}.bcmap`), isCompressed: true });
}

/** pdf.js `StandardFontDataFactory`: the standard fonts bundled with the app. */
export class BundledStandardFonts {
  fetch = ({ filename }: { filename: string }): Promise<Uint8Array> => readBundled(standardFontUrls, filename);
}

export const bundledPdfAssetCounts = { cMaps: cMapUrls.size, standardFonts: standardFontUrls.size, licenses: Object.keys(licenses).length };
