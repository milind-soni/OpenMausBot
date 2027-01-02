export interface EdgeAddress { port: number; host?: string; localAddress?: string }
export interface VisitAnswer { status: number; headers: Record<string, string | string[] | undefined>; text: string; json: any; upgraded: boolean }
export function startRewritingProxy(options: { host: string; port: number; localAddress?: string; rewrittenHost?: string; namesClient?: boolean }): Promise<{ port: number; close(): Promise<unknown> }>;
export function visit(at: EdgeAddress, method: string, path: string, options?: { headers?: Record<string, string>; body?: string | Buffer; until?: RegExp }): Promise<VisitAnswer>;
export function signedPairing(secret: string): { body: string; headers: Record<string, string> };
export function wrongPairing(at: EdgeAddress, headers?: Record<string, string>): Promise<number>;
export function visitThroughProxy(options: { port: number; name: string; secret: string }): Promise<string[]>;
