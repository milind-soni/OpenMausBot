export type TailscaleState = "ready" | "signed-out" | "not-running" | "needs-approval";

export interface TailscaleStatusJson {
  state: TailscaleState;
  name: string | null;
  addresses: string[];
  https: boolean;
}

export interface TailscaleTailnetInfo {
  name: string | null;
  magicDnsSuffix: string | null;
}

export interface TailscalePeer {
  id: string;
  hostName: string;
  dnsName: string | null;
  tailnet: string | null;
  addresses: string[];
  os: string | null;
  online: boolean;
  active: boolean;
}

export interface TailscaleNetworkJson extends TailscaleStatusJson {
  tailnet: TailscaleTailnetInfo;
  peers: TailscalePeer[];
}

export interface TailscaleProfile {
  id: string;
  tailnet: string;
  account: string;
  active: boolean;
}

export declare const DEFAULT_HTTPS_SERVE_PORTS: readonly [443, 8443, 10000];
export declare const bareAddress: (address: string | undefined | null) => string;
export declare function inTailscaleRange(address: string | undefined | null): boolean;
export declare function isTailnetName(host: string | undefined | null): boolean;
export declare function isNodeName(host: string | undefined | null): boolean;
export declare const isTailnetHost: (host: string | undefined | null) => boolean;
export declare function tailnetSuffix(host: string | undefined | null): string | null;
export declare function sameTailnet(hostOrSuffixA: string | undefined | null, hostOrSuffixB: string | undefined | null): boolean;
export declare function tailscaleEnvironment(env?: NodeJS.ProcessEnv): NodeJS.ProcessEnv;
export declare function tailnetInterfaceAddresses(interfaces: NodeJS.Dict<Array<{ address: string }>>): string[];
export declare const onTailnet: (interfaces: NodeJS.Dict<Array<{ address: string }>>) => boolean;
export declare function readTailscaleStatusJson(stdout: string): TailscaleStatusJson | null;
export declare function readTailscaleNetworkJson(stdout: string): TailscaleNetworkJson | null;
export declare function parseTailscaleProfiles(stdout: string): TailscaleProfile[];
export declare function servePortTaken(stdout: string, port?: number): boolean;
export declare function pickAvailableServePort(stdout: string, ports?: readonly number[]): number | null;
export declare function tailnetOrigin(name: string, port: number, https?: boolean): string;
export declare function tailnetHosts(input: { name: string | null; addresses?: string[]; port: number; allowCustomDomain?: boolean }): Set<string>;
