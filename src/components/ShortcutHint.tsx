import { SHORTCUT_GROUPS, shortcutKeysForPlatform } from "@/lib/keyboard-shortcuts";

export function shortcutLabel(id: string): string | undefined {
  const item = SHORTCUT_GROUPS.flatMap((group) => group.items).find((entry) => entry.id === id);
  return item ? shortcutKeysForPlatform(item).join(" ") : undefined;
}

export function ShortcutHint({ id }: { id: string }) {
  const label = shortcutLabel(id);
  return label ? <KeyHint keys={label} /> : null;
}

/** Keys shown beside a menu item, for a shortcut the shortcuts list doesn't hold (Show and tell's hold). */
export function KeyHint({ keys }: { keys: string }) {
  return <kbd aria-hidden="true" className="shrink-0 rounded border border-hairline/50 px-1.5 py-0.5 font-sans text-[11px] leading-none text-ink-secondary">{keys}</kbd>;
}
