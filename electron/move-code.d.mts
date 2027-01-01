export interface CodeAnswer { ok: boolean; status: number; body: any }
type Call = (method: string, route: string, body?: unknown, options?: { timeoutMs?: number }) => Promise<CodeAnswer>;
export interface CodeSource { call: Call; fetch(route: string, init?: RequestInit): Promise<Response> }
export interface CodeTarget { call: Call; upload(route: string, bytes: Uint8Array, type: string): Promise<CodeAnswer> }
export interface CodeLook { goes: boolean; why?: string; params?: Record<string, string>; history?: string; unchecked?: boolean }
export type CodePlaced = { how: string; folder: string; left?: string; partly?: true };
export interface CodeStuck { why: string; params: Record<string, string> }

export function takesCode(described: unknown): boolean;
export function codeLine(look: { goes: boolean; why?: string; params?: unknown }, names: { folder: string; from: string | null; place: string | null }, t?: (key: string, params?: Record<string, string | number>) => string): string;
export function codeLines(look: CodeLook, names: { folder: string; from: string | null; place: string | null }, t?: (key: string, params?: Record<string, string | number>) => string): string[];
export function codeSaid(look: CodeLook, names: { folder: string; from: string | null; place: string | null }, cwd?: string | null): string[];
export function folderOf(said: unknown): string | undefined;
export function codeFresh(now: { lines: string[]; said: string[]; folder: string }, agreed: readonly string[], room?: number): string[];
export function stuckCode(project: unknown): CodeStuck | null;
export function lookAtCode(input: { botId: string; source: Pick<CodeSource, "call">; there: unknown; until?: number; moving?: boolean; sleep?(ms: number): Promise<void> }): Promise<CodeLook | null>;
export function lookUntil(): number;
export function codeThere(botId: string, target: Pick<CodeTarget, "call">): Promise<unknown>;
export function codeForCloud(input: { bots: Array<{ id: string; folder: string | null; cwd?: string | null }>; source: Pick<CodeSource, "call">; described: unknown; name: string; stuck?(id: string): CodeStuck | null; there?(id: string): unknown; moving?: boolean; t?(key: string, params?: Record<string, string | number>): string }): Promise<{ goes: Record<string, { folder: string; said: string[] }>; lines: string[]; said: string[] }>;
export function createCodeCarrier(deps: { botId: string; id: string; source(): Promise<CodeSource>; target(): Promise<CodeTarget>; refuse(look: { why: string; params: Record<string, string>; folder?: string; now?: undefined } | { now: string[]; why?: undefined; params?: undefined }): Error; called?(folder: string): string | null; t?(key: string, params?: Record<string, string | number>): string; kept: { read(): any; write(change: Record<string, unknown>): void }; sleep?(ms: number): Promise<void>; log?(line: string): void }): {
  prepare(): Promise<void>;
  carry(): Promise<void>;
  ready(): Promise<void>;
  place(): Promise<CodePlaced>;
  drop(ends?: Array<() => Promise<Pick<CodeSource, "call">>>): Promise<void>;
};
