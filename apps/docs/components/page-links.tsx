'use client';

import { Check, Copy, FileText, PencilLine } from 'lucide-react';
import { useCopy } from './use-copy';

const ROW = 'flex items-center gap-2 py-1 text-[0.8rem] text-ink-3 transition-colors hover:text-ink [&_svg]:size-3.5';

/** Under the table of contents: this page as Markdown (for an AI), and its source. */
export function PageLinks({ markdownUrl, editUrl }: { markdownUrl: string; editUrl: string }) {
  const [copied, copy] = useCopy(async () => (await fetch(markdownUrl)).text());
  return (
    <div className="mt-5 flex flex-col border-t border-line pt-4">
      <button type="button" onClick={copy} className={ROW}>
        {copied ? <Check /> : <Copy />} {copied ? 'Copied' : 'Copy page for an AI'}
      </button>
      <a href={markdownUrl} className={ROW}>
        <FileText /> View as Markdown
      </a>
      <a href={editUrl} target="_blank" rel="noreferrer" className={ROW}>
        <PencilLine /> Edit this page
      </a>
    </div>
  );
}
