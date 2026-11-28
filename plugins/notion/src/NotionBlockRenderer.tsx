import type { ReactNode } from "react";
import { Check, ExternalLink, FileText, Table2 } from "lucide-react";

import { openExternal } from "../../sdk/index.ts";
import {
  safeNotionExternalUrl,
  type NotionBlock,
  type NotionRichTextSegment,
} from "./notion-types.ts";

function RichText({ segments }: { segments: readonly NotionRichTextSegment[] }) {
  if (segments.length === 0) return null;
  return (
    <>
      {segments.map((segment, index) => {
        const safeHref = segment.href ? safeNotionExternalUrl(segment.href) : undefined;
        let node: ReactNode = segment.text;
        if (segment.code) {
          node = (
            <code className="rounded bg-ink/[0.06] px-1 py-0.5 font-mono text-[0.93em] text-ink-secondary">
              {node}
            </code>
          );
        }
        if (segment.bold) node = <strong className="font-semibold">{node}</strong>;
        if (segment.italic) node = <em>{node}</em>;
        if (segment.strikethrough) node = <s>{node}</s>;
        if (segment.underline) node = <u>{node}</u>;
        if (safeHref) {
          return (
            <a
              key={index}
              href={safeHref}
              onClick={(event) => {
                event.preventDefault();
                void openExternal(safeHref);
              }}
              className="text-accent-text underline-offset-2 hover:underline"
            >
              {node}
            </a>
          );
        }
        return <span key={index}>{node}</span>;
      })}
    </>
  );
}

interface BlockListProps {
  blocks: readonly NotionBlock[];
  onOpenChildPage?: (pageId: string) => void;
}

function renderSingleBlock(block: NotionBlock, onOpenChildPage?: (pageId: string) => void): ReactNode {
  switch (block.type) {
    case "heading_1":
      return (
        <h2 key={block.id} className="mt-6 mb-2 text-[20px] font-semibold leading-[26px] tracking-[-0.01em] text-ink first:mt-0">
          <RichText segments={block.richText} />
        </h2>
      );
    case "heading_2":
      return (
        <h3 key={block.id} className="mt-5 mb-1.5 text-[17px] font-semibold leading-[22px] text-ink first:mt-0">
          <RichText segments={block.richText} />
        </h3>
      );
    case "heading_3":
      return (
        <h4 key={block.id} className="mt-4 mb-1 text-[15px] font-semibold leading-[22px] text-ink first:mt-0">
          <RichText segments={block.richText} />
        </h4>
      );
    case "paragraph":
      return (
        <p key={block.id} className="min-h-[1.25rem] text-[15px] leading-[22px] text-ink whitespace-pre-wrap break-words">
          <RichText segments={block.richText} />
        </p>
      );
    case "quote":
      return (
        <blockquote key={block.id} className="border-s-2 border-hairline ps-4 text-[15px] leading-[22px] text-ink-secondary">
          <p className="whitespace-pre-wrap break-words">
            <RichText segments={block.richText} />
          </p>
          {block.children && block.children.length > 0 && (
            <div className="mt-2">
              <NotionBlockList blocks={block.children} onOpenChildPage={onOpenChildPage} />
            </div>
          )}
        </blockquote>
      );
    case "callout":
      return (
        <div key={block.id} className="flex items-start gap-3 rounded-xl border border-hairline bg-inset p-3.5">
          {block.icon && (
            <span aria-hidden="true" className="shrink-0 text-[17px] leading-[22px]">
              {block.icon}
            </span>
          )}
          <div className="min-w-0 flex-1 space-y-2 text-[15px] leading-[22px] text-ink">
            {block.richText.length > 0 && (
              <p className="whitespace-pre-wrap break-words">
                <RichText segments={block.richText} />
              </p>
            )}
            {block.children && block.children.length > 0 && (
              <NotionBlockList blocks={block.children} onOpenChildPage={onOpenChildPage} />
            )}
          </div>
        </div>
      );
    case "toggle":
      return (
        <details key={block.id} className="rounded-lg border border-hairline bg-inset/50 px-3 py-2">
          <summary className="cursor-pointer select-none text-[15px] font-medium leading-[22px] text-ink">
            <RichText segments={block.richText} />
          </summary>
          {block.children && block.children.length > 0 && (
            <div className="mt-2 ps-4">
              <NotionBlockList blocks={block.children} onOpenChildPage={onOpenChildPage} />
            </div>
          )}
        </details>
      );
    case "code": {
      const codeText = block.richText.map((segment) => segment.text).join("");
      return (
        <div key={block.id} className="overflow-hidden rounded-lg border border-hairline bg-inset">
          {block.language && (
            <div className="border-b border-hairline px-3 py-1.5 font-mono text-[12px] leading-[16px] text-ink-tertiary">
              {block.language}
            </div>
          )}
          <pre className="overflow-x-auto p-3 font-mono text-[13px] leading-[18px] text-ink">
            <code>{codeText}</code>
          </pre>
        </div>
      );
    }
    case "divider":
      return <hr key={block.id} className="my-2 border-t border-hairline" />;
    case "image": {
      const safeSrc = block.url ? safeNotionExternalUrl(block.url) : undefined;
      if (!safeSrc) return null;
      return (
        <figure key={block.id} className="space-y-1.5">
          <img
            src={safeSrc}
            alt={block.caption?.map((segment) => segment.text).join("") || "Notion image"}
            loading="lazy"
            className="max-h-[480px] w-auto max-w-full rounded-lg border border-hairline object-contain"
          />
          {block.caption && block.caption.length > 0 && (
            <figcaption className="text-[12px] leading-[16px] text-ink-tertiary">
              <RichText segments={block.caption} />
            </figcaption>
          )}
        </figure>
      );
    }
    case "bookmark": {
      const safeUrl = block.url ? safeNotionExternalUrl(block.url) : undefined;
      if (!safeUrl) return null;
      return (
        <button
          key={block.id}
          type="button"
          onClick={() => void openExternal(safeUrl)}
          className="flex w-full items-center justify-between gap-3 rounded-lg border border-hairline bg-inset px-3.5 py-2.5 text-start transition-colors hover:bg-ink/[0.06] active:bg-ink/[0.08]"
        >
          <span className="min-w-0 flex-1 truncate text-[13px] leading-[18px] text-ink">
            {block.caption && block.caption.length > 0
              ? block.caption.map((segment) => segment.text).join("")
              : safeUrl}
          </span>
          <ExternalLink size={14} aria-hidden="true" className="shrink-0 text-ink-tertiary" />
        </button>
      );
    }
    case "child_page": {
      const title = block.richText.map((segment) => segment.text).join("") || "Untitled";
      return (
        <button
          key={block.id}
          type="button"
          onClick={() => onOpenChildPage?.(block.id)}
          disabled={!onOpenChildPage}
          className="flex w-full items-center gap-2.5 rounded-lg border border-hairline bg-inset px-3.5 py-2.5 text-start text-[14px] font-medium leading-[20px] text-ink transition-colors hover:bg-ink/[0.06] active:bg-ink/[0.08] disabled:cursor-default disabled:hover:bg-inset"
        >
          <FileText size={16} aria-hidden="true" className="shrink-0 text-ink-secondary" />
          <span className="min-w-0 flex-1 truncate">{title}</span>
        </button>
      );
    }
    case "child_database": {
      const title = block.richText.map((segment) => segment.text).join("") || "Database";
      return (
        <div
          key={block.id}
          className="flex items-center gap-2.5 rounded-lg border border-hairline bg-inset px-3.5 py-2.5 text-[14px] leading-[20px] text-ink-secondary"
        >
          <Table2 size={16} aria-hidden="true" className="shrink-0 text-ink-tertiary" />
          <span className="min-w-0 flex-1 truncate">{title}</span>
        </div>
      );
    }
    case "table": {
      const rows = (block.children ?? []).filter((child) => child.type === "table_row");
      if (rows.length === 0) return null;
      return (
        <div key={block.id} className="overflow-x-auto rounded-lg border border-hairline">
          <table className="w-full border-collapse text-start text-[13px] leading-[18px]">
            <tbody>
              {rows.map((row, rowIndex) => (
                <tr key={row.id} className={`border-b border-hairline last:border-b-0 ${rowIndex === 0 ? "bg-inset font-medium" : ""}`}>
                  {(row.cells ?? []).map((cell, cellIndex) => (
                    <td key={cellIndex} className="border-e border-hairline px-3 py-2 align-top text-ink last:border-e-0">
                      <RichText segments={cell} />
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      );
    }
    case "column_list": {
      const columns = (block.children ?? []).filter((child) => child.type === "column");
      if (columns.length === 0) return null;
      return (
        <div key={block.id} className={`grid grid-cols-1 gap-4 ${columns.length >= 2 ? "md:grid-flow-col md:auto-cols-fr" : ""}`}>
          {columns.map((column) => (
            <div key={column.id} className="min-w-0 space-y-2.5">
              {column.children && column.children.length > 0 && (
                <NotionBlockList blocks={column.children} onOpenChildPage={onOpenChildPage} />
              )}
            </div>
          ))}
        </div>
      );
    }
    case "column":
    case "synced_block":
      return block.children && block.children.length > 0 ? (
        <div key={block.id} className="space-y-2.5">
          <NotionBlockList blocks={block.children} onOpenChildPage={onOpenChildPage} />
        </div>
      ) : null;
    case "table_row":
      return null;
    case "unsupported":
    default:
      return (
        <p key={block.id} className="text-[12px] leading-[16px] text-ink-tertiary">
          Unsupported Notion block
        </p>
      );
  }
}

export function NotionBlockList({ blocks, onOpenChildPage }: BlockListProps) {
  const elements: ReactNode[] = [];
  let index = 0;

  while (index < blocks.length) {
    const current = blocks[index]!;
    if (current.type === "bulleted_list_item" || current.type === "numbered_list_item") {
      const listType = current.type;
      const items: NotionBlock[] = [];
      while (index < blocks.length && blocks[index]!.type === listType) {
        items.push(blocks[index]!);
        index++;
      }
      const ListTag = listType === "numbered_list_item" ? "ol" : "ul";
      elements.push(
        <ListTag
          key={`list-${items[0]!.id}`}
          className={`space-y-1.5 ps-5 text-[15px] leading-[22px] text-ink ${listType === "numbered_list_item" ? "list-decimal" : "list-disc"}`}
        >
          {items.map((item) => (
            <li key={item.id} className="break-words">
              <RichText segments={item.richText} />
              {item.children && item.children.length > 0 && (
                <div className="mt-1.5">
                  <NotionBlockList blocks={item.children} onOpenChildPage={onOpenChildPage} />
                </div>
              )}
            </li>
          ))}
        </ListTag>,
      );
      continue;
    }

    if (current.type === "to_do") {
      const items: NotionBlock[] = [];
      while (index < blocks.length && blocks[index]!.type === "to_do") {
        items.push(blocks[index]!);
        index++;
      }
      elements.push(
        <ul key={`todo-${items[0]!.id}`} className="space-y-1.5">
          {items.map((item) => (
            <li key={item.id} className="flex items-start gap-2.5 text-[15px] leading-[22px]">
              <span
                aria-hidden="true"
                className={`mt-0.5 flex size-4 shrink-0 items-center justify-center rounded border border-hairline ${item.checked ? "bg-ink/[0.08] text-success" : "bg-inset"}`}
              >
                {item.checked && <Check size={12} />}
              </span>
              <div className="min-w-0 flex-1">
                <span className={`break-words ${item.checked ? "text-ink-tertiary line-through" : "text-ink"}`}>
                  <RichText segments={item.richText} />
                </span>
                {item.children && item.children.length > 0 && (
                  <div className="mt-1.5">
                    <NotionBlockList blocks={item.children} onOpenChildPage={onOpenChildPage} />
                  </div>
                )}
              </div>
            </li>
          ))}
        </ul>,
      );
      continue;
    }

    elements.push(renderSingleBlock(current, onOpenChildPage));
    index++;
  }

  return <div className="space-y-3">{elements}</div>;
}
