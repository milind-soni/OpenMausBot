const BASE_MS = 60_000;
const SLOWEST_LINE_BYTES_PER_MS = 32;

/** Settles as `send` does, or fails once a slow line has had the time `bytes` need, even when the transport never answers. */
export async function withUploadDeadline<T>(bytes: number, send: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      const error = new DOMException("Image upload timed out", "TimeoutError");
      reject(error);
      controller.abort(error);
    }, BASE_MS + Math.ceil(bytes / SLOWEST_LINE_BYTES_PER_MS));
  });
  try {
    return await Promise.race([deadline, send(controller.signal)]);
  } finally {
    clearTimeout(timer);
  }
}
