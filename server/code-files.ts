/** Source and config files the code viewer shows. Security: each is stored and served as plain text, so a browser never
 * runs one; the copy keeps its own name only for the viewer and a download. */
const CODE_EXTENSIONS = new Set([
  "ts", "mts", "cts", "tsx", "js", "mjs", "cjs", "jsx", "jsonc", "json5",
  "py", "rb", "go", "rs", "java", "kt", "kts", "swift", "dart",
  "c", "h", "cc", "cpp", "cxx", "hpp", "cs", "php", "lua", "r",
  "sh", "bash", "zsh", "fish", "css", "scss", "sass", "less",
  "yaml", "yml", "toml", "xml", "sql", "graphql", "gql", "proto",
]);

/** Security: a downloaded copy keeps its own name only when no installed interpreter would run it on double-click
 * (Windows Script Host runs `.js`, and Python, Ruby, PHP, Lua, R, Kotlin or a shell can claim their own scripts); every
 * other code file saves as `.txt`. */
const SAFE_TO_OPEN = new Set([
  "ts", "mts", "cts", "tsx", "jsx", "jsonc", "json5", "go", "rs", "java", "swift", "dart",
  "c", "h", "cc", "cpp", "cxx", "hpp", "cs", "css", "scss", "sass", "less",
  "yaml", "yml", "toml", "xml", "sql", "graphql", "gql", "proto",
]);

const extensionOf = (name: string) => /\.([a-z0-9]+)$/i.exec(name)?.[1]?.toLowerCase() ?? "";

export const isCodeName = (name: string): boolean => CODE_EXTENSIONS.has(extensionOf(name));

export const codeExtensionOf = (name: string): string => (isCodeName(name) ? extensionOf(name) : "");

/** A code file's own name is safe to download under when its stored copy is plain text. */
export const downloadsAsCode = (name: string): boolean => SAFE_TO_OPEN.has(extensionOf(name));
