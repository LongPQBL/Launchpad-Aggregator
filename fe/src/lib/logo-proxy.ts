import { createHash, randomBytes } from 'node:crypto';
import { mkdir, readdir, readFile, rename, stat, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

// Token logos are IPFS images chosen by whoever launched the token: often hundreds of kilobytes, served by slow public gateways (4-6 s each).
// The browser asks this app instead: the image is fetched once (only from the fixed gateways below, so a request can never make the server fetch
// an arbitrary URL), shrunk to a 128 px WebP, kept on disk, and served with a long cache. The gateway sees this server, not the visitor.
const GATEWAYS = ['https://ipfs.filebase.io/ipfs/', 'https://gateway.pinata.cloud/ipfs/'] as const;
// Raster-only allowlist: explicitly rejects SVG (`image/svg+xml`) to eliminate librsvg XML/entity/billion-laughs DoS & SSRF surface.
const ALLOWED_IMAGE_TYPES = new Set(['image/png', 'image/jpeg', 'image/jpg', 'image/webp', 'image/gif', 'image/avif']);
const MAX_INPUT_BYTES = 8 * 1024 * 1024;
const FETCH_TIMEOUT_MS = 15_000;
const SIZE = 128;
const FAILURE_TTL_MS = 60_000;
const MEMORY_ENTRIES = 500;
const MAX_DISK_CACHE_ENTRIES = 2_000;
const MAX_CONCURRENT_LOGO_WORK = 8;
const MAX_FAILURE_ENTRIES = 2_000;
const RATE_WINDOW_MS = 60_000;
const MAX_LOGO_REQUESTS_PER_WINDOW = 600;
const MAX_TRACKED_CLIENTS = 10_000;
const MAX_CLIENT_KEY_LENGTH = 128;
const CID_PATH_PATTERN = /^[A-Za-z0-9]{20,100}(\/[A-Za-z0-9._-]{1,100}){0,2}$/;

export function parseLogoCid(raw: string | null): string | null {
  return raw !== null && CID_PATH_PATTERN.test(raw) && !raw.includes('..') ? raw : null;
}

const memory = new Map<string, Buffer>();
const failures = new Map<string, number>();
const inFlight = new Map<string, Promise<Buffer | null>>();

let activeWork = 0;
const waitQueue: (() => void)[] = [];
async function withLogoSlot<T>(task: () => Promise<T>): Promise<T> {
  while (activeWork >= MAX_CONCURRENT_LOGO_WORK) {
    await new Promise<void>((resolve) => waitQueue.push(resolve));
  }
  activeWork += 1;
  try {
    return await task();
  } finally {
    activeWork -= 1;
    waitQueue.shift()?.();
  }
}

let diskWritesSincePrune = 0;
async function pruneDiskCacheIfNeeded(dir: string): Promise<void> {
  diskWritesSincePrune += 1;
  if (diskWritesSincePrune < 100) return;
  diskWritesSincePrune = 0;
  try {
    const names = (await readdir(dir)).filter((name) => name.endsWith('.webp'));
    if (names.length <= MAX_DISK_CACHE_ENTRIES) return;
    const stats = await Promise.all(names.map(async (name) => {
      const file = path.join(dir, name);
      const info = await stat(file).catch(() => null);
      return info ? { file, mtimeMs: info.mtimeMs } : null;
    }));
    const valid = stats.filter((entry): entry is { file: string; mtimeMs: number } => entry !== null)
      .sort((a, b) => a.mtimeMs - b.mtimeMs);
    const toRemove = valid.slice(0, Math.max(0, valid.length - MAX_DISK_CACHE_ENTRIES));
    await Promise.all(toRemove.map((entry) => unlink(entry.file).catch(() => undefined)));
  } catch { /* best-effort disk hygiene */ }
}

function cacheDir(): string { return process.env.LOGO_CACHE_DIR ?? path.join(tmpdir(), 'launchpad-logos'); }
function cachePath(cid: string): string { return path.join(cacheDir(), `${createHash('sha256').update(cid).digest('hex')}.webp`); }

async function readBoundedBytes(response: Response, maxBytes: number): Promise<Buffer> {
  if (!response.body) {
    const bytes = Buffer.from(await response.arrayBuffer());
    if (bytes.length > maxBytes) throw new Error('too large');
    return bytes;
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => undefined);
        throw new Error('too large');
      }
      chunks.push(value);
    }
    return Buffer.concat(chunks, total);
  } finally {
    reader.releaseLock();
  }
}

async function fetchFromGateways(cid: string, fetchImpl: typeof fetch): Promise<Buffer> {
  const controllers: AbortController[] = [];
  try {
    return await Promise.any(GATEWAYS.map(async (gateway) => {
      const controller = new AbortController();
      controllers.push(controller);
      const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
      try {
        const response = await fetchImpl(gateway + cid, {
          signal: controller.signal,
          redirect: 'error',
          headers: { accept: 'image/webp,image/png,image/jpeg,image/gif,image/avif' },
        });
        const mediaType = (response.headers.get('content-type') ?? '').split(';')[0]!.trim().toLowerCase();
        if (!response.ok || !ALLOWED_IMAGE_TYPES.has(mediaType)) {
          await response.body?.cancel().catch(() => undefined);
          throw new Error('not an allowed raster image');
        }
        const declared = Number(response.headers.get('content-length') ?? 0);
        if (Number.isFinite(declared) && declared > MAX_INPUT_BYTES) {
          await response.body?.cancel().catch(() => undefined);
          throw new Error('too large');
        }
        return await readBoundedBytes(response, MAX_INPUT_BYTES);
      } finally { clearTimeout(timer); }
    }));
  } finally { for (const controller of controllers) controller.abort(); }
}

async function shrink(input: Buffer): Promise<Buffer> {
  const sharp = (await import('sharp')).default;
  return sharp(input, { limitInputPixels: 16_000_000, animated: false }).resize(SIZE, SIZE, { fit: 'cover' }).webp({ quality: 82 }).toBuffer();
}

/** The logo for an IPFS CID (with an optional path) as a small WebP, or null when no gateway has a usable image. */
export async function getLogo(cid: string, fetchImpl: typeof fetch = fetch, now = Date.now()): Promise<Buffer | null> {
  const cached = memory.get(cid);
  if (cached) { memory.delete(cid); memory.set(cid, cached); return cached; }
  const failedAt = failures.get(cid);
  if (failedAt !== undefined && now - failedAt < FAILURE_TTL_MS) return null;
  const pending = inFlight.get(cid);
  if (pending) return pending;
  const work = withLogoSlot(async (): Promise<Buffer | null> => {
    try {
      const target = cachePath(cid);
      const onDisk = await readFile(target).catch(() => null);
      const image = onDisk ?? await shrink(await fetchFromGateways(cid, fetchImpl));
      if (onDisk === null) {
        const dir = cacheDir();
        await mkdir(dir, { recursive: true });
        const tmp = `${target}.${randomBytes(6).toString('hex')}.tmp`;
        await writeFile(tmp, image)
          .then(() => rename(tmp, target))
          .catch(async () => { await unlink(tmp).catch(() => undefined); });
        void pruneDiskCacheIfNeeded(dir);
      }
      memory.set(cid, image);
      if (memory.size > MEMORY_ENTRIES) memory.delete(memory.keys().next().value as string);
      failures.delete(cid);
      return image;
    } catch {
      if (failures.size >= MAX_FAILURE_ENTRIES) {
        for (const [k, failedTime] of failures) if (now - failedTime >= FAILURE_TTL_MS) failures.delete(k);
      }
      while (failures.size >= MAX_FAILURE_ENTRIES) {
        const oldest = failures.keys().next().value;
        if (oldest === undefined) break;
        failures.delete(oldest);
      }
      failures.delete(cid);
      failures.set(cid, now);
      return null;
    } finally { inFlight.delete(cid); }
  });
  inFlight.set(cid, work);
  return work;
}

export function resetLogoCachesForTests(): void { memory.clear(); failures.clear(); inFlight.clear(); hits.clear(); }

const hits = new Map<string, { count: number; resetAt: number }>();
/** At most 600 logo requests a minute per client (a list page asks for about fifty). */
export function allowLogoRequest(client: string, now = Date.now()): boolean {
  const key = client.slice(0, MAX_CLIENT_KEY_LENGTH);
  const entry = hits.get(key);
  if (!entry || entry.resetAt <= now) {
    hits.delete(key);
    if (hits.size >= MAX_TRACKED_CLIENTS) {
      for (const [k, value] of hits) if (value.resetAt <= now) hits.delete(k);
    }
    while (hits.size >= MAX_TRACKED_CLIENTS) {
      const oldest = hits.keys().next().value;
      if (oldest === undefined) break;
      hits.delete(oldest);
    }
    hits.set(key, { count: 1, resetAt: now + RATE_WINDOW_MS });
    return true;
  }
  entry.count += 1;
  return entry.count <= MAX_LOGO_REQUESTS_PER_WINDOW;
}
