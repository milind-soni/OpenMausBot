import { Children, isValidElement, type ReactNode } from "react";

export type TableHtmlAlign = "left" | "center" | "right" | "start" | "end";

export interface TableHtmlCell {
  text: string;
  content?: ReactNode;
  align?: TableHtmlAlign;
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

function serializeNode(node: ReactNode): string {
  if (typeof node === "string" || typeof node === "number") {
    return escapeHtml(String(node)).replace(/\r?\n/g, "<br>");
  }
  if (typeof node === "boolean" || node == null) return "";
  if (Array.isArray(node)) {
    return Children.toArray(node).map((child) => serializeNode(child)).join("");
  }
  if (!isValidElement(node)) return "";
  const props = node.props as HtmlNodeProps;
  const tag = tagNameOf(node.type, props);
  if (tag === "br") return "<br>";
  const inner = props.children !== undefined
    ? serializeNode(props.children)
    : typeof props.alt === "string"
      ? escapeHtml(props.alt)
      : "";
  if (tag === "a" || (typeof props.href === "string" && props.href.length > 0)) {
    const href = safeHref(props.href);
    if (!href) return inner;
    const escapedHref = escapeHtml(href);
    return `<a href="${escapedHref}">${inner || escapedHref}</a>`;
  }
  if (ALLOWED_INLINE_TAGS.has(tag)) {
    return `<${tag}>${inner}</${tag}>`;
  }
  return inner;
}

function serializeCell(tag: "th" | "td", cell: TableHtmlCell): string {
  const alignAttr = cell.align === "left" || cell.align === "center" || cell.align === "right"
    ? ` style="text-align:${cell.align}"`
    : "";
  const inner = cell.content !== undefined
    ? serializeNode(cell.content)
    : escapeHtml(cell.text ?? "").replace(/\r?\n/g, "<br>");
  return `<${tag}${alignAttr}>${inner}</${tag}>`;
}

/** Builds a sanitized HTML `<table>` preserving inline links and basic emphasis for rich clipboard pastes. */
export function tableHtml(
  columns: readonly TableHtmlCell[],
  rows: readonly (readonly TableHtmlCell[])[],
  options: { headless?: boolean } = {},
): string {
  const head = !options.headless && columns.length
    ? `<thead><tr>${columns.map((column) => serializeCell("th", column)).join("")}</tr></thead>`
    : "";
  const bodyRows = rows
    .map((row) => `<tr>${columns.map((_, index) => serializeCell("td", row[index] ?? { text: "" })).join("")}</tr>`)
    .join("");
  return `<table>${head}<tbody>${bodyRows}</tbody></table>`;
}
