import { Buffer } from "node:buffer";

export function isValidBase64(s: string): boolean {
  if (s.length === 0) return false;
  if (s.length > 16 * 1024 * 1024) return false;
  return /^[A-Za-z0-9+/]*={0,2}$/.test(s);
}

export const PNG_SIG = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
export const IEND_MARKER = Buffer.from([0, 0, 0, 0, 73, 69, 78, 68, 174, 66, 96, 130]);
export const JPEG_SOI = Buffer.from([0xFF, 0xD8]);
export const JPEG_EOI = Buffer.from([0xFF, 0xD9]);

export function validatePng(data: Buffer): boolean {
  if (data.length < PNG_SIG.length + IEND_MARKER.length) return false;
  if (!data.subarray(0, PNG_SIG.length).equals(PNG_SIG)) return false;
  const iendPos = data.indexOf(IEND_MARKER);
  if (iendPos === -1) return false;
  if (data.length - iendPos > 16) return false;
  return true;
}

export function validateJpeg(data: Buffer): boolean {
  if (data.length < JPEG_SOI.length + JPEG_EOI.length + 2) return false;
  if (!data.subarray(0, JPEG_SOI.length).equals(JPEG_SOI)) return false;
  const eoiPos = data.lastIndexOf(JPEG_EOI);
  if (eoiPos === -1) return false;
  if (data.length - eoiPos > 2) return false;
  return true;
}