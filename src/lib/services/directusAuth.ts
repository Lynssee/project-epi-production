import { secureDirectusFetch } from './secureDirectus';

/**
 * @deprecated Autentikasi sekarang menggunakan Firebase Auth + proxy /api/directus/*.
 * Dipertahankan sebagai no-op agar tidak ada koneksi browser langsung ke host Directus.
 */
export async function loginDirectus(_email: string, _password: string): Promise<string | null> {
	return null;
}

/**
 * @deprecated Autentikasi sekarang menggunakan Firebase Auth + proxy /api/directus/*.
 */
export async function logoutDirectus(_token: string): Promise<void> {
	// no-op
}

/**
 * Buat akun Directus untuk seorang leader baru.
 * Dipanggil saat admin membuat user baru via /admin/users/baru.
 * Directus user dibuat dengan role "Leader" jika roleId tersedia.
 */
export async function createDirectusLeaderAccount(
	email: string,
	firstName: string,
	lastName: string,
	password: string,
	directusRoleId?: string
): Promise<boolean> {
	try {
		const payload: Record<string, string> = {
			email: email.toLowerCase(),
			password,
			first_name: firstName,
			last_name: lastName,
			status: 'active'
		};
		if (directusRoleId) {
			payload.role = directusRoleId;
		}

		const res = await secureDirectusFetch(`/users`, {
			method: 'POST',
			body: JSON.stringify(payload)
		});

		// 400 bisa berarti user sudah ada — anggap berhasil
		return res.ok || res.status === 400;
	} catch {
		return false;
	}
}

/**
 * Ambil Directus role ID berdasarkan nama role.
 * Berguna untuk mendapatkan ID role "Leader" secara dinamis.
 */
export async function getDirectusRoleId(roleName: string): Promise<string | null> {
	try {
		const res = await secureDirectusFetch(
			`/roles?filter[name][_eq]=${encodeURIComponent(roleName)}&fields=id&limit=1`
		);
		if (!res.ok) return null;
		const data = await res.json();
		return data.data?.[0]?.id ?? null;
	} catch {
		return null;
	}
}
