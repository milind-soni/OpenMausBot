import { randomUUID } from "node:crypto";

export type CredentialType = "litellm";

export type ResolvedCredential = {
  credentialType: CredentialType;
  secret: string;
  baseUrl: string;
  keyId: string;
  updatedAt: number;
};

export type CredentialVaultErrorCode =
  | "invalid_request"
  | "unsupported_credential_type"
  | "credential_type_denied"
  | "identity_collision"
  | "identity_not_found"
  | "principal_inactive"
  | "key_not_found"
  | "internal_error"
  | "service_authentication_invalid"
  | "malformed_response"
  | "timeout"
  | "service_unavailable"
  | "request_failed";

export class CredentialVaultError extends Error {
  override readonly name = "CredentialVaultError";
  readonly code: CredentialVaultErrorCode;
  readonly status?: number;

  constructor(code: CredentialVaultErrorCode, message: string, status?: number) {
    super(message);
    this.code = code;
    this.status = status;
  }

  get retryable(): boolean {
    return this.code === "timeout" || this.code === "service_unavailable";
  }
}

export type CredentialVaultAuthentication = {
  serviceToken(): string | Promise<string>;
  tenantId(): string | Promise<string>;
  objectId(): string | Promise<string>;
};

export type CredentialVaultClientOptions = {
  endpoint: string;
  authentication: CredentialVaultAuthentication;
  timeoutMs?: number;
  fetch?: typeof fetch;
};

export interface CredentialVaultClient {
  resolve(credentialType: CredentialType): Promise<ResolvedCredential>;
}

const RESOLVER_PATH = "/internal/v1/credentials/resolve";
const DEFAULT_TIMEOUT_MS = 5_000;

const ERROR_MESSAGES: Record<CredentialVaultErrorCode, string> = {
  invalid_request: "The credential resolution request is invalid.",
  unsupported_credential_type: "The credential type is not supported.",
  credential_type_denied: "The client is not authorized for this credential type.",
  identity_collision: "The asserted identity has conflicting principal bindings.",
  identity_not_found: "The asserted identity is not registered.",
  principal_inactive: "The mapped principal is inactive.",
  key_not_found: "The LiteLLM key was not found.",
  internal_error: "The credential vault could not resolve the credential.",
  service_authentication_invalid: "Credential vault service authentication failed.",
  malformed_response: "The credential vault returned a malformed response.",
  timeout: "The credential vault request timed out.",
  service_unavailable: "The credential vault is unavailable.",
  request_failed: "The credential vault request failed.",
};

function failure(code: CredentialVaultErrorCode, status?: number): CredentialVaultError {
  return new CredentialVaultError(code, ERROR_MESSAGES[code], status);
}

function endpoint(value: string): string {
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    throw failure("invalid_request");
  }
  if (parsed.protocol !== "http:" || parsed.pathname !== RESOLVER_PATH
    || parsed.search || parsed.hash || parsed.username || parsed.password) {
    throw failure("invalid_request");
  }
  return parsed.toString();
}

function requiredString(value: string): string {
  if (!value.trim()) throw failure("invalid_request");
  return value;
}

function identityPart(value: string): string {
  if (!value.trim() || value.length > 200) throw failure("invalid_request");
  return value;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function errorCode(payload: unknown): string | undefined {
  if (!isRecord(payload) || !isRecord(payload.error)) return undefined;
  return typeof payload.error.code === "string" ? payload.error.code : undefined;
}

function responseError(status: number, payload: unknown): CredentialVaultError {
  const code = errorCode(payload);
  if (status === 401) return failure("service_authentication_invalid", status);
  if (status === 400 && (code === "invalid_request" || code === "unsupported_credential_type")) return failure(code, status);
  if (status === 403 && (code === "credential_type_denied" || code === "principal_inactive")) return failure(code, status);
  if (status === 404 && (code === "identity_not_found" || code === "key_not_found")) return failure(code, status);
  if (status === 409 && code === "identity_collision") return failure(code, status);
  if (status === 500 && code === "internal_error") return failure(code, status);
  if (status === 503) return failure("service_unavailable", status);
  return failure("request_failed", status);
}

function resolvedCredential(payload: unknown, requestedType: CredentialType): ResolvedCredential {
  if (!isRecord(payload) || Object.keys(payload).length !== 5
    || payload.credentialType !== requestedType || typeof payload.secret !== "string" || !payload.secret
    || typeof payload.baseUrl !== "string" || !payload.baseUrl
    || typeof payload.keyId !== "string" || !payload.keyId
    || typeof payload.updatedAt !== "number" || !Number.isInteger(payload.updatedAt)) {
    throw failure("malformed_response");
  }
  return {
    credentialType: requestedType,
    secret: payload.secret,
    baseUrl: payload.baseUrl,
    keyId: payload.keyId,
    updatedAt: payload.updatedAt,
  };
}

async function responseJson(response: Response): Promise<unknown> {
  try {
    return await response.json();
  } catch (error) {
    if (error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError")) throw error;
    return undefined;
  }
}

export function createCredentialVaultClient(options: CredentialVaultClientOptions): CredentialVaultClient {
  const url = endpoint(options.endpoint);
  const fetchImpl = options.fetch ?? globalThis.fetch;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) throw failure("invalid_request");

  return {
    async resolve(credentialType) {
      requiredString(credentialType);
      try {
        const [serviceToken, tenantId, objectId] = await Promise.all([
          options.authentication.serviceToken(),
          options.authentication.tenantId(),
          options.authentication.objectId(),
        ]);
        const response = await fetchImpl(url, {
          method: "POST",
          headers: {
            accept: "application/json",
            "content-type": "application/json",
            authorization: `Bearer ${requiredString(serviceToken)}`,
          },
          body: JSON.stringify({
            requestId: randomUUID(),
            credentialType,
            tenantId: identityPart(tenantId),
            objectId: identityPart(objectId),
          }),
          cache: "no-store",
          redirect: "error",
          signal: AbortSignal.timeout(timeoutMs),
        });
        const payload = await responseJson(response);
        if (!response.ok) throw responseError(response.status, payload);
        if (payload === undefined) throw failure("malformed_response");
        return resolvedCredential(payload, credentialType);
      } catch (error) {
        if (error instanceof CredentialVaultError) throw error;
        if (error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError")) {
          throw failure("timeout");
        }
        throw failure("service_unavailable");
      }
    },
  };
}
