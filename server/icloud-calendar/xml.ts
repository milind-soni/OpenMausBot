// A small reader for the WebDAV answers a CalDAV server sends (RFC 4918 multistatus). Names keep only their local part, as
// DAV, CalDAV and Apple's own properties don't share one. Entities other than XML's five and character references are left
// as they are, so a document type can't define any.

export interface XmlNode {
  name: string;
  attributes: Record<string, string>;
  children: XmlNode[];
  text: string;
}

const NAMED: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };

/** Text as it may sit inside an XML element. */
export const encodeXml = (text: string) => text.replace(/[&<>"]/gu, (char) => `&${({ "&": "amp", "<": "lt", ">": "gt", '"': "quot" } as Record<string, string>)[char]};`);

export function decodeXml(text: string): string {
  return text.replace(/&(#x[0-9a-fA-F]+|#[0-9]+|amp|lt|gt|quot|apos);/gu, (whole, name: string) => {
    if (name[0] !== "#") return NAMED[name]!;
    const code = name[1] === "x" ? Number.parseInt(name.slice(2), 16) : Number.parseInt(name.slice(1), 10);
    return code <= 0x10ffff ? String.fromCodePoint(code) : whole;
  });
}

const localName = (name: string) => name.slice(name.indexOf(":") + 1);

function attributesOf(source: string): Record<string, string> {
  const attributes: Record<string, string> = {};
  for (const [, name, double, single] of source.matchAll(/([^\s=]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/gu)) attributes[localName(name!)] = decodeXml(double ?? single ?? "");
  return attributes;
}

const TOKEN = /<!\[CDATA\[([\s\S]*?)\]\]>|<!--[\s\S]*?-->|<[?!][^>]*>|<\/\s*([^\s>]+)\s*>|<([^\s/>]+)((?:[^>"']|"[^"]*"|'[^']*')*?)(\/?)>|([^<]+)/gu;

/** The document as a tree under a nameless root; throws when an element isn't closed. */
export function parseXml(source: string): XmlNode {
  const root: XmlNode = { name: "", attributes: {}, children: [], text: "" };
  const open = [root];
  for (const [, cdata, closing, opening, attributes, selfClosing, text] of source.matchAll(TOKEN)) {
    const parent = open.at(-1)!;
    if (cdata !== undefined) parent.text += cdata;
    else if (text !== undefined) parent.text += decodeXml(text);
    else if (opening !== undefined) {
      const node: XmlNode = { name: localName(opening), attributes: attributesOf(attributes ?? ""), children: [], text: "" };
      parent.children.push(node);
      if (!selfClosing) open.push(node);
    } else if (closing !== undefined) {
      if (open.length === 1 || parent.name !== localName(closing)) throw new Error(`The XML closes ${closing} where it isn't open.`);
      open.pop();
    }
  }
  if (open.length > 1) throw new Error("The XML ends before every element is closed.");
  return root;
}

export const childrenNamed = (node: XmlNode | undefined, name: string): XmlNode[] => node?.children.filter((child) => child.name === name) ?? [];
export const childNamed = (node: XmlNode | undefined, name: string): XmlNode | undefined => node?.children.find((child) => child.name === name);
