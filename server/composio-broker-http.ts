import { responseError } from "./composio-project.ts";
import { brokerAccess, type BrokerAccess } from "./composio-broker-access.ts";
import { freshConnectionHeaders, retryTransientResponse } from "./transient-retry.ts";

export async function brokerRequest(path: string, init?: RequestInit, broker: BrokerAccess | null = brokerAccess()): Promise<Response> {
  if (!broker) throw new Error("The connected-apps service is unavailable");
  const headers = freshConnectionHeaders(init?.headers);
  headers.set("authorization", `Bearer ${broker.token}`);
  if (init?.body) headers.set("content-type", "application/json");
  return fetch(`${broker.url}${path}`, {
    ...init,
    headers,
    redirect: "error",
    signal: init?.signal ?? AbortSignal.timeout(30_000),
  });
}

export async function brokerRead(path: string, broker: BrokerAccess | null = brokerAccess()): Promise<Response> {
  const outcome = await retryTransientResponse(() => brokerRequest(path, undefined, broker), { attempts: 3, delayMs: 100 });
  if ("error" in outcome) throw outcome.error;
  return outcome.response;
}

export async function throwBrokerError(res: Response, fallback: string): Promise<never> {
  const status = res.status >= 400 && res.status < 500 ? res.status : 502;
  throw Object.assign(new Error(await responseError(res, fallback)), { status });
}
