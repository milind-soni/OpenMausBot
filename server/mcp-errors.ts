export type McpHttpFailure = "network" | "status" | "protocol";

export class McpHttpError extends Error {
  readonly kind: McpHttpFailure;
  readonly status: number | undefined;
  readonly wwwAuthenticate: string | undefined;
  readonly responseDetail: string | undefined;
  readonly rpcCode: number | undefined;
  readonly supportedVersions: readonly string[] | undefined;

  constructor(
    kind: McpHttpFailure,
    message: string,
    status?: number,
    wwwAuthenticate?: string,
    responseDetail?: string,
    details: { rpcCode?: number; supportedVersions?: readonly string[] } = {},
  ) {
    super(message);
    this.name = "McpHttpError";
    this.kind = kind;
    this.status = status;
    this.wwwAuthenticate = wwwAuthenticate;
    this.responseDetail = responseDetail;
    this.rpcCode = details.rpcCode;
    this.supportedVersions = details.supportedVersions;
  }
}

export class McpRpcError extends McpHttpError {
  readonly code: number | undefined;
  readonly detail: string;

  constructor(code: number | undefined, detail: string, supportedVersions?: readonly string[]) {
    super("protocol", `MCP error: ${detail}`, undefined, undefined, undefined, {
      ...(code === undefined ? {} : { rpcCode: code }),
      ...(supportedVersions ? { supportedVersions } : {}),
    });
    this.name = "McpRpcError";
    this.code = code;
    this.detail = detail;
  }
}
