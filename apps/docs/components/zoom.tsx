'use client';

import { type ReactNode, useRef, useState } from 'react';

/** Click to see it large; click or Escape to go back. */
export function Zoom({ label, large, children }: { label: string; large: ReactNode; children: ReactNode }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [opened, setOpened] = useState(false);
  return (
    <>
      <button
        type="button"
        aria-label={`Enlarge: ${label}`}
        className="shot-stage w-full cursor-zoom-in"
        onClick={() => {
          setOpened(true);
          dialog.current?.showModal();
        }}
      >
        {children}
      </button>
      <dialog ref={dialog} aria-label={label} className="shot-zoom cursor-zoom-out" onClick={() => dialog.current?.close()}>
        {opened ? large : null}
      </dialog>
    </>
  );
}
