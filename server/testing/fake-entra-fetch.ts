const port = process.env.OMB_TEST_ENTRA_FETCH_PORT;
const personalPort = process.env.OMB_TEST_PERSONAL_FETCH_PORT;
const originalFetch = globalThis.fetch;

globalThis.fetch = ((input: string | URL | Request, init?: RequestInit): Promise<Response> => {
  const url = new URL(typeof input === "string" || input instanceof URL ? input : input.url);
  if (port && /^\d+$/.test(port) && url.hostname === "login.microsoftonline.com") {
    return originalFetch(`http://127.0.0.1:${port}${url.pathname}${url.search}`, init);
  }
  if (personalPort && /^\d+$/.test(personalPort) && (url.hostname === "wonderwork" || url.hostname === "litellm.litellm.svc.cluster.local")) {
    return originalFetch(`http://127.0.0.1:${personalPort}${url.pathname}${url.search}`, init);
  }
  return originalFetch(input, init);
}) as typeof fetch;
