import { useMemo } from "react";
import { CodeBlock, HIGHLIGHT_MAX_CHARS } from "../CodeBlock";
import { previewHeight } from "../HtmlFilePreview";
import { cn } from "@/lib/cn";
import { t } from "@/lib/i18n";
import { codeFileLanguage } from "@/lib/code-file";
import "./code-viewer.css";

const PLAIN_CHUNK_LINES = 400;

/** A source file, coloured by the chat's code highlighter with line numbers; a file too long to colour is shown as
 * plain numbered text in chunks the browser skips laying out while they are off screen. */
export default function CodeViewer({ source, name, fill = false }: { source: string; name: string; fill?: boolean }) {
  const plain = source.length > HIGHLIGHT_MAX_CHARS;
  return <div data-code-file data-commentable="lines" className={cn(previewHeight(fill), "overflow-auto rounded-lg")}>
    {plain ? <PlainCode source={source} /> : <CodeBlock code={source} lang={codeFileLanguage(name)} saveable={false} />}
  </div>;
}

function PlainCode({ source }: { source: string }) {
  const chunks = useMemo(() => {
    const lines = source.split(/\r?\n/);
    const out: { first: number; text: string; count: number }[] = [];
    for (let at = 0; at < lines.length; at += PLAIN_CHUNK_LINES) {
      const slice = lines.slice(at, at + PLAIN_CHUNK_LINES);
      out.push({ first: at + 1, text: slice.join("\n") + (at + PLAIN_CHUNK_LINES < lines.length ? "\n" : ""), count: slice.length });
    }
    return out;
  }, [source]);
  const gutter = `${String(chunks.at(-1)?.first ?? 1).length + 3}ch`;
  return <div dir="ltr" className="rounded-lg border border-hairline/40 bg-inset text-[12px] leading-5">
    <p className="border-b border-hairline/30 px-3 py-1.5 text-[11px] text-ink-secondary">{t("code.plainText")}</p>
    {chunks.map((chunk) => (
      <div key={chunk.first} className="flex" style={{ contentVisibility: "auto", containIntrinsicSize: `auto ${chunk.count * 20}px` }}>
        <pre aria-hidden="true" data-code-gutter={Array.from({ length: chunk.count }, (_, index) => chunk.first + index).join("\n")}
          className="shrink-0 select-none border-e border-hairline/30 pe-2 text-end text-ink-tertiary" style={{ width: gutter }} />
        <pre className="min-w-0 flex-1 overflow-x-auto ps-3 text-ink">{chunk.text}</pre>
      </div>
    ))}
  </div>;
}
