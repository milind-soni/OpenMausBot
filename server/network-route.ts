// Where the box's gate sends a site a Team Cloud's network connector reaches. Only types and a setter, so the box and
// the helpers bundled with it never load the connector's WebSocket server (a CommonJS package an ESM bundle can't load).
import type { LinkOpened } from "./device-links.ts";

export interface NetworkRoute { name: string; open(target: { host: string; port: number }): Promise<LinkOpened> }
interface NetworkRouter { route(target: { host: string; port: number }): NetworkRoute | null }

let current: NetworkRouter | null = null;
/** The Team Cloud's connectors, for the box's gate; null anywhere else. */
export function setNetworkLinks(links: NetworkRouter | null): void { current = links; }
export const networkRoute = (target: { host: string; port: number }): NetworkRoute | null => current?.route(target) ?? null;
