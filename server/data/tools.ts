// Every SQL string built here quotes its literals and identifiers; every result is bounded by rows and bytes before it leaves.
import { existsSync, mkdirSync, readdirSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { homedir } from "node:os";
import { basename, dirname, extname, isAbsolute, join, resolve, sep } from "node:path";
import type { ValidateFunction } from "ajv";

import {
  DATA_LIMITS,
  DATA_RESULTS_SCHEMA,
  type DataCard,
  type DataColumn,
  type DataError,
  type DataErrorCode,
  type DataExportFormat,
  type DataReduction,
  type DataSource,
  type OmbChartSpec,
} from "../../shared/data-surface.ts";
import { isIP } from "node:net";
import { compileToolSchema, schemaProblems } from "../mcp-schema-validator.ts";
import { isPublicDomainAddress } from "../custom-domain.ts";
import { secretNamed } from "../outside-file-guard.ts";
import { inSecretFolder } from "../secret-folder.ts";
import { tableIdentifierParts } from "./identifiers.ts";
import { queryRelation, singleStatement, type Token } from "./sql-statements.ts";
import type { DataSheetStore } from "./sheet.ts";
import { DataFailure, type BotDatabase, type ChartCompiler, type ChartRenderer, type DataConnection, type DataExtension, type RunOptions, type RunResult, type VegaLiteValidator } from "./types.ts";

const IDENT = "^[A-Za-z_][A-Za-z0-9_]{0,62}$";
const tool = (name: string, description: string, properties: Record<string, unknown>, required: string[] = []) =>
  ({ name, description, inputSchema: { type: "object", properties, required, additionalProperties: false } });

const CHART_SPEC_SCHEMA = {
  type: "object",
  description: "A small chart spec the server compiles to SQL (with the reduction) and Vega-Lite.",
  properties: {
    type: { type: "string", enum: ["bar", "line", "area", "scatter", "histogram", "pie", "heatmap"] },
    x: { type: "string", maxLength: 200, description: "Column for the x axis: the category, the time, or the value to bin." },
    y: { type: "string", maxLength: 200, description: "Column for the y axis. Absent means count." },
    color: { type: "string", maxLength: 200, description: "Column to colour by (series, stack segments, heatmap cells)." },
    agg: { type: "string", enum: ["count", "sum", "avg", "min", "max", "median"], description: "How y is aggregated per x. Default: sum when y is set, else count." },
    sort: { type: "string", enum: ["x", "-x", "y", "-y"] },
    limit: { type: "integer", minimum: 1, maximum: 1000, description: "Categories to keep; the rest fold into \"other\". Default 20." },
    stack: { type: "boolean" },
    timeUnit: { type: "string", enum: ["hour", "day", "week", "month", "quarter", "year"] },
    bins: { type: "integer", minimum: 2, maximum: 500, description: "Histogram bins. Default 30." },
    size: { type: "string", maxLength: 200, description: "Column for mark size (scatter)." },
  },
  required: ["type", "x"],
  additionalProperties: false,
};

export const DATA_TOOLS = [
  tool(
    "data_load",
    "Load data into a named table of this bot's database: a local file, folder or glob (csv, tsv, json, ndjson, parquet, xlsx, sqlite; .gz/.zst too), an http(s)/s3/gs/az URL, a postgres:// or mysql:// connection string (snapshots the tables read-only), or a Google Sheets URL. Replaces a table of the same name unless replace is false. Returns each table's columns, row count and sample values.",
    {
      source: { type: "string", minLength: 1, maxLength: 4000, description: "Local paths are relative to this conversation's working folder." },
      name: { type: "string", pattern: IDENT, description: "Table name. Default: from the file name." },
      kind: { type: "string", enum: ["auto", "csv", "tsv", "parquet", "json", "xlsx", "sqlite", "folder", "url", "postgres", "mysql", "gsheet"], description: "Default auto: decided from the source." },
      sheet: { type: "string", maxLength: 200, description: "The workbook sheet, or the table (schema.table) to snapshot from a database. Default: the first sheet; every table." },
      replace: { type: "boolean", description: "Default true." },
      options: {
        type: "object",
        properties: {
          header: { type: "boolean" },
          delimiter: { type: "string", minLength: 1, maxLength: 4 },
          union_by_name: { type: "boolean" },
          all_varchar: { type: "boolean" },
          ignore_errors: { type: "boolean", description: "Skip rows that do not parse instead of failing." },
          sample_size: { type: "integer", minimum: -1, maximum: 10000000 },
        },
        additionalProperties: false,
      },
    },
    ["source"],
  ),
  tool(
    "data_describe",
    "Read the latest saved Data result with no arguments, or one saved result by id: returns its SQL and chart settings plus a compact result/table catalog. Latest means most recently updated, not necessarily the result selected in the person's viewer. Give target instead for a table or SELECT's columns, null %, approximate distinct count, min, max and sample values. Read the existing result before changing it; inspect an unfamiliar table before writing SQL.",
    {
      target: { type: "string", minLength: 1, maxLength: 20000, description: "A table name or SELECT. Do not combine with id." },
      id: { type: "string", pattern: "^c_[0-9]+$", description: "Saved result to read; omit both id and target for the latest saved result." },
    },
  ),
  tool(
    "data_sql",
    "Run one DuckDB statement. SELECT-like statements are kept as a result table (omb_results.q_<n>) you can show or export, and return columns, the exact row count and the first rows. CREATE [OR REPLACE] TABLE|VIEW … AS … is allowed; other writes are refused (load data with data_load instead).",
    {
      sql: { type: "string", minLength: 1, maxLength: 100000 },
      limit: { type: "integer", minimum: 1, maximum: DATA_LIMITS.sqlRowsMax, description: `Rows to return. Default ${DATA_LIMITS.sqlRowsDefault}.` },
      name: { type: "string", pattern: IDENT, description: "Name for the result table instead of q_<n>." },
    },
    ["sql"],
  ),
  tool(
    "data_show",
    "Put a table or chart in Data; in this chat a chart is drawn in full and a table gets an Open in Data link. Give sql (a SELECT) or table (a loaded table). To update an existing result, read it with data_describe then pass its id and new sql; omitted kind and chart settings stay unchanged. For a new result, kind is required; kind \"chart\" also needs chart (the small spec) or vegaLite (a data-free spec). Set kind explicitly to switch between table and chart. For daily/weekly line totals pass agg and/or timeUnit; a line with only y draws the raw series. Aggregate or filter in SQL first: a chart may draw at most 10,000 marks.",
    {
      id: { type: "string", pattern: "^c_[0-9]+$" },
      title: { type: "string", maxLength: 200 },
      sql: { type: "string", minLength: 1, maxLength: 100000 },
      table: { type: "string", minLength: 1, maxLength: 300 },
      kind: { type: "string", enum: ["table", "chart"] },
      chart: CHART_SPEC_SCHEMA,
      vegaLite: { type: "object", description: "Escape hatch: a Vega-Lite spec without data; the rows bind as the dataset named \"table\"." },
      limit: { type: "integer", minimum: 1, maximum: DATA_LIMITS.showTableRowsMax, description: "Rows a table card keeps (default all, up to 1,000,000) or rows handed to a raw vegaLite spec (default 10,000)." },
    },
  ),
  tool(
    "data_export",
    "Write a card (id), a loaded table or a SELECT to a file: csv, parquet or xlsx for data; png or svg for a chart card. The path must be inside the bot's working folder or the person's Downloads; default: Downloads.",
    {
      id: { type: "string", pattern: "^c_[0-9]+$" },
      table: { type: "string", minLength: 1, maxLength: 300 },
      sql: { type: "string", minLength: 1, maxLength: 100000 },
      format: { type: "string", enum: ["csv", "parquet", "xlsx", "png", "svg"] },
      path: { type: "string", minLength: 1, maxLength: 4000 },
    },
    ["format"],
  ),
];

let validators: Map<string, ValidateFunction> | undefined;

export function dataToolCallProblem(name: unknown, args: unknown): string | null {
  validators ??= new Map(DATA_TOOLS.map((entry) => [entry.name, compileToolSchema(entry.inputSchema, { allErrors: true })]));
  const validate = typeof name === "string" ? validators.get(name) : undefined;
  if (!validate) return "Unknown Data tool. Use one of data_load, data_describe, data_sql, data_show, data_export.";
  if (!args || typeof args !== "object" || Array.isArray(args) || !validate(args)) {
    return `Tool arguments do not match the advertised input schema: ${schemaProblems(validate.errors).join("; ") || "use its required fields and types"}.`;
  }
  return null;
}

export const quoteIdent = (name: string) => `"${name.replace(/"/g, '""')}"`;
export const quoteLiteral = (value: string) => `'${value.replace(/'/g, "''")}'`;

export const resultRelation = (name: string) => `${DATA_RESULTS_SCHEMA}.${quoteIdent(name)}`;

const fail = (code: DataErrorCode, message: string, extra: Partial<DataError> = {}): DataFailure =>
  new DataFailure({ code, message, ...extra });

const READ_VERBS = new Set(["SELECT", "WITH", "FROM", "PIVOT", "UNPIVOT", "VALUES", "SUMMARIZE", "DESCRIBE", "EXPLAIN", "SHOW"]);
const MATERIALISABLE = new Set(["SELECT", "WITH", "FROM", "PIVOT", "UNPIVOT", "VALUES"]);

export type SqlClass =
  | { kind: "read"; materialisable: boolean }
  | { kind: "create"; target: string }
  | { kind: "refused"; verb: string };

/** Judged by the verb (and the verb after a CTE list), so a `WITH … DELETE` never passes as a read. */
/** DuckDB 1.5 parses a failed statement again with these spaces removed, so the second reading splits tokens the first one joined. */
const REPARSED_SPACES = /[\u00a0\u2000-\u200b\u202f\u205f\u2060\u3000\ufeff]/;

export function classifySql(sql: string): SqlClass {
  if (REPARSED_SPACES.test(sql)) throw fail("invalid_input", "Replace non-ASCII spaces with plain spaces.", { hint: "In a string, write chr(160) and similar instead." });
  const { tokens } = singleStatement(sql);
  if (!tokens.length || tokens[0]!.kind !== "word") throw fail("invalid_input", "The statement is empty.");
  return classifyTokens(tokens);
}

function classifyTokens(tokens: Token[]): SqlClass {
  let i = 0;
  let verb = tokens[0]!.text;
  const withClause = verb === "WITH";
  if (withClause) {
    // WITH [RECURSIVE] name [(cols)] AS [[NOT] MATERIALIZED] (body) [, …] <verb>
    i = 1;
    if (tokens[i]?.text === "RECURSIVE") i++;
    for (;;) {
      while (i < tokens.length && tokens[i]!.kind !== "block") i++;
      i++;
      if (tokens[i]?.text === "AS") {
        while (i < tokens.length && tokens[i]!.kind !== "block") i++;
        i++;
      }
      if (tokens[i]?.kind === "punct") { i++; continue; }
      break;
    }
    verb = tokens[i]?.kind === "word" ? tokens[i]!.text : "";
    if (!verb) throw fail("invalid_input", "A WITH clause needs a statement after it.");
    if (verb === "WITH") return { kind: "refused", verb };
  }
  if (verb === "EXPLAIN") {
    // EXPLAIN plans without running; EXPLAIN ANALYZE runs the statement.
    const operand = tokens.slice(tokens[i + 1]?.text === "ANALYZE" ? i + 2 : i + 1);
    if (!operand.length) return { kind: "refused", verb };
    const planned = classifyTokens(operand);
    if (planned.kind === "refused") return planned;
    if (planned.kind === "create") return { kind: "refused", verb: "CREATE" };
    return { kind: "read", materialisable: false };
  }
  if (READ_VERBS.has(verb)) return { kind: "read", materialisable: withClause || MATERIALISABLE.has(verb) };
  if (verb === "CREATE") {
    let j = i + 1;
    if (tokens[j]?.text === "OR" && tokens[j + 1]?.text === "REPLACE") j += 2;
    if (tokens[j]?.text === "TEMP" || tokens[j]?.text === "TEMPORARY") j++;
    const object = tokens[j]?.text;
    if (object !== "TABLE" && object !== "VIEW") return { kind: "refused", verb: `CREATE ${object ?? ""}`.trim() };
    j++;
    if (tokens[j]?.text === "IF" && tokens[j + 1]?.text === "NOT" && tokens[j + 2]?.text === "EXISTS") j += 3;
    const nameParts: string[] = [];
    while (j < tokens.length && tokens[j]!.kind !== "block" && tokens[j]!.text !== "AS") { nameParts.push(tokens[j]!.raw.replace(/\.$/, "")); j++; }
    if (tokens[j]?.kind === "block") j++;
    if (tokens[j]?.text !== "AS" || !nameParts.length) {
      return { kind: "refused", verb: `CREATE ${object}` };
    }
    return { kind: "create", target: nameParts.join(".") };
  }
  return { kind: "refused", verb };
}

/** Throws write_refused for anything but a read (and, when allowed, a CREATE … AS). */
export function gateSql(sql: string, options: { allowCreate?: boolean } = {}): Exclude<SqlClass, { kind: "refused" }> {
  const kind = classifySql(sql);
  if (kind.kind === "refused") {
    throw fail("write_refused", `${kind.verb} is not allowed here.`, {
      sql,
      hint: options.allowCreate
        ? "Only SELECT-like statements and CREATE [OR REPLACE] TABLE|VIEW … AS … run here. Load data with data_load; export with data_export."
        : "Only SELECT-like statements run here.",
    });
  }
  if (kind.kind === "create" && !options.allowCreate) {
    throw fail("write_refused", "CREATE is not allowed here.", { sql, hint: "Run CREATE TABLE … AS with data_sql, then show or export the table." });
  }
  return kind;
}

const CELL_CHARS_MAX = 2000;

export function boundRows(rows: RunResult["rows"], maxRows: number, maxBytes: number): { rows: RunResult["rows"]; truncated: boolean } {
  let truncated = rows.length > maxRows;
  let kept = rows.slice(0, maxRows).map((row) => row.map((cell) => {
    if (typeof cell !== "string" || cell.length <= CELL_CHARS_MAX) return cell;
    truncated = true;
    return `${cell.slice(0, CELL_CHARS_MAX)}…`;
  }));
  while (kept.length && Buffer.byteLength(JSON.stringify(kept)) > maxBytes) {
    kept = kept.slice(0, Math.max(0, kept.length - Math.max(1, Math.ceil(kept.length / 10))));
    truncated = true;
  }
  return { rows: kept, truncated };
}

const trimSample = (sample: string[] | undefined) =>
  sample?.slice(0, DATA_LIMITS.sampleValues).map((value) => (value.length > DATA_LIMITS.sampleChars ? `${value.slice(0, DATA_LIMITS.sampleChars)}…` : value));

export function boundColumns(columns: DataColumn[], maxBytes: number, columnsMax: number = DATA_LIMITS.describeColumnsMax): { columns: DataColumn[]; truncated: boolean } {
  let truncated = columns.length > columnsMax;
  let kept: DataColumn[] = truncated
    ? columns.map(({ name, type }) => ({ name, type }))
    : columns.map((column) => ({ ...column, ...(column.sample ? { sample: trimSample(column.sample) } : {}) }));
  const size = () => Buffer.byteLength(JSON.stringify(kept));
  if (size() > maxBytes) { kept = kept.map(({ sample: _sample, ...rest }) => rest); truncated = true; }
  if (size() > maxBytes) kept = kept.map(({ min: _min, max: _max, ...rest }) => rest);
  if (size() > maxBytes) kept = kept.map(({ name, type }) => ({ name, type }));
  while (kept.length && size() > maxBytes) kept = kept.slice(0, Math.max(0, kept.length - Math.max(1, Math.ceil(kept.length / 10))));
  return { columns: kept, truncated };
}

function hintFor(message: string, sql: string | undefined): string | undefined {
  if (/Parser Error/.test(message) && sql && /"[^"]*\s[^"]*"/.test(sql) && /syntax error at or near/.test(message)) {
    return "Double quotes name identifiers; strings take single quotes.";
  }
  if (/Referenced column .* not found|does not have a column named/.test(message)) return "Check column names with data_describe.";
  if (/Catalog Error.*(Table|View) with name .* does not exist/.test(message)) return "SHOW TABLES lists what is loaded; data_load adds a file or URL.";
  if (/No function matches|Could not choose a best candidate/.test(message)) return "Cast the argument: col::DOUBLE, or try_cast(col AS DATE).";
  if (/Conversion Error/.test(message)) return "Use try_cast(…) in the query, or all_varchar when loading.";
  return undefined;
}

export function toDataError(error: unknown, sql?: string, signal?: AbortSignal): DataError {
  if (error instanceof DataFailure) return { ...error.error, ...(sql && !error.error.sql ? { sql } : {}) };
  const message = error instanceof Error ? error.message : String(error);
  if (signal?.aborted || (error instanceof Error && error.name === "AbortError") || /\binterrupt(ed)?\b/i.test(message)) {
    return { code: "cancelled", message: "The statement was cancelled.", ...(sql ? { sql } : {}) };
  }
  if (/timed out|timeout/i.test(message)) return { code: "timeout", message, retryable: true, ...(sql ? { sql } : {}) };
  const line = /LINE (\d+):/.exec(message);
  const hint = hintFor(message, sql);
  return { code: "sql_error", message, ...(sql ? { sql } : {}), ...(line ? { line: Number(line[1]) } : {}), ...(hint ? { hint } : {}) };
}

export interface DataContext {
  database: BotDatabase;
  sheet: DataSheetStore;
  cwd?: string;
  compileChart: ChartCompiler;
  validateVegaLite: VegaLiteValidator;
  renderer: ChartRenderer;
  exportRoots: () => string[];
  signal: AbortSignal;
  connection: DataConnection;
  by: DataCard["by"];
}

const runOptions = (ctx: DataContext, extra: Partial<RunOptions> = {}): RunOptions =>
  ({ connection: ctx.connection, signal: ctx.signal, timeoutMs: DATA_LIMITS.sqlTimeoutMs, ...extra });

export type LoadKind = "auto" | "csv" | "tsv" | "parquet" | "json" | "xlsx" | "sqlite" | "folder" | "url" | "postgres" | "mysql" | "gsheet";
export interface LoadInput {
  source: string;
  name?: string;
  kind?: LoadKind;
  sheet?: string;
  replace?: boolean;
  options?: { header?: boolean; delimiter?: string; union_by_name?: boolean; all_varchar?: boolean; ignore_errors?: boolean; sample_size?: number };
}

export interface LoadPlan {
  kind: DataSource["kind"];
  /** The path or URL with credentials removed. */
  source: string;
  stem: string;
  reader?: string;
  /** Multi-file readers can keep their source paths beside a file's own filename column. */
  readerWithFilename?: (column: string | false) => string;
  /** The glob or globs a folder or glob load resolves, so `glob()` can list what they select before anything is read. */
  patterns?: string[];
  extensions?: DataExtension[];
  attach?: { type: "postgres" | "mysql" | "sqlite"; connection: string; table?: string };
  warnings: string[];
}

const GLOB_CHARS = /[*?[\]]/;
const COMPRESSION = /\.(gz|zst|zstd|bz2)$/i;

function readerFor(ext: string, kind: LoadKind | undefined): "csv" | "tsv" | "json" | "parquet" | "xlsx" | "sqlite" | null {
  if (kind && kind !== "auto" && kind !== "folder" && kind !== "url" && kind !== "gsheet" && kind !== "postgres" && kind !== "mysql") return kind;
  switch (ext.toLowerCase()) {
    case ".csv": return "csv";
    case ".tsv": case ".tab": return "tsv";
    case ".txt": return "csv";
    case ".json": case ".ndjson": case ".jsonl": return "json";
    case ".parquet": case ".pq": return "parquet";
    case ".xlsx": return "xlsx";
    case ".db": case ".sqlite": case ".sqlite3": return "sqlite";
    default: return null;
  }
}

const extensionOf = (path: string) => extname(path.replace(COMPRESSION, ""));
const stemOf = (path: string) => basename(path.replace(COMPRESSION, ""), extensionOf(path));

function csvOptions(options: LoadInput["options"], extra: Record<string, string> = {}): string {
  const parts: string[] = [];
  if (options?.header !== undefined) parts.push(`header=${options.header}`);
  if (options?.delimiter !== undefined) parts.push(`delim=${quoteLiteral(options.delimiter)}`);
  if (options?.union_by_name !== undefined) parts.push(`union_by_name=${options.union_by_name}`);
  if (options?.all_varchar !== undefined) parts.push(`all_varchar=${options.all_varchar}`);
  if (options?.ignore_errors !== undefined) parts.push(`ignore_errors=${options.ignore_errors}`);
  if (options?.sample_size !== undefined) parts.push(`sample_size=${Math.trunc(options.sample_size)}`);
  for (const [key, value] of Object.entries(extra)) if (!parts.some((part) => part.startsWith(`${key}=`))) parts.push(`${key}=${value}`);
  return parts.length ? `, ${parts.join(", ")}` : "";
}

function readerExpression(reader: "csv" | "tsv" | "json" | "parquet" | "xlsx", target: string | string[], input: LoadInput, many: boolean, filename: string | boolean = true): string {
  const path = Array.isArray(target) ? `[${target.map(quoteLiteral).join(", ")}]` : quoteLiteral(target);
  const fileColumn = typeof filename === "string" ? quoteLiteral(filename) : String(filename);
  const multi: Record<string, string> = many ? { union_by_name: "true", filename: fileColumn } : {};
  switch (reader) {
    case "csv": return `read_csv(${path}${csvOptions(input.options, multi)})`;
    case "tsv": return `read_csv(${path}${csvOptions({ ...input.options, delimiter: input.options?.delimiter ?? "\t" }, multi)})`;
    case "json": return `read_json_auto(${path}${many ? `, union_by_name=true, filename=${fileColumn}` : ""}${input.options?.ignore_errors ? ", ignore_errors=true" : ""})`;
    case "parquet": return `read_parquet(${path}${many ? `, union_by_name=true, filename=${fileColumn}` : ""})`;
    case "xlsx": {
      const parts = [path];
      if (input.sheet) parts.push(`sheet=${quoteLiteral(input.sheet)}`);
      if (input.options?.header !== undefined) parts.push(`header=${input.options.header}`);
      if (input.options?.all_varchar !== undefined) parts.push(`all_varchar=${input.options.all_varchar}`);
      return `read_xlsx(${parts.join(", ")})`;
    }
  }
}

/** Removes userinfo passwords, `password=` in a DSN, and query parameters that carry tokens or signatures. */
export function stripCredentials(source: string): string {
  const dsn = source.replace(/\b(password|passwd|pwd|sslpassword)\s*=\s*('[^']*'|\S+)/gi, "$1=***");
  try {
    const url = new URL(dsn);
    if (url.password) url.password = "";
    const params = [...url.searchParams.keys()];
    for (const key of params) {
      if (/token|key|secret|password|passwd|pwd|sig|signature|credential|auth|^x-amz-/i.test(key)) url.searchParams.set(key, "***");
    }
    return url.href;
  } catch {
    return dsn.replace(/:\/\/([^/@:]+):[^@/]*@/, "://$1@");
  }
}

export function tableNameFrom(stem: string): string {
  let name = stem.toLowerCase().replace(/[^a-z0-9_]+/g, "_").replace(/^_+|_+$/g, "").slice(0, 63);
  if (!name) name = "data";
  if (!/^[a-z_]/.test(name)) name = `t_${name}`.slice(0, 63);
  return name;
}

/** A host a bot's own reader must never fetch: this machine, a private network, or a cloud's metadata service. A
 * name that is not an address is resolved by the reader, so it cannot be judged from the literal and stays loadable. */
function forbiddenFetchHost(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, "").replace(/\.$/, "");
  if (host === "localhost" || host.endsWith(".localhost") || host === "metadata.google.internal") return true;
  if (isIP(host)) return !isPublicDomainAddress(host);
  // A last label a resolver reads as a number (`2130706433`, `0177.0.0.1`) is not an address literal here, and a
  // non-special scheme such as `postgresql:` keeps it whole. Fold it the way the WHATWG parser folds `http://`, and
  // judge the address that comes out; a public numeric spelling such as `134744072` (8.8.8.8) stays loadable.
  if (!/(?:^|\.)(?:\d+|0x[0-9a-f]+)$/i.test(host)) return false;
  let folded: string;
  try {
    folded = new URL(`http://${host}`).hostname;
  } catch {
    return true;
  }
  return !isIP(folded) || !isPublicDomainAddress(folded);
}

/** Every host a database connection string makes the driver connect to: the authority's own host, a libpq host list
 * (`a,b`), and the `host` and `hostaddr` parameters that replace it. The string reaches `ATTACH` unchanged, so each
 * of these is a destination the reader may reach. */
function databaseHosts(source: string, url: URL): string[] {
  const hosts = new Set<string>();
  if (url.hostname) for (const part of url.hostname.split(",")) if (part.trim()) hosts.add(part.trim());
  for (const name of ["host", "hostaddr"]) for (const value of url.searchParams.getAll(name)) {
    for (const part of value.split(",")) if (part.trim()) hosts.add(part.trim());
  }
  // A keyword string (`host=… port=… dbname=…`) is not a URL at all.
  for (const match of source.matchAll(/(?:^|\s)(?:host|hostaddr)\s*=\s*('[^']*'|[^\s]+)/gi)) {
    const value = match[1]!.replace(/^'|'$/g, "");
    for (const part of value.split(",")) if (part.trim()) hosts.add(part.trim());
  }
  return [...hosts];
}

/** DuckDB uses the host network. Literal checks cannot enforce DNS or redirect policy at connection time. */
function refuseForbiddenFetch(source: string, database: boolean): void {
  const invalid = () => fail("source_unsupported", "Choose a data source with an explicit, public network host.");
  const keyword = database && !/^[a-z]+:\/\//i.test(source);
  let url: URL;
  try {
    url = new URL(keyword ? "postgresql:///" : source);
  } catch {
    throw invalid();
  }
  const hosts = database ? databaseHosts(source, url) : [url.hostname];
  if (!hosts.length) throw invalid();
  for (const literal of hosts) {
    let host: string;
    try {
      host = decodeURIComponent(literal);
    } catch {
      throw invalid();
    }
    if (!host || /[\s\\/@%,]/.test(host) || (host.includes(":") && !isIP(host.replace(/^\[|\]$/g, "")))) throw invalid();
    if (forbiddenFetchHost(host)) throw invalid();
  }
}

/** The local path a source names: `~` expanded, a relative one resolved against the conversation folder. */
const localSource = (source: string, cwd?: string): string =>
  source.startsWith("~/") || source === "~" ? join(homedir(), source.slice(1)) : cwd ? resolve(cwd, source) : source;

/** File systems that fold case, where a folder spelled .OPENMAUSBOT-SECRETS is the private folder. */
const FOLDS_CASE = process.platform === "win32" || process.platform === "darwin";

/** True when this very path is a secret: its own name, or a step into the private folder. */
function namesSecret(value: string): boolean {
  return inSecretFolder(FOLDS_CASE ? value.toLowerCase() : value) || secretNamed(value);
}

/** True when the file at this path is a secret, or is a link to one. A path that is not there yet, a pattern, is neither. */
function holdsSecret(file: string): boolean {
  if (namesSecret(file)) return true;
  try { return namesSecret(realpathSync(file)); } catch { return false; }
}

export function planLoad(input: LoadInput, cwd?: string): LoadPlan[] {
  const { source } = input;
  const kind = input.kind ?? "auto";
  const warnings: string[] = [];
  if (/^(?:https?|s3|gs|az|azure|r2|hf|postgres(?:ql)?|mysql):\/\//i.test(source) || kind === "url" || kind === "postgres" || kind === "mysql") refuseForbiddenFetch(source, kind === "postgres" || kind === "mysql" || /^(?:postgres(?:ql)?|mysql):\/\//i.test(source));
  const servedElsewhere = kind === "postgres" || kind === "mysql" || /^(?:(?:https?|s3|gs|az|azure|r2|hf)|(?:postgres(?:ql)?|mysql)):\/\//i.test(source);
  const localForm = servedElsewhere ? null : localSource(source, cwd);
  if (localForm !== null && holdsSecret(localForm)) {
    throw fail("source_unsupported", "That file holds a secret, so Data does not read it.", { hint: "Load a copy without the secret, or ask the person for the data another way." });
  }
  const gsheet = /^https?:\/\/docs\.google\.com\/spreadsheets\/d\/([A-Za-z0-9_-]+)/.exec(source);
  if (kind === "gsheet" || (kind === "auto" && gsheet)) {
    if (!gsheet) throw fail("source_unsupported", "A Google Sheets URL looks like https://docs.google.com/spreadsheets/d/<id>/….");
    const gid = /[?#&]gid=(\d+)/.exec(source)?.[1] ?? (input.sheet && /^\d+$/.test(input.sheet) ? input.sheet : undefined);
    const exportUrl = `https://docs.google.com/spreadsheets/d/${gsheet[1]}/export?format=csv${gid ? `&gid=${gid}` : ""}`;
    warnings.push("Loaded through the sheet's public CSV export; the sheet must be shared with anyone who has the link.");
    return [{ kind: "gsheet", source: stripCredentials(source), stem: input.name ?? "sheet", reader: `read_csv(${quoteLiteral(exportUrl)}${csvOptions(input.options)})`, extensions: ["httpfs"], warnings }];
  }
  const database = /^(postgres(ql)?|mysql):\/\//i.exec(source);
  if (kind === "postgres" || kind === "mysql" || (kind === "auto" && database)) {
    const type = kind === "mysql" || /^mysql/i.test(source) ? "mysql" : "postgres";
    return [{ kind: type, source: stripCredentials(source), stem: input.name ?? type, attach: { type, connection: source, table: input.sheet }, warnings }];
  }
  if (/^(https?|s3|gs|az|azure|r2|hf):\/\//i.test(source) || kind === "url") {
    const pathname = (() => { try { return new URL(source).pathname; } catch { return source; } })();
    const reader = readerFor(extensionOf(pathname), kind === "url" ? undefined : kind);
    if (!reader || reader === "sqlite") throw fail("source_unsupported", `No reader for ${extensionOf(pathname) || "a URL without a file extension"}.`, { hint: "Pass kind: csv, tsv, json, parquet or xlsx." });
    const extensions: DataExtension[] = [/^(az|azure):\/\//i.test(source) ? "azure" : "httpfs"];
    if (reader === "xlsx") extensions.push("excel");
    return [{ kind: "url", source: stripCredentials(source), stem: input.name ?? (stemOf(pathname) || "download"), reader: readerExpression(reader, source, input, false), extensions, warnings }];
  }
  const local = localSource(source, cwd);
  if ((GLOB_CHARS.test(local) || kind === "folder") && !existsSync(local)) {
    const reader = readerFor(extensionOf(local), kind === "folder" ? undefined : kind);
    if (!reader || reader === "sqlite" || reader === "xlsx") throw fail("source_unsupported", "A glob needs a file extension DuckDB reads many of: *.csv, *.parquet, *.json.", { hint: "Pass kind: csv, json or parquet with the glob." });
    const read = (column: string | boolean = true) => readerExpression(reader, local, input, true, column);
    return [{ kind: "folder", source: local, stem: input.name ?? (basename(dirname(local)) || "files"), reader: read(), readerWithFilename: read, patterns: [local], warnings }];
  }
  let stat;
  try { stat = statSync(local); } catch { throw fail("source_not_found", `${local} does not exist.`); }
  if (stat.isDirectory()) {
    const families = new Map<"csv" | "tsv" | "json" | "parquet", Set<string>>();
    for (const entry of readdirSync(local, { recursive: true, withFileTypes: true })) {
      if (!entry.isFile()) continue;
      const reader = readerFor(extensionOf(entry.name), undefined);
      if (!reader || reader === "sqlite" || reader === "xlsx") continue;
      // Keep compression in the suffix even though it does not select the reader.
      const suffix = (extensionOf(entry.name) + (COMPRESSION.exec(entry.name)?.[0] ?? "")).toLowerCase();
      (families.get(reader) ?? families.set(reader, new Set()).get(reader)!).add(suffix);
    }
    if (!families.size) throw fail("source_unsupported", `${local} holds no csv, tsv, json or parquet files.`);
    const stem = input.name ?? basename(local);
    // DuckDB globs take forward slashes on every platform and no braces: one glob per extension.
    const folder = local.replace(/\\/g, "/").replace(/[*?[\]]/g, "[$&]");
    return [...families.entries()].map(([reader, exts]) => {
      // One case-independent pattern per suffix avoids both missing .CSV on
      // Linux and overlapping .csv/.CSV patterns on case-insensitive filesystems.
      const globs = [...exts].map((ext) => `${folder}/**/*${ext.replace(/[a-z]/g, (letter) => `[${letter}${letter.toUpperCase()}]`)}`);
      const read = (column: string | boolean = true) => readerExpression(reader, globs.length === 1 ? globs[0]! : globs, input, true, column);
      return { kind: "folder" as const, source: local, stem: families.size === 1 ? stem : `${stem}_${reader}`, reader: read(), readerWithFilename: read, patterns: globs, warnings };
    });
  }
  const reader = readerFor(extensionOf(local), kind);
  if (!reader) throw fail("source_unsupported", `No reader for ${extensionOf(local) || "a file without an extension"}.`, { hint: "Pass kind: csv, tsv, json, parquet, xlsx or sqlite." });
  if (reader === "sqlite") return [{ kind: "sqlite", source: local, stem: input.name ?? stemOf(local), attach: { type: "sqlite", connection: local, table: input.sheet }, warnings }];
  if (reader === "xlsx" && !input.sheet) warnings.push("Loaded the workbook's first sheet; pass sheet to load another.");
  if (extensionOf(local).toLowerCase() === ".txt") warnings.push("Read as CSV; pass options.delimiter if the columns did not split.");
  return [{ kind: reader === "tsv" ? "csv" : reader, source: local, stem: input.name ?? (input.sheet ? `${stemOf(local)}_${input.sheet}` : stemOf(local)), reader: readerExpression(reader, local, input, false), ...(reader === "xlsx" ? { extensions: ["excel" as const] } : {}), warnings }];
}

const DATABASE_TABLES_MAX = 25;

export interface LoadedTable { name: string; rowCount: number; columns: DataColumn[]; source: string }
export interface LoadOutput { tables: LoadedTable[]; warnings: string[]; elapsedMs: number }

/** Refuses a folder or a glob whose selection includes a file that holds a secret. Runs before any table is made, so a
 * refusal leaves nothing behind: every family of a multi-family folder is listed first, and one bad member stops the
 * whole load. DuckDB's own glob() lists the selection, so the check follows the reader's rules rather than a copy. */
async function refuseSecretSelection(ctx: DataContext, plans: readonly LoadPlan[]): Promise<void> {
  const patterns = [...new Set(plans.flatMap((plan) => plan.patterns ?? []))];
  for (const pattern of patterns) {
    const found = await ctx.database.run(`SELECT file FROM glob(${quoteLiteral(pattern)})`, runOptions(ctx));
    for (const row of found.rows) {
      if (holdsSecret(String(row[0]))) {
        throw fail("source_unsupported", "That selection includes a file that holds a secret, so Data does not read it.", { hint: "Narrow the folder or the pattern so it leaves the secret out." });
      }
    }
  }
}

export async function loadData(ctx: DataContext, input: LoadInput): Promise<LoadOutput> {
  const started = Date.now();
  const plans = planLoad(input, ctx.cwd);
  await refuseSecretSelection(ctx, plans);
  const replace = input.replace !== false;
  const existing = new Set((await ctx.database.listTables()).map((table) => table.name.toLowerCase()));
  const tables: LoadedTable[] = [];
  const unique = (base: string): string => {
    const stem = tableNameFrom(base);
    let name = stem;
    for (let n = 2; tables.some((table) => table.name === name) || (!replace && existing.has(name)); n++) name = `${stem.slice(0, 62 - String(n).length)}_${n}`;
    existing.add(name);
    return name;
  };
  const warnings: string[] = [];
  const create = async (name: string, relation: string, plan: LoadPlan, options: Record<string, string | number | boolean>) => {
    const sql = (reader: string) => `CREATE ${replace ? "OR REPLACE " : ""}TABLE ${quoteIdent(name)} AS SELECT * FROM ${reader}`;
    const execute = (statement: string) => ctx.database.run(statement, runOptions(ctx, { extensions: plan.extensions }));
    try {
      await execute(sql(relation));
    } catch (error) {
      const collision = error instanceof Error && /^Binder Error: (?:Option filename adds column "filename", but a column with this name is also in the file\.|table "(?:read_csv|read_json_auto|read_parquet)" has duplicate column name "filename")/.test(error.message);
      if (!collision || !plan.readerWithFilename) throw error;
      const schema = await execute(`DESCRIBE SELECT * FROM ${plan.readerWithFilename(false)}`);
      const names = new Set(schema.rows.map((row) => String(row[0]).toLowerCase()));
      let column = "source_filename";
      for (let suffix = 2; names.has(column); suffix++) column = `source_filename_${suffix}`;
      await execute(sql(plan.readerWithFilename(column)));
      warnings.push(`Source file paths are in "${column}"; the files' own "filename" column is unchanged.`);
    }
    const described = await ctx.database.describe(quoteIdent(name), runOptions(ctx));
    const columns = boundColumns(described.columns, DATA_LIMITS.describeBytesMax, 200).columns;
    ctx.sheet.recordSource({ name, sqlName: quoteIdent(name), kind: plan.kind, source: plan.source, options, rowCount: described.rowCount, columns, loadedAt: new Date().toISOString() });
    tables.push({ name, rowCount: described.rowCount, columns, source: plan.source });
  };
  const recordedOptions = (plan: LoadPlan): Record<string, string | number | boolean> => ({
    ...(input.sheet ? { sheet: input.sheet } : {}),
    ...(plan.attach?.table ? { table: plan.attach.table } : {}),
    ...Object.fromEntries(Object.entries(input.options ?? {}).filter(([, value]) => value !== undefined)) as Record<string, string | number | boolean>,
  });
  for (const plan of plans) {
    warnings.push(...plan.warnings);
    if (plan.reader) {
      await create(unique(plan.stem), plan.reader, plan, recordedOptions(plan));
      continue;
    }
    const attach = plan.attach!;
    // Attached read-only and always detached: the connection string never persists.
    const alias = `omb_src_${randomUUID().replaceAll("-", "")}`;
    await ctx.database.run(`ATTACH ${quoteLiteral(attach.connection)} AS ${quoteIdent(alias)} (TYPE ${attach.type}, READ_ONLY)`, runOptions(ctx, { extensions: [attach.type] }));
    try {
      let chosen: Array<{ schema: string; table: string }>;
      if (attach.table) {
        const parts = attach.table.split(".");
        chosen = [parts.length > 1 ? { schema: parts[0]!, table: parts.slice(1).join(".") } : { schema: "", table: attach.table }];
      } else {
        const listed = await ctx.database.run(
          `SELECT schema_name, table_name FROM duckdb_tables() WHERE database_name = ${quoteLiteral(alias)} AND NOT internal AND schema_name NOT IN ('information_schema', 'pg_catalog', 'mysql', 'performance_schema', 'sys') ORDER BY schema_name, table_name`,
          runOptions(ctx, { maxRows: DATABASE_TABLES_MAX + 1 }),
        );
        chosen = listed.rows.map((row) => ({ schema: String(row[0]), table: String(row[1]) }));
        if (chosen.length > DATABASE_TABLES_MAX) {
          throw fail("invalid_input", `${plan.source} has more than ${DATABASE_TABLES_MAX} tables.`, { hint: `Pass sheet with one of: ${chosen.slice(0, DATABASE_TABLES_MAX).map((entry) => `${entry.schema}.${entry.table}`).join(", ")}.` });
        }
        if (!chosen.length) throw fail("source_unsupported", `${plan.source} has no tables to load.`);
      }
      for (const entry of chosen) {
        const relation = entry.schema ? `${quoteIdent(alias)}.${quoteIdent(entry.schema)}.${quoteIdent(entry.table)}` : `${quoteIdent(alias)}.${quoteIdent(entry.table)}`;
        const name = unique(chosen.length > 1 ? entry.table : input.name ?? entry.table);
        await create(name, relation, plan, { ...recordedOptions(plan), table: entry.schema ? `${entry.schema}.${entry.table}` : entry.table });
      }
    } finally {
      await ctx.database.run(`DETACH ${quoteIdent(alias)}`, { connection: ctx.connection }).catch(() => {});
    }
  }
  return { tables, warnings, elapsedMs: Date.now() - started };
}

export interface DescribeOutput { name?: string; sql?: string; rowCount: number; columns: DataColumn[]; truncated?: boolean; elapsedMs: number }

export async function describeTarget(ctx: DataContext, target: string): Promise<DescribeOutput> {
  const started = Date.now();
  let relation: string;
  let name: string | undefined;
  let sql: string | undefined;
  if (tableIdentifierParts(target)) {
    name = await ctx.database.resolveTable(target.trim(), ctx.connection);
    relation = name;
  } else {
    const kind = gateSql(target);
    if (kind.kind !== "read" || !kind.materialisable) throw fail("invalid_input", "Describe takes a table name or a SELECT.", { sql: target });
    sql = target;
    relation = queryRelation(target);
  }
  const described = await ctx.database.describe(relation, runOptions(ctx));
  const { columns, truncated } = boundColumns(described.columns, DATA_LIMITS.describeBytesMax);
  return { ...(name ? { name } : {}), ...(sql ? { sql } : {}), rowCount: described.rowCount, columns, ...(truncated ? { truncated } : {}), elapsedMs: Date.now() - started };
}

async function describeSavedResult(ctx: DataContext, id?: string): Promise<Record<string, unknown>> {
  const sheet = ctx.sheet.sheet();
  const cards = [...sheet.cards].reverse().sort((left, right) => right.updatedAt.localeCompare(left.updatedAt));
  const selected = id ? cards.find((card) => card.id === id) : cards[0];
  if (id && !selected) throw fail("card_not_found", `No card ${id} on the sheet.`);
  const summary = ({ id, title, kind, status, rowCount, updatedAt, by }: DataCard) => ({ id, title, kind, status, rowCount, updatedAt, by });
  const card: Record<string, unknown> | null = selected ? summary(selected) : null;
  const result = { card, cards: [] as ReturnType<typeof summary>[], tables: [] as Array<{ name: string; sqlName?: string; rowCount: number }>, truncated: false, omitted: [] as string[] };
  const fits = () => Buffer.byteLength(JSON.stringify(result)) <= DATA_LIMITS.describeBytesMax;
  if (selected && card) {
    // Never hand the model partial SQL/specs that it could accidentally save over the original.
    for (const field of ["sql", selected.chart ? "chart" : "vegaLite"] as const) {
      if (selected[field] === undefined) continue;
      card[field] = selected[field];
      if (!fits()) { delete card[field]; result.omitted.push(field); result.truncated = true; }
    }
  }
  for (const entry of cards) {
    result.cards.push(summary(entry));
    if (!fits()) { result.cards.pop(); result.truncated = true; break; }
  }
  for (const { name, sqlName, rowCount } of await ctx.database.listTables()) {
    result.tables.push({ name, ...(sqlName ? { sqlName } : {}), rowCount });
    if (!fits()) { result.tables.pop(); result.truncated = true; break; }
  }
  return result;
}

export interface SqlInput { sql: string; limit?: number; name?: string }
export interface SqlOutput {
  table: string | null;
  columns: DataColumn[];
  rowCount: number;
  rows: RunResult["rows"];
  truncated: boolean;
  elapsedMs: number;
}

export async function runSql(ctx: DataContext, input: SqlInput): Promise<SqlOutput> {
  const started = Date.now();
  const limit = Math.min(Math.max(1, Math.trunc(input.limit ?? DATA_LIMITS.sqlRowsDefault)), DATA_LIMITS.sqlRowsMax);
  const kind = gateSql(input.sql, { allowCreate: true });
  if (kind.kind === "create") {
    await ctx.database.run(input.sql, runOptions(ctx));
    const described = await ctx.database.describe(kind.target, runOptions(ctx));
    const bounded = boundColumns(described.columns, DATA_LIMITS.describeBytesMax);
    return { table: kind.target, columns: bounded.columns, rowCount: described.rowCount, rows: [], truncated: bounded.truncated, elapsedMs: Date.now() - started };
  }
  if (!kind.materialisable) {
    const result = await ctx.database.run(input.sql, runOptions(ctx, { maxRows: limit + 1 }));
    const bounded = boundRows(result.rows, limit, DATA_LIMITS.sqlBytesMax);
    return { table: null, columns: result.columns, rowCount: result.rowCount, rows: bounded.rows, truncated: bounded.truncated || result.truncated, elapsedMs: Date.now() - started };
  }
  const name = input.name ? tableNameFrom(input.name) : ctx.sheet.nextResultName();
  if (input.name && ctx.sheet.cards().some((card) => card.result === name || (!card.result && card.status === "running" && card.id === name))) {
    throw fail("invalid_input", `Result name "${name}" belongs to a saved card.`, { hint: "Choose another result name, or update the card with data_show and its id." });
  }
  const materialised = await ctx.database.materialise(input.sql, name, runOptions(ctx));
  const page = await ctx.database.run(`SELECT * FROM ${materialised.table} LIMIT ${limit + 1}`, runOptions(ctx, { maxRows: limit + 1 }));
  const bounded = boundRows(page.rows, limit, DATA_LIMITS.sqlBytesMax);
  return {
    table: materialised.table,
    columns: materialised.columns,
    rowCount: materialised.rowCount,
    rows: bounded.rows,
    truncated: bounded.truncated || materialised.rowCount > bounded.rows.length,
    elapsedMs: Date.now() - started,
  };
}

export interface ShowInput {
  id?: string;
  title?: string;
  sql?: string;
  table?: string;
  kind?: "table" | "chart";
  chart?: OmbChartSpec;
  vegaLite?: Record<string, unknown>;
  limit?: number;
  live?: boolean;
}
export interface ShowOutput {
  id: string;
  sheet: Array<{ id: string; title: string; kind: DataCard["kind"] }>;
  rowCount: number;
  truncated?: boolean;
  reduction?: DataReduction;
  warnings: string[];
  elapsedMs: number;
}

const OUTPUT_TOO_LARGE_HINT = "Aggregate or filter in SQL (GROUP BY, date_trunc, LIMIT) so the chart draws fewer marks.";
const cardRuns = new WeakMap<DataSheetStore, Map<string, { controller: AbortController; previous?: DataCard }>>();

export function cancelCardRun(sheet: DataSheetStore, id: string): void {
  cardRuns.get(sheet)?.get(id)?.controller.abort();
}

export async function showCard(context: DataContext, input: ShowInput, onCardReady?: (card: DataCard) => void): Promise<ShowOutput> {
  const started = Date.now();
  const controller = new AbortController();
  const ctx = { ...context, signal: AbortSignal.any([context.signal, controller.signal]) };
  ctx.signal.throwIfAborted();
  const runs = cardRuns.get(ctx.sheet) ?? new Map<string, { controller: AbortController; previous?: DataCard }>();
  cardRuns.set(ctx.sheet, runs);
  let card = input.id ? ctx.sheet.card(input.id) : undefined;
  if (input.id && !card) throw fail("card_not_found", `No card ${input.id} on the sheet.`);
  const kind = input.kind ?? card?.kind;
  const chart = input.chart ?? (kind === "chart" && !input.vegaLite ? card?.chart : undefined);
  const vegaLite = input.vegaLite ?? (kind === "chart" && !chart ? card?.vegaLite : undefined);
  input = { ...input, chart, vegaLite, live: input.live || Boolean(card?.result && ctx.by === "bot") };
  if (input.live && card?.status === "running" && !card.result) throw fail("invalid_input", "Wait for this card's first result before editing its SQL.");
  const claim = (id: string) => {
    const previous = runs.get(id);
    previous?.controller.abort();
    runs.set(id, { controller, previous: previous?.previous ?? card });
  };
  if (card) claim(card.id);
  if (input.live && card?.status === "running") {
    const previous = runs.get(card.id)?.previous;
    card = ctx.sheet.updateCard(card.id, { status: previous?.status === "failed" ? "failed" : "ready", error: previous?.error, by: previous?.by ?? card.by });
  }
  const current = () => card !== undefined && runs.get(card.id)?.controller === controller && ctx.sheet.card(card.id) !== undefined;
  const assertCurrent = () => {
    ctx.signal.throwIfAborted();
    if (!current()) throw fail("cancelled", "A newer edit replaced this query.");
  };
  let resultName: string | undefined;
  let committed = false;
  let cardSql = input.sql;
  const warnings: string[] = [];
  try {
    if (kind !== "table" && kind !== "chart") throw fail("invalid_input", "A new result needs kind \"table\" or \"chart\".");
    if (input.live && !input.id) throw fail("invalid_input", "A live edit needs an existing card.");
    if (Boolean(input.sql) === Boolean(input.table)) throw fail("invalid_input", "Give exactly one of sql or table.");
    if (kind === "chart" && Boolean(input.chart) === Boolean(input.vegaLite)) throw fail("invalid_input", "A chart card takes chart (the small spec) or vegaLite, not both and not neither.");
    if (kind === "table" && (input.chart || input.vegaLite)) throw fail("invalid_input", "A table card takes no chart spec; use kind \"chart\".");
    let from: string;
    if (input.sql) {
      const kind = gateSql(input.sql);
      if (kind.kind !== "read" || !kind.materialisable) throw fail("invalid_input", "A card shows a SELECT's result.", { sql: input.sql });
      from = queryRelation(input.sql);
    } else {
      from = await ctx.database.resolveTable(input.table!, ctx.connection);
      cardSql = `SELECT * FROM ${from}`;
    }
    ctx.signal.throwIfAborted();
    const title = input.title ?? card?.title ?? (input.table ? input.table : input.chart ? `${input.chart.type} of ${input.chart.y ?? "count"} by ${input.chart.x}` : kind === "chart" ? "Chart" : "Query");
    if (card) {
      if (!input.live) ctx.sheet.updateCard(card.id, { status: "running", error: undefined, by: ctx.by });
    } else {
      card = await ctx.sheet.addCard({ kind, title, sql: cardSql, chart: input.chart, by: ctx.by });
      claim(card.id);
    }
    assertCurrent();
    // A query never overwrites the displayed table before its validation and ownership checks finish.
    resultName = input.id ? `${card.id}_${randomUUID().replaceAll("-", "")}` : card.id;
    let patch: Partial<DataCard>;
    if (kind === "table") {
      const limit = Math.min(Math.max(1, Math.trunc(input.limit ?? DATA_LIMITS.showTableRowsMax)), DATA_LIMITS.showTableRowsMax);
      let materialised = await ctx.database.materialise(`SELECT * FROM ${from} LIMIT ${limit + 1}`, resultName, runOptions(ctx));
      const truncated = materialised.rowCount > limit;
      if (truncated) {
        // DuckDB's rowid preserves the selected prefix; aliases keep a source column named rowid from shadowing it.
        const aliases = materialised.columns.map((_, index) => `omb_col_${index}`);
        const columns = materialised.columns.map((column, index) => `${aliases[index]} AS ${quoteIdent(column.name)}`);
        materialised = await ctx.database.materialise(
          `SELECT ${columns.join(", ")} FROM ${materialised.table} AS omb_limited(${aliases.join(", ")}) ORDER BY omb_limited.rowid LIMIT ${limit}`,
          resultName, runOptions(ctx),
        );
        warnings.push(`The card keeps the first ${limit.toLocaleString("en-US")} rows.`);
      }
      patch = { result: resultName, columns: materialised.columns, rowCount: materialised.rowCount, truncated, chart: undefined, vegaLite: undefined, reduction: undefined };
    } else if (input.chart) {
      const probe = await ctx.database.run(`SELECT * FROM ${from} LIMIT 0`, runOptions(ctx, { maxRows: 0 }));
      const compiled = ctx.compileChart(input.chart, probe.columns, from);
      const materialised = await ctx.database.materialise(compiled.sql, resultName, runOptions(ctx));
      if (materialised.rowCount > DATA_LIMITS.chartMaxMarks) {
        throw fail("output_too_large", `The chart would draw ${materialised.rowCount.toLocaleString("en-US")} marks; the limit is ${DATA_LIMITS.chartMaxMarks.toLocaleString("en-US")}.`, { sql: compiled.sql, hint: OUTPUT_TOO_LARGE_HINT });
      }
      const counted = await ctx.database.run(`SELECT count(*) FROM ${from}`, runOptions(ctx, { maxRows: 1 }));
      const inputRows = Number(counted.rows[0]?.[0] ?? 0);
      const method = inputRows === materialised.rowCount ? "none" : compiled.reduction.method;
      const reduction: DataReduction = { ...compiled.reduction, method, inputRows, outputRows: materialised.rowCount };
      patch = { result: resultName, columns: materialised.columns, rowCount: materialised.rowCount, truncated: false, chart: input.chart, vegaLite: compiled.vegaLite, reduction };
    } else {
      const vegaLite = await ctx.validateVegaLite(input.vegaLite);
      const limit = Math.min(Math.max(1, Math.trunc(input.limit ?? DATA_LIMITS.chartMaxMarks)), DATA_LIMITS.chartMaxMarks);
      const materialised = await ctx.database.materialise(`SELECT * FROM ${from} LIMIT ${limit + 1}`, resultName, runOptions(ctx));
      if (materialised.rowCount > limit) {
        throw fail("output_too_large", `The chart would bind more than ${limit.toLocaleString("en-US")} rows.`, { sql: cardSql, hint: OUTPUT_TOO_LARGE_HINT });
      }
      const counted = await ctx.database.run(`SELECT count(*) FROM ${from}`, runOptions(ctx, { maxRows: 1 }));
      const reduction: DataReduction = { method: "none", inputRows: Number(counted.rows[0]?.[0] ?? 0), outputRows: materialised.rowCount };
      patch = { result: resultName, columns: materialised.columns, rowCount: materialised.rowCount, truncated: false, chart: undefined, vegaLite, reduction };
    }
    assertCurrent();
    const previousResult = ctx.sheet.card(card.id)?.result;
    const ready = ctx.sheet.updateCard(card.id, { ...patch, kind, title: input.title ?? ctx.sheet.card(card.id)?.title ?? title, sql: cardSql, by: ctx.by, status: "ready", error: undefined, elapsedMs: Date.now() - started })!;
    committed = true;
    onCardReady?.(ready);
    // On the caller's own connection: the bot's lane may be mid-query.
    if (previousResult && previousResult !== resultName) await ctx.database.dropResult(previousResult, ctx.connection).catch(() => undefined);
    return {
      id: ready.id,
      sheet: ctx.sheet.outline(),
      rowCount: ready.rowCount ?? 0,
      ...(ready.truncated ? { truncated: true } : {}),
      ...(ready.reduction ? { reduction: ready.reduction } : {}),
      warnings,
      elapsedMs: Date.now() - started,
    };
  } catch (error) {
    const dataError = toDataError(error, cardSql, ctx.signal);
    if (card && current() && !input.live) ctx.sheet.updateCard(card.id, { status: "failed", error: dataError, elapsedMs: Date.now() - started });
    throw new DataFailure(dataError);
  } finally {
    if (card && runs.get(card.id)?.controller === controller) runs.delete(card.id);
    if (resultName && !committed) await ctx.database.dropResult(resultName, ctx.connection).catch(() => undefined);
  }
}

export interface ExportInput { id?: string; table?: string; sql?: string; format: DataExportFormat; path?: string; theme?: "light" | "dark"; width?: number; scale?: number }
export interface ExportOutput { path: string; bytes: number; rowCount?: number }

const same = (a: string, b: string) => (process.platform === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b);
const isUnder = (child: string, root: string) => same(child, root) || (process.platform === "win32" ? child.toLowerCase().startsWith(`${root.toLowerCase()}${sep}`) : child.startsWith(`${root}${sep}`));

/** Resolves symlinks, so a link inside an allowed folder cannot lead the file out of it. */
function realIntent(path: string): string {
  let dir = path;
  const rest: string[] = [];
  while (!existsSync(dir)) {
    const parent = dirname(dir);
    if (parent === dir) return path;
    rest.unshift(basename(dir));
    dir = parent;
  }
  return join(realpathSync.native(dir), ...rest);
}

const pendingExportPaths = new Set<string>();
function exportPathKey(path: string): string {
  const real = realIntent(path);
  return process.platform === "win32" ? real.toLowerCase() : real;
}

/** Confined to `roots`: throws invalid_input for a path outside every root. */
export function resolveExportPath(roots: string[], requested: string | undefined, stem: string, ext: string): string {
  const allowed = roots.filter((root) => root && isAbsolute(root)).map((root) => resolve(root));
  if (!allowed.length) throw fail("invalid_input", "There is no folder to export into on this computer.");
  let target: string;
  if (!requested) {
    target = join(allowed[0]!, `${tableNameFrom(stem)}.${ext}`);
  } else {
    const expanded = requested.startsWith("~/") || requested === "~" ? join(homedir(), requested.slice(1)) : requested;
    target = resolve(isAbsolute(expanded) ? expanded : join(allowed[0]!, expanded));
    if (existsSync(target) && statSync(target).isDirectory()) target = join(target, `${tableNameFrom(stem)}.${ext}`);
    else if (!extname(target)) target = `${target}.${ext}`;
  }
  const intent = realIntent(target);
  if (!allowed.some((root) => isUnder(intent, realIntent(root)))) {
    throw fail("invalid_input", `${requested ?? target} is outside the folders an export may use.`, { hint: `Export into ${allowed.join(" or ")}.` });
  }
  let unique = target;
  for (let n = 2; existsSync(unique) || pendingExportPaths.has(exportPathKey(unique)); n++) unique = join(dirname(target), `${basename(target, extname(target))}-${n}${extname(target)}`);
  mkdirSync(dirname(unique), { recursive: true });
  return unique;
}

async function atExportPath(ctx: DataContext, input: ExportInput, stem: string, write: (path: string) => Promise<ExportOutput>): Promise<ExportOutput> {
  const path = resolveExportPath(ctx.exportRoots(), input.path, stem, input.format);
  const key = exportPathKey(path);
  // Rendering and COPY both await before creating the file; another export must
  // not choose the same destination in that interval, even through a symlink.
  pendingExportPaths.add(key);
  try {
    return await write(path);
  } finally {
    pendingExportPaths.delete(key);
  }
}

async function chartRows(ctx: DataContext, card: DataCard): Promise<RunResult> {
  if (card.kind !== "chart" || !card.vegaLite || !card.result) throw fail("invalid_input", `${card.id} is not a rendered chart card.`, { hint: "png and svg export a chart card; export data as csv, parquet or xlsx." });
  return ctx.database.run(`SELECT * FROM ${resultRelation(card.result)} LIMIT ${DATA_LIMITS.chartMaxMarks}`, runOptions(ctx, { maxRows: DATA_LIMITS.chartMaxMarks }));
}

export async function renderCard(ctx: DataContext, card: DataCard, format: "png" | "svg", options: { theme?: "light" | "dark"; width?: number; scale?: number } = {}): Promise<string | Buffer> {
  const rows = await chartRows(ctx, card);
  const theme = options.theme ?? "light";
  return format === "svg"
    ? ctx.renderer.svg(card.vegaLite!, rows.rows, rows.columns, { theme, width: options.width })
    : ctx.renderer.png(card.vegaLite!, rows.rows, rows.columns, { theme, width: options.width, scale: options.scale });
}

export async function exportData(ctx: DataContext, input: ExportInput): Promise<ExportOutput> {
  const given = [input.id, input.table, input.sql].filter(Boolean).length;
  if (given !== 1) throw fail("invalid_input", "Give exactly one of id, table or sql.");
  const card = input.id ? ctx.sheet.card(input.id) : undefined;
  if (input.id && !card) throw fail("card_not_found", `No card ${input.id} on the sheet.`);
  if (input.format === "png" || input.format === "svg") {
    if (!card) throw fail("invalid_input", "png and svg render a chart card: pass its id.");
    const format = input.format;
    return atExportPath(ctx, input, card.title, async (path) => {
      const image = await renderCard(ctx, card, format, { theme: input.theme, width: input.width, scale: input.scale });
      writeFileSync(path, image);
      return { path, bytes: statSync(path).size };
    });
  }
  let relation: string;
  let stem: string;
  if (card) {
    if (card.result) relation = resultRelation(card.result);
    else if (card.sql) relation = queryRelation(card.sql);
    else throw fail("invalid_input", `${card.id} has no data to export.`);
    stem = card.title;
  } else if (input.table) {
    relation = await ctx.database.resolveTable(input.table, ctx.connection);
    stem = input.table;
  } else {
    const kind = gateSql(input.sql!);
    if (kind.kind !== "read" || !kind.materialisable) throw fail("invalid_input", "Export takes a SELECT.", { sql: input.sql });
    relation = queryRelation(input.sql!);
    stem = "query";
  }
  const format = input.format === "csv" ? "FORMAT csv, HEADER true" : input.format === "xlsx" ? "FORMAT xlsx, HEADER true" : "FORMAT parquet";
  return atExportPath(ctx, input, stem, async (path) => {
    const copied = await ctx.database.run(`COPY (SELECT * FROM ${relation}) TO ${quoteLiteral(path)} (${format})`, runOptions(ctx, { maxRows: 1, extensions: input.format === "xlsx" ? ["excel"] : [] }));
    const count = Number(copied.rows[0]?.[0]);
    return { path, bytes: statSync(path).size, ...(Number.isFinite(count) ? { rowCount: count } : {}) };
  });
}

export type DataToolResult = {
  content: Array<{ type: "text"; text: string }>;
  structuredContent?: Record<string, unknown>;
  isError?: boolean;
};

export function dataErrorResult(error: DataError): DataToolResult {
  const text = `${error.code}: ${error.message}${error.line ? ` (line ${error.line})` : ""}${error.hint ? ` Hint: ${error.hint}` : ""}${error.candidates?.length ? ` Did you mean: ${error.candidates.join(", ")}?` : ""}`;
  return { isError: true, content: [{ type: "text", text }], structuredContent: { ...error } };
}

const ok = (structured: Record<string, unknown>): DataToolResult =>
  ({ content: [{ type: "text", text: JSON.stringify(structured) }], structuredContent: structured });

export async function runDataTool(ctx: DataContext, name: string, args: Record<string, unknown>, onCardReady?: (card: DataCard) => void): Promise<DataToolResult> {
  const problem = dataToolCallProblem(name, args);
  if (problem) return dataErrorResult({ code: "invalid_input", message: problem });
  try {
    ctx.signal.throwIfAborted();
    switch (name) {
      case "data_load": return ok({ ...(await loadData(ctx, args as unknown as LoadInput)) });
      case "data_describe": {
        const { target, id } = args as { target?: string; id?: string };
        if (target && id) throw fail("invalid_input", "Give target or id, not both.");
        return ok(target ? { ...(await describeTarget(ctx, target)) } : await describeSavedResult(ctx, id));
      }
      case "data_sql": return ok({ ...(await runSql(ctx, args as unknown as SqlInput)) });
      case "data_show": return ok({ ...(await showCard(ctx, args as unknown as ShowInput, onCardReady)) });
      case "data_export": return ok({ ...(await exportData(ctx, args as unknown as ExportInput)) });
      default: return dataErrorResult({ code: "invalid_input", message: "Unknown Data tool." });
    }
  } catch (error) {
    return dataErrorResult(toDataError(error, typeof args.sql === "string" ? args.sql : undefined, ctx.signal));
  }
}
