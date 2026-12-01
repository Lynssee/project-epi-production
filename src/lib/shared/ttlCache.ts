// src/lib/shared/ttlCache.ts
// Utilitas cache TTL in-memory + in-flight Promise coalescing (isomorfik, nol dependensi).
// Dipakai bersama oleh layer server (serverCache.ts, directus.ts, endpoint BFF) dan service
// klien (roles, karyawan, panduan, tutorial, dsb.) agar logika TTL, eviction, dedup request
// serentak, serta invalidasi pasca-tulis konsisten di satu tempat.

export interface TtlCacheOptions {
	defaultTtlMs: number;
	maxEntries?: number;
}

export interface LoadCacheOptions<T> {
	ttlMs?: number;
	force?: boolean;
	/** Default: cache semua hasil non-undefined. Kembalikan false agar hasil tak disimpan (mis. error lunak). */
	shouldCache?: (value: T) => boolean;
}

interface CacheEntry<T> {
	value: T;
	exp: number;
}

export class TtlCache<T = unknown> {
	readonly defaultTtlMs: number;
	readonly maxEntries: number;
	private store = new Map<string, CacheEntry<T>>();
	private inflight = new Map<string, Promise<T>>();
	private keyEpoch = new Map<string, number>();
	private globalEpoch = 0;

	constructor(options: TtlCacheOptions) {
		this.defaultTtlMs = Math.max(0, options.defaultTtlMs);
		this.maxEntries = Math.max(1, options.maxEntries ?? 500);
	}

	private bumpEpoch(key: string): void {
		this.keyEpoch.set(key, (this.keyEpoch.get(key) ?? 0) + 1);
	}

	private currentVersion(key: string): string {
		return `${this.globalEpoch}:${this.keyEpoch.get(key) ?? 0}`;
	}

	private pruneExpired(now: number): void {
		for (const [k, entry] of this.store) {
			if (now >= entry.exp) this.store.delete(k);
		}
	}

	/** Ambil entry segar, atau undefined bila tidak ada / sudah kedaluwarsa. */
	get(key: string): T | undefined {
		const entry = this.store.get(key);
		if (!entry) return undefined;
		if (Date.now() >= entry.exp) {
			this.store.delete(key);
			return undefined;
		}
		// Refresh urutan agar akses aktif tak mudah tergusur oleh entry lama.
		this.store.delete(key);
		this.store.set(key, entry);
		return entry.value;
	}

	/** Cek apakah key ada dan masih segar (aman untuk nilai null/false). */
	has(key: string): boolean {
		const entry = this.store.get(key);
		if (!entry) return false;
		if (Date.now() >= entry.exp) {
			this.store.delete(key);
			return false;
		}
		return true;
	}

	set(key: string, value: T, ttlMs = this.defaultTtlMs): void {
		if (ttlMs <= 0) return;
		const now = Date.now();
		if (this.store.has(key)) {
			this.store.delete(key);
		} else if (this.store.size >= this.maxEntries) {
			this.pruneExpired(now);
			while (this.store.size >= this.maxEntries) {
				const oldestKey = this.store.keys().next().value;
				if (oldestKey === undefined) break;
				this.store.delete(oldestKey);
			}
		}
		this.store.set(key, { value, exp: now + ttlMs });
	}

	/**
	 * Ambil dari cache, tumpang ke request identik yang sedang berjalan, atau jalankan `loader`.
	 * Error tidak pernah di-cache. Bila key di-invalidate saat request masih berjalan,
	 * hasilnya tetap diberikan ke pemanggil tetapi TIDAK ditulis ke cache (cegah data basi).
	 */
	async getOrLoad(
		key: string,
		loader: () => Promise<T>,
		opts?: LoadCacheOptions<T>
	): Promise<T> {
		const force = opts?.force === true;
		if (!force) {
			const entry = this.store.get(key);
			if (entry) {
				if (Date.now() < entry.exp) {
					this.store.delete(key);
					this.store.set(key, entry);
					return entry.value;
				}
				this.store.delete(key);
			}
			const running = this.inflight.get(key);
			if (running) return running;
		} else {
			this.bumpEpoch(key);
			this.inflight.delete(key);
		}

		const startedVersion = this.currentVersion(key);
		const ttlMs = opts?.ttlMs ?? this.defaultTtlMs;
		const shouldCache = opts?.shouldCache ?? ((val: T) => val !== undefined);

		const pending = (async (): Promise<T> => {
			const value = await loader();
			if (this.currentVersion(key) === startedVersion && shouldCache(value)) {
				this.set(key, value, ttlMs);
			}
			return value;
		})().finally(() => {
			if (this.inflight.get(key) === pending) {
				this.inflight.delete(key);
			}
		});

		this.inflight.set(key, pending);
		return pending;
	}

	/** Hapus cache & putus antrean in-flight untuk satu key (read-your-writes). */
	invalidate(key: string): void {
		this.bumpEpoch(key);
		this.store.delete(key);
		this.inflight.delete(key);
	}

	/** Hapus seluruh entry & in-flight yang diawali `prefix` (string kosong = reset semua). */
	invalidateByPrefix(prefix: string): void {
		if (!prefix) {
			this.clear();
			return;
		}
		this.invalidateMatching((k) => k.startsWith(prefix));
	}

	/** Hapus seluruh entry & in-flight yang cocok dengan predikat `match`. */
	invalidateMatching(match: (key: string) => boolean): void {
		for (const k of this.store.keys()) {
			if (match(k)) {
				this.bumpEpoch(k);
				this.store.delete(k);
			}
		}
		for (const k of this.inflight.keys()) {
			if (match(k)) {
				this.bumpEpoch(k);
				this.inflight.delete(k);
			}
		}
	}

	clear(): void {
		this.globalEpoch++;
		this.store.clear();
		this.inflight.clear();
		this.keyEpoch.clear();
	}

	stats(): { size: number; inflight: number } {
		return { size: this.store.size, inflight: this.inflight.size };
	}
}
