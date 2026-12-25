'use client';

import { useSyncExternalStore } from 'react';

const WINDOWS: Record<string, string> = { '⌘': 'Ctrl', '⌃': 'Ctrl', '⇧': 'Shift', '⌥': 'Alt', '⏎': 'Enter' };
const onMac = () => /Mac|iPhone|iPad/.test(navigator.userAgent);
const never = () => () => {};

/** Keys as the reader's own keyboard names them. Write the Mac form: <Keys>⌘ ⇧ N</Keys>. */
export function Keys({ children }: { children: string }) {
  const mac = useSyncExternalStore(never, onMac, () => true);
  const keys = String(children).trim().split(/\s+/).map((key) => (mac ? key : (WINDOWS[key] ?? key)));
  return (
    <span className="inline-flex items-center gap-[3px] whitespace-nowrap align-baseline">
      {keys.map((key, index) => (
        <kbd key={index} className="inline-flex h-[1.45em] min-w-[1.5em] items-center justify-center rounded-[5px] border border-line-strong bg-page px-[0.4em] font-sans text-[0.8em] leading-none font-medium text-ink-2 shadow-none">
          {key}
        </kbd>
      ))}
    </span>
  );
}
