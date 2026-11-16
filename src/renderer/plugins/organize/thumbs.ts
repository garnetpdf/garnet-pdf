/**
 * Thumbnails for the Organize grid and the thumbnail sidebar, cached by page fingerprint: moving,
 * reordering or undoing pages never re-renders them, only pages whose content, rotation, boxes or
 * shown layers changed. Both lists share the cache, so a page drawn for one is ready for the other.
 *
 * A picture is always kept under the fingerprint the engine read in the same step as it drew the
 * page, never under the fingerprint it was asked for: when the document changes while a picture is
 * being drawn, the picture of the newer page cannot land under the older fingerprint.
 */
import { BitmapCache } from '../../viewer/render-cache';
import type { PageId } from '../../../shared/engine-api';
import { pageContext } from './pageActions';
import { useOrganize } from './state';
import { whenViewHasDrawn } from '../../viewer/view-drawn';

const cache = new BitmapCache(160 * 1024 * 1024);
/** Pages drawn at least once, by document, page and size. */
const drawn = new Set<string>();
const MAX_IN_FLIGHT = 4;
let inFlight = 0;
const waiting: (() => void)[] = [];

async function slot(signal: AbortSignal): Promise<void> {
  if (inFlight < MAX_IN_FLIGHT) {
    inFlight++;
    return;
  }
  await new Promise<void>((resolve, reject) => {
    const go = () => {
      signal.removeEventListener('abort', stop);
      inFlight++;
      resolve();
    };
    const stop = () => {
      const i = waiting.indexOf(go);
      if (i >= 0) waiting.splice(i, 1);
      reject(new DOMException('Aborted', 'AbortError'));
    };
    waiting.push(go);
    signal.addEventListener('abort', stop, { once: true });
  });
}
function release(): void {
  inFlight--;
  waiting.shift()?.();
}

/** Thumbnail box in CSS pixels for a tile width; pages fit inside it. */
export function thumbBox(width: number): { w: number; h: number } {
  return { w: width, h: Math.round(width * 1.3) };
}

/** Render width buckets, so small size changes reuse bitmaps (CSS scales them). */
export function bucketFor(width: number, dpr: number): number {
  return Math.min(1280, Math.ceil((width * dpr) / 64) * 64);
}

/**
 * What a thumbnail shows besides the page's own content: comments and filled-in form fields. The
 * same values go to the engine and into the cache key, so a picture drawn with one choice is never
 * shown for another.
 */
export interface ThumbLook {
  annots: boolean;
  forms: boolean;
}
export const THUMB_LOOK: ThumbLook = { annots: true, forms: true };

export function thumbKey(docId: string, fingerprint: string, bucket: number, look: ThumbLook = THUMB_LOOK): string {
  return `${docId}:${fingerprint}:${bucket}:${look.annots ? 'c' : '-'}${look.forms ? 'f' : '-'}`;
}

export function cachedThumb(key: string): ImageBitmap | undefined {
  return cache.get(key);
}

/**
 * Draws the thumbnail of a page whose fingerprint is believed to be `fingerprint`. The answer is the
 * picture when the page still is what was asked for. When the document changed in the meantime the
 * picture is of a newer page: it is kept under its own fingerprint, the list is told that
 * fingerprint, and the answer is null, so the caller never paints it as the older page.
 */
export async function renderThumb(
  docId: string,
  pageId: PageId,
  size: { width: number; height: number },
  bucket: number,
  fingerprint: string,
  signal: AbortSignal,
  surface: 'grid' | 'strip' = 'grid',
): Promise<ImageBitmap | null> {
  // The page the user is looking at is drawn first: a thumbnail the engine is stuck in would hold it up.
  await whenViewHasDrawn(docId, signal);
  await slot(signal);
  try {
    if (signal.aborted) return null;
    const hit = cache.get(thumbKey(docId, fingerprint, bucket));
    if (hit) return hit;
    const box = thumbBox(bucket);
    const scale = Math.min(box.w / size.width, box.h / size.height);
    const page = `${docId}:${pageId}:${bucket}`;
    useOrganize.getState().countRender(surface, drawn.has(page));
    drawn.add(page);
    const result = await pageContext().engine.call('pages.thumbnail', { docId, pageId, scale, ...THUMB_LOOK }, { signal, priority: 1 });
    // Answers come back in the order the engine worked, so this is the newest word on the page.
    useOrganize.getState().mergeFingerprints(docId, { [pageId]: result.fingerprint });
    const key = thumbKey(docId, result.fingerprint, bucket);
    let bitmap = await createImageBitmap(new ImageData(new Uint8ClampedArray(result.pixels), result.width, result.height));
    const kept = cache.get(key);
    if (kept) {
      // Drawn twice at once (grid and sidebar): the first picture stays, so nobody holds a closed one.
      bitmap.close();
      bitmap = kept;
    } else cache.set(key, bitmap);
    return result.fingerprint === fingerprint && !signal.aborted ? bitmap : null;
  } finally {
    release();
  }
}

export function clearThumbs(): void {
  cache.clear();
  drawn.clear();
}

/** Forgets the drawing record of documents that are no longer open. */
export function keepThumbsOf(openDocIds: ReadonlySet<string>): void {
  for (const page of drawn) if (!openDocIds.has(page.slice(0, page.indexOf(':')))) drawn.delete(page);
}
