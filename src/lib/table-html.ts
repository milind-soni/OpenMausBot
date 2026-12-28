import { Children, Fragment, isValidElement, type ReactNode } from "react";

export type TableHtmlAlign = "left" | "center" | "right" | "start" | "end";

export interface TableHtmlCell {
  text: string;
  content?: ReactNode;
  align?: TableHtmlAlign;
}

export interface TableHtmlOptions {
  headless?: boolean;
  direction?: "ltr" | "rtl";
}

interface SerializedNode {
  html: string;
  supported: boolean;
}

const ALLOWED_INLINE_TAGS = new Set(["strong", "b", "em", "i", "code", "del", "s", "sup", "sub"]);
const ALLOWED_PROTOCOLS = new Set(["http:", "https:", "mailto:"]);

interface HtmlNodeProps {
  children?: ReactNode;
  href?: unknown;
  alt?: unknown;
  node?: { tagName?: unknown };
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function safeHref(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    return ALLOWED_PROTOCOLS.has(parsed.protocol) ? trimmed : null;
  } catch {
    return null;
  }
}

function tagNameOf(type: unknown, props: HtmlNodeProps): string {
  if (typeof type === "string") return type.toLowerCase();
  return typeof props.node?.tagName === "string" ? props.node.tagName.toLowerCase() : "";
}

function serializeNode(node: ReactNode): SerializedNode {
  if (typeof node === "string" || typeof node === "number") {
    return { html: escapeHtml(String(node)).replace(/\r\n|\r|\n/g, "<br>"), supported: true };
  }
  if (typeof node === "boolean" || node == null) return { html: "", supported: true };
  if (Array.isArray(node)) {
    let html = "";
    for (const child of Children.toArray(node)) {
      const part = serializeNode(child);
      if (!part.supported) return { html: "", supported: false };
      html += part.html;
    }
    return { html, supported: true };
  }
  if (!isValidElement(node)) return { html: "", supported: false };
  const props = node.props as HtmlNodeProps;
  const tag = tagNameOf(node.type, props);
  if (tag === "br") return { html: "<br>", supported: true };
  const isSupportedType = typeof node.type === "string"
    || node.type === Fragment
    || typeof props.node?.tagName === "string"
    || props.children !== undefined
    || typeof props.alt === "string"
    || typeof props.href === "string";
  if (!isSupportedType) return { html: "", supported: false };
  let inner = "";
  if (props.children !== undefined) {
    const childResult = serializeNode(props.children);
    if (!childResult.supported) return { html: "", supported: false };
    inner = childResult.html;
  } else if (typeof props.alt === "string") {
    inner = escapeHtml(props.alt).replace(/\r\n|\r|\n/g, "<br>");
  }
  if (tag === "a" || (typeof props.href === "string" && props.href.length > 0)) {
    const href = safeHref(props.href);
    if (!href) return { html: inner, supported: true };
    const escapedHref = escapeHtml(href);
    return { html: `<a href="${escapedHref}">${inner || escapedHref}</a>`, supported: true };
  }
  if (ALLOWED_INLINE_TAGS.has(tag)) {
    return { html: `<${tag}>${inner}</${tag}>`, supported: true };
  }
  return { html: inner, supported: true };
}

function serializeCell(tag: "th" | "td", cell: TableHtmlCell): string {
  const styles = ["white-space:pre-wrap"];
  if (cell.align === "left" || cell.align === "center" || cell.align === "right") {
    styles.unshift(`text-align:${cell.align}`);
  }
  const styleAttr = ` style="${styles.join(";")}"`;
  const serialized = cell.content !== undefined ? serializeNode(cell.content) : null;
  const inner = serialized && serialized.supported && (serialized.html.length > 0 || !cell.text)
    ? serialized.html
    : escapeHtml(cell.text ?? "").replace(/\r\n|\r|\n/g, "<br>");
  return `<${tag}${styleAttr}>${inner}</${tag}>`;
}

/** Builds a sanitized HTML `<table>` preserving inline links and basic emphasis for rich clipboard pastes. */
export function tableHtml(
  columns: readonly TableHtmlCell[],
  rows: readonly (readonly TableHtmlCell[])[],
  options: TableHtmlOptions = {},
): string {
  const dirAttr = options.direction === "rtl" || options.direction === "ltr"
    ? ` dir="${options.direction}"`
    : "";
  const head = !options.headless && columns.length
    ? `<thead><tr>${columns.map((column) => serializeCell("th", column)).join("")}</tr></thead>`
    : "";
  const bodyRows = rows
    .map((row) => `<tr>${columns.map((_, index) => serializeCell("td", row[index] ?? { text: "" })).join("")}</tr>`)
    .join("");
  return `<table${dirAttr}>${head}<tbody>${bodyRows}</tbody></table>`;
}
