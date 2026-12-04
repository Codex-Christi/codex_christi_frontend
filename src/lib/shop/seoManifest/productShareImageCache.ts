import 'server-only';

import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { getShopSeoManifestRoot } from './paths';

export const PRODUCT_SHARE_IMAGE_CACHE_SECONDS = 7 * 24 * 60 * 60;
export const PRODUCT_SHARE_IMAGE_SOURCE_TAG = 'shop-product-share-image-sources';
export type ProductShareImageCacheState = { revision: string; resetAt: string | null };

function statePath() {
  return path.join(getShopSeoManifestRoot(), 'product-share-image-cache.json');
}

export async function readProductShareImageCacheState(): Promise<ProductShareImageCacheState> {
  try {
    const value: unknown = JSON.parse(await readFile(statePath(), 'utf8'));
    if (
      !value ||
      typeof value !== 'object' ||
      !('revision' in value) ||
      typeof value.revision !== 'string' ||
      !/^[a-f0-9-]{36}$/.test(value.revision) ||
      !('resetAt' in value) ||
      typeof value.resetAt !== 'string' ||
      !Number.isFinite(Date.parse(value.resetAt))
    )
      throw new Error('Invalid product preview cache state');
    return { revision: value.revision, resetAt: value.resetAt };
  } catch (error) {
    if (error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT') {
      return { revision: 'initial', resetAt: null };
    }
    throw error;
  }
}

export async function resetProductShareImageCache() {
  const state = { revision: randomUUID(), resetAt: new Date().toISOString() };
  const file = statePath();
  const temporary = `${file}.${state.revision}.tmp`;
  await mkdir(path.dirname(file), { recursive: true });
  try {
    await writeFile(temporary, JSON.stringify(state) + '\n', { flag: 'wx' });
    await rename(temporary, file);
  } finally {
    await rm(temporary, { force: true });
  }
  return state;
}
