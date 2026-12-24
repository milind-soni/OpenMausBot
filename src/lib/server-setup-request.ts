let asked = false;
const listeners = new Set<() => void>();

/** Asks Settings → Devices to open Add your own server once, whether the page is already open or opens next. */
export function askServerSetup(): void {
  asked = true;
  for (const listener of listeners) listener();
}

/** True once after askServerSetup. */
export function takeServerSetup(): boolean {
  const was = asked;
  asked = false;
  return was;
}

export function onServerSetupAsked(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}
