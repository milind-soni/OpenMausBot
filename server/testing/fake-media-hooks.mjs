// Loaded with --import in isolated fixtures when OMB_TEST_FAKE_MEDIA=1: the image and clip providers' addresses (Gemini, OpenAI,
// ChatGPT's Codex images, OpenRouter's images and clips) are answered in this process, so a fixture's keys never leave it and nothing is paid for. Every other address is
// fetched as usual. OMB_TEST_FAKE_MEDIA_DELAY_MS holds each image answer that long, so a check can see it being made and stop it.
// Each answered request is written, without its headers, to <data dir>/fake-media-requests.jsonl.
import { appendFileSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { crc32, deflateSync } from 'node:zlib';

const dataDir = process.env.OMB_DATA_DIR;
if (!dataDir || dataDir !== process.env.HOME || process.env.OMB_TEST_FAKE_MEDIA !== '1') {
  throw new Error('Fake media providers require an explicitly isolated fixture');
}
const delayMs = Number(process.env.OMB_TEST_FAKE_MEDIA_DELAY_MS) || 0;
const log = join(dataDir, 'fake-media-requests.jsonl');
const catalog = readFileSync(new URL('./openrouter-video-catalog.json', import.meta.url), 'utf8');
const HOSTS = new Set(['generativelanguage.googleapis.com', 'api.openai.com', 'chatgpt.com', 'openrouter.ai']);

function chunk(type, data) {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type, 'latin1'), data]);
  const sum = Buffer.alloc(4);
  sum.writeUInt32BE(crc32(body));
  return Buffer.concat([length, body, sum]);
}

/** A dusk sky over two hills with a low sun, as an RGB PNG of this size. */
function picture(width, height) {
  const rows = Buffer.alloc((width * 3 + 1) * height);
  for (let y = 0; y < height; y += 1) {
    const at = y * (width * 3 + 1);
    for (let x = 0; x < width; x += 1) {
      const t = y / height, sun = Math.hypot(x - width * 0.62, y - height * 0.58) / (Math.min(width, height) * 0.13);
      const hill = y > height * (0.7 + 0.08 * Math.sin(x / width * Math.PI * 2.2)), far = y > height * (0.64 + 0.05 * Math.cos(x / width * Math.PI * 3.1));
      let rgb = [30 + 200 * t, 40 + 90 * t, 110 - 30 * t];
      if (sun < 1) rgb = [255, 214 - 40 * sun, 150 - 60 * sun];
      if (far) rgb = [70, 52, 92];
      if (hill) rgb = [34, 30, 58];
      rows.set(rgb.map((value) => Math.max(0, Math.min(255, Math.round(value)))), at + 1 + x * 3);
    }
  }
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header.set([8, 2, 0, 0, 0], 8);
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', header), chunk('IDAT', deflateSync(rows)), chunk('IEND', Buffer.alloc(0))]).toString('base64');
}

const SIZES = { '1536x1024': [768, 512], '1024x1536': [512, 768], '16:9': [768, 432], '9:16': [432, 768] };
const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const held = (signal) => new Promise((resolve, reject) => {
  if (!delayMs) return resolve();
  const timer = setTimeout(resolve, delayMs);
  signal?.addEventListener('abort', () => { clearTimeout(timer); reject(Object.assign(new Error('aborted'), { name: 'AbortError' })); });
});
let jobs = 0;

async function answer(url, init) {
  const method = init?.method ?? 'GET';
  let body;
  try { body = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined; } catch {}
  appendFileSync(log, `${JSON.stringify({ method, host: url.hostname, path: url.pathname, ...(body ? { body: { ...body, ...(body.frame_images ? { frame_images: body.frame_images.length } : {}) } } : {}), ...(init?.body instanceof FormData ? { form: [...init.body.keys()] } : {}) })}\n`);
  if (url.hostname === 'openrouter.ai') {
    if (url.pathname === '/api/v1/videos/models') return new Response(catalog, { headers: { 'content-type': 'application/json' } });
    if (url.pathname === '/api/v1/key') return json({ data: { is_free_tier: false } });
    if (method === 'POST' && url.pathname === '/api/v1/videos') {
      jobs += 1;
      return json({ id: `job-${jobs}`, polling_url: `https://openrouter.ai/api/v1/videos/job-${jobs}`, status: 'pending' }, 202);
    }
    if (url.pathname.endsWith('/content')) return new Response(new Uint8Array(Buffer.from('fake mp4 bytes')), { headers: { 'content-type': 'video/mp4' } });
    if (url.pathname.startsWith('/api/v1/videos/')) {
      await held(init?.signal);
      return json({ status: 'completed', unsigned_urls: [`https://openrouter.ai${url.pathname}/content`], usage: { cost: 0.35 } });
    }
    if (method !== 'POST' || url.pathname !== '/api/v1/images') return json({ data: [] });
  }
  if (method === 'GET') return json({ data: [] });
  await held(init?.signal);
  const [width, height] = SIZES[body?.size ?? body?.aspect_ratio ?? body?.generationConfig?.imageConfig?.aspectRatio ?? ''] ?? [640, 640];
  if (url.pathname.endsWith(':generateContent')) return json({ candidates: [{ content: { parts: [{ inlineData: { data: picture(width, height) } }] } }] });
  return json({ data: [{ b64_json: picture(width, height) }] });
}

const realFetch = globalThis.fetch;
globalThis.fetch = (input, init) => {
  const url = new URL(input instanceof Request ? input.url : String(input));
  return HOSTS.has(url.hostname) ? answer(url, init) : realFetch(input, init);
};
