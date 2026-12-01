// src/lib/server/serverCache.ts
// Utilitas cache server bersama (proses Node tunggal adapter-node).
// Dibangun di atas TtlCache ($lib/shared/ttlCache) ditambah helper ekstraksi prefix
// endpoint Directus agar invalidasi pasca-tulis (POST/PATCH/PUT/DELETE) konsisten.

import { TtlCache, type TtlCacheOptions, type LoadCacheOptions } from '$lib/shared/ttlCache';

export { TtlCache, type TtlCacheOptions, type LoadCacheOptions };

export function createServerCache<T = unknown>(options: TtlCacheOptions): TtlCache<T> {
	return new TtlCache<T>(options);
}

/**
 * Ekstrak prefiks koleksi dari path/endpoint Directus:
 *   "/items/panduan_modules?sort=urutan" -> "/items/panduan_modules"
 *   "items/system_settings/12"           -> "/items/system_settings"
 * Kembalikan null bila bukan jalur /items/<koleksi>.
 */
export function extractDirectusItemPrefix(endpointOrPath: string): string | null {
	const rawPath = String(endpointOrPath || '').split('?')[0].replace(/^\/+/, '');
	const parts = rawPath.split('/');
	if (parts[0] !== 'items' || !parts[1]) return null;
	return `/items/${parts[1].toLowerCase()}`;
}

/** Ekstrak nama koleksi dari path/endpoint Directus (`items/<koleksi>[/id]`), atau null. */
export function extractDirectusCollection(endpointOrPath: string): string | null {
	const rawPath = String(endpointOrPath || '').split('?')[0].replace(/^\/+/, '');
	const parts = rawPath.split('/');
	if (parts[0] !== 'items' || !parts[1]) return null;
	return parts[1].toLowerCase();
}

