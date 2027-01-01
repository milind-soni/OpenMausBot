type Item = { key: string; kind: string; label: string; id?: string; bot?: string; parts: Record<string, string> };
type Reply = { status: number; ok: boolean; body: any };
export function summary(items: object[], extra?: object): object;
export function bot(id: string, parts: Record<string, string>): Item;
export function json(value: unknown, status?: number): Response;
export function reply(status: number, body: object): Reply;
export function sides(options?: {
  here?: Item[]; there?: Item[]; bots?: Record<string, object>;
  onCall?(method: string, route: string, body: unknown, cloud: Map<string, Item>): Reply | Promise<Reply> | null;
}): { calls: string[]; cloud: Map<string, Item>; deps: any };
