/** Source and config files the code viewer shows. Security: each is stored and served as plain text, so a browser never
 * runs one; the copy keeps its own name only for the viewer and a download. */
const CODE_EXTENSIONS = new Set([
  "ts", "mts", "cts", "tsx", "js", "mjs", "cjs", "jsx", "jsonc", "json5",
  "py", "rb", "go", "rs", "java", "kt", "kts", "swift", "dart",
  "c", "h", "cc", "cpp", "cxx", "hpp", "cs", "php", "lua", "r",
  "sh", "bash", "zsh", "fish", "css", "scss", "sass", "less",
  "yaml", "yml", "toml", "xml", "sql", "graphql", "gql", "proto",
]);

/** Security: Windows Script Host runs a `.js` file on double-click, so a downloaded copy keeps `.txt` instead. */
const RUNS_ON_OPEN = new Set(["js"]);

const extensionOf = (name: string) => /\.([a-z0-9]+)$/i.exec(name)?.[1]?.toLowerCase() ?? "";

export const isCodeName = (name: string): boolean => CODE_EXTENSIONS.has(extensionOf(name));

/** A code file's own name is safe to download under when its stored copy is plain text. */
export const downloadsAsCode = (name: string): boolean => isCodeName(name) && !RUNS_ON_OPEN.has(extensionOf(name));
