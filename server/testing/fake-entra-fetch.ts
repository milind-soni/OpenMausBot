const port = process.env.OMB_TEST_ENTRA_FETCH_PORT;
const originalFetch = globalThis.fetch;

if (port && /^\d+$/.test(port)) {
  globalThis.fetch = ((input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = new URL(typeof input === "string" || input instanceof URL ? input : input.url);
    if (url.hostname !== "login.microsoftonline.com") return originalFetch(input, init);
    const loopback = `http://127.0.0.1:${port}${url.pathname}${url.search}`;
    return originalFetch(loopback, init);
  }) as typeof fetch;
}
