export function jsonError(code: string, message: string): string {
  return JSON.stringify({ error: { code, message } });
}

export function httpStatusFromCode(code: string): number {
  switch (code) {
    case "bad_request": return 400;
    case "unauthorized": return 401;
    case "forbidden": return 403;
    case "not_found": return 404;
    case "method_not_allowed": return 405;
    case "file_too_large": return 413;
    case "uri_too_long": return 414;
    case "too_many_requests": return 429;
    case "upstream_error": return 502;
    case "service_unavailable": return 503;
    default: return 500;
  }
}

export function jsonOk(data: Record<string, unknown>): string {
  return JSON.stringify(data);
}