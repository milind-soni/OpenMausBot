import { Children, cloneElement, isValidElement, useMemo, type ReactElement, type ReactNode } from "react";
import { RichTable, type TableCell, type TableColumn } from "./RichTable";

type Element = ReactElement<{ children?: ReactNode; align?: string; alt?: string }>;
const elements = (children: ReactNode): Element[] => Children.toArray(children).filter(isValidElement) as Element[];
function plain(node: ReactNode): string {
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map((child, index) => {
    const previous = node[index - 1];
    // A Markdown break emits both <br> and a formatting newline; only the break belongs in copied cell text.
    return typeof child === "string" && isValidElement(previous) && previous.type === "br" ? child.replace(/^\n/, "") : plain(child);
  }).join("");
  if (!isValidElement(node)) return "";
  const element = node as Element;
  if (element.type === "br") return "\n";
  return plain(element.props.children) || element.props.alt || "";
}

function cellContent(node: ReactNode): ReactNode {
  if (Array.isArray(node)) return node.map((child, index) => {
    const previous = node[index - 1];
    // Wrapped cells preserve whitespace, so a break's formatting newline would add an extra visible line.
    return typeof child === "string" && isValidElement(previous) && previous.type === "br" ? child.replace(/^\n/, "") : cellContent(child);
  });
  if (!isValidElement(node)) return node;
  const element = node as Element;
  return element.props.children === undefined ? element : cloneElement(element, { children: cellContent(element.props.children) });
}

/** Security: keeps react-markdown's already-sanitized cell children; never renders model-authored raw HTML. */
export function MarkdownTable({ children, direction }: { children?: ReactNode; direction?: "rtl" | "ltr" }) {
  const data = useMemo(() => {
    const sections = elements(children);
    const head = sections.find((section) => section.type === "thead");
    const body = sections.find((section) => section.type === "tbody");
    const cell = (element: Element): TableCell => ({ text: plain(element.props.children), content: cellContent(element.props.children) });
    const columns: TableColumn[] = elements(elements(head?.props.children)[0]?.props.children).map((element) => ({
      ...cell(element), align: element.props.align === "left" || element.props.align === "right" || element.props.align === "center" ? element.props.align : undefined,
    }));
    const rows = elements(body?.props.children).map((row) => elements(row.props.children).map(cell));
    return { columns, rows };
  }, [children]);
  // A chat table is named after its first column header: the region, the expanded dialog and the CSV file all
  // read that name, where the bare fallback "Table" told them nothing (and saved every download as table.csv).
  const name = data.columns[0]?.text.replace(/\s+/g, " ").trim().slice(0, 80) || undefined;
  return <RichTable {...data} name={name} direction={direction} />;
}
