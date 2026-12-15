// src/lib/server/directusAggregate.ts
// Normalisasi respons agregat Directus untuk paritas SQLite vs PostgreSQL.
// PostgreSQL (node-pg) mengembalikan hasil COUNT/SUM(int|bigint|numeric)/AVG(int) sebagai string
// (mis. "177"), sedangkan SQLite mengembalikan number. Fungsi ini hanya mengonversi string numerik
// pada key agregat numerik tanpa menyentuh min/max (sering berupa tanggal/timestamp) atau null.

const AGGREGATE_QUERY_RE = /aggregate(?:\[|%5B)/i;
const NUMERIC_AGG_KEYS = ['count', 'countDistinct', 'sum', 'avg'] as const;
const NUMERIC_STR_RE = /^-?\d+(?:\.\d+)?$/;

export function isDirectusAggregateEndpoint(endpointOrSearch: string): boolean {
	return AGGREGATE_QUERY_RE.test(endpointOrSearch || '');
}

export function normalizeDirectusAggregatePayload<T>(payload: T): { payload: T; changed: boolean } {
	if (!payload || typeof payload !== 'object' || !Array.isArray((payload as any).data)) {
		return { payload, changed: false };
	}
	let changed = false;
	for (const row of (payload as any).data) {
		if (!row || typeof row !== 'object') continue;
		for (const key of NUMERIC_AGG_KEYS) {
			if (!(key in row) || row[key] === null || row[key] === undefined) continue;
			const val = row[key];
			if (typeof val === 'string' && NUMERIC_STR_RE.test(val.trim())) {
				const num = Number(val);
				if (Number.isFinite(num)) {
					row[key] = num;
					changed = true;
				}
			} else if (val && typeof val === 'object' && !Array.isArray(val)) {
				for (const [subKey, subVal] of Object.entries(val)) {
					if (typeof subVal === 'string' && NUMERIC_STR_RE.test(subVal.trim())) {
						const num = Number(subVal);
						if (Number.isFinite(num)) {
							(val as Record<string, unknown>)[subKey] = num;
							changed = true;
						}
					}
				}
			}
		}
	}
	return { payload, changed };
}

