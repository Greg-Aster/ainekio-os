import { Buffer } from 'node:buffer';

const JPEG_PREFIX = 'data:image/jpeg;base64,';
const MAX_JPEG_BYTES = 256 * 1024;

export function validEnvironmentJpegDataUrl(value: unknown): value is string {
  if (typeof value !== 'string' || !value.startsWith(JPEG_PREFIX)) return false;
  const encoded = value.slice(JPEG_PREFIX.length);
  if (!/^[a-zA-Z0-9+/]*={0,2}$/.test(encoded)) return false;
  const payload = Buffer.from(encoded, 'base64');
  if (payload.length < 6 || payload.length > MAX_JPEG_BYTES) return false;
  if (payload[0] !== 0xff || payload[1] !== 0xd8) return false;
  if (payload.at(-2) !== 0xff || payload.at(-1) !== 0xd9) return false;
  return payload.indexOf(Buffer.from([0xff, 0xda]), 2) > 1;
}
