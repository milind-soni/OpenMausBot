const LANGUAGE_BY_EXTENSION: Record<string, string> = {
  ts: "typescript", mts: "typescript", cts: "typescript", tsx: "tsx",
  js: "javascript", mjs: "javascript", cjs: "javascript", jsx: "jsx",
  json: "json", jsonc: "jsonc", json5: "json5",
  py: "python", rb: "ruby", go: "go", rs: "rust", java: "java", kt: "kotlin", kts: "kotlin", swift: "swift", dart: "dart",
  c: "c", h: "c", cc: "cpp", cpp: "cpp", cxx: "cpp", hpp: "cpp", cs: "csharp", php: "php", lua: "lua", r: "r",
  sh: "bash", bash: "bash", zsh: "bash", fish: "fish", ps1: "powershell",
  css: "css", scss: "scss", sass: "sass", less: "less",
  yaml: "yaml", yml: "yaml", toml: "toml", xml: "xml",
  sql: "sql", graphql: "graphql", gql: "graphql", proto: "proto",
};

const extension = (name: string) => /\.([a-z0-9]+)$/i.exec(name)?.[1]?.toLowerCase() ?? "";

export function isCodeFile(name: string): boolean {
  return Object.hasOwn(LANGUAGE_BY_EXTENSION, extension(name));
}

export function codeFileLanguage(name: string): string {
  return isCodeFile(name) ? LANGUAGE_BY_EXTENSION[extension(name)]! : "text";
}
