import { useEffect, useRef } from "react";
import { EditorView, minimalSetup } from "codemirror";
import { Compartment, EditorState, type Text } from "@codemirror/state";
import { useColorScheme, type ColorScheme } from "@/lib/color-scheme";

const look = (scheme: ColorScheme) => EditorView.theme({
  "&": { height: "100%", backgroundColor: "transparent", color: "var(--color-ink)", fontSize: "13px" },
  "&.cm-focused": { outline: "none" },
  ".cm-scroller": { fontFamily: "var(--font-mono, monospace)", lineHeight: "22px", overflow: "auto" },
  ".cm-content": { padding: "10px 0", caretColor: "var(--color-ink)" },
  ".cm-line": { padding: "0 14px" },
  ".cm-cursor": { borderLeftColor: "var(--color-ink)" },
  ".cm-selectionBackground, &.cm-focused .cm-selectionBackground": { backgroundColor: "color-mix(in srgb, var(--color-accent) 25%, transparent)" },
}, { dark: scheme === "dark" });

/** A plain text editor for a file's source. `text` is read once, when it mounts; key it to start again from other text. */
export default function TextFileEditor({ text, lineSeparator, label, onChange }: { text: string; lineSeparator?: string; label: string; onChange: (doc: Text) => void }) {
  const host = useRef<HTMLDivElement>(null);
  const view = useRef<EditorView | null>(null);
  const appearance = useRef(new Compartment());
  const changed = useRef(onChange);
  changed.current = onChange;
  const scheme = useColorScheme();
  useEffect(() => {
    const editor = new EditorView({
      parent: host.current!,
      state: EditorState.create({
        doc: text,
        extensions: [
          minimalSetup, EditorView.lineWrapping,
          ...(lineSeparator ? [EditorState.lineSeparator.of(lineSeparator)] : []),
          EditorView.contentAttributes.of({ "aria-label": label, "aria-multiline": "true", spellcheck: "true", dir: "auto" }),
          appearance.current.of([]),
          EditorView.updateListener.of((update) => { if (update.docChanged) changed.current(update.state.doc); }),
        ],
      }),
    });
    view.current = editor;
    editor.focus();
    return () => { editor.destroy(); view.current = null; };
  }, []);
  useEffect(() => { view.current?.dispatch({ effects: appearance.current.reconfigure(look(scheme)) }); }, [scheme]);
  return <div ref={host} data-file-editor className="min-h-0 w-full flex-1 overflow-hidden rounded-lg border border-hairline/50 bg-inset focus-within:ring-1 focus-within:ring-accent" />;
}
