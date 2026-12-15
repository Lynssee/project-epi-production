import directus, { handleDirectusError } from './directus';
import { secureDirectusJson, secureDirectusFetch } from './secureDirectus';
import { updateItem } from '@directus/sdk';

const DOC_TAG_PREFIX = 'project_doc:';

function docTag(projectId: string | number) {
	return `${DOC_TAG_PREFIX}${projectId}`;
}

export function getDownloadUrl(fileId: string): string {
	return `/api/directus/assets/${fileId}?download=1`;
}

export function getPreviewUrl(fileId: string): string {
	return `/api/directus/assets/${fileId}`;
}

export async function getDokumenByProject(projectId: string | number) {
	try {
		const tag = docTag(projectId);
		// Di PostgreSQL, _contains bersifat case-sensitive dan sort=-uploaded_on menaruh baris NULL di atas (NULLS FIRST).
		const json = await secureDirectusJson(
			`/files?filter[description][_icontains]=${encodeURIComponent(tag)}&fields=id,title,type,filesize,filename_download,uploaded_on,description&limit=200`
		);
		const sorted = [...(json.data ?? [])]
			.sort((a: any, b: any) => {
				const ta = a?.uploaded_on ? Date.parse(a.uploaded_on) : -Infinity;
				const tb = b?.uploaded_on ? Date.parse(b.uploaded_on) : -Infinity;
				const va = Number.isFinite(ta) ? ta : -Infinity;
				const vb = Number.isFinite(tb) ? tb : -Infinity;
				return vb - va;
			})
			.slice(0, 100);
		return { success: true, data: sorted };
	} catch (error) {
		console.error('getDokumenByProject error:', error);
		return { success: false, data: [] };
	}
}

export async function uploadDokumen(projectId: string | number, file: File, namaFile?: string) {
	try {
		const { uploadFiles } = await import('@directus/sdk');
		const formData = new FormData();
		formData.append('file', file);
		formData.append('title', namaFile || file.name);
		formData.append('description', docTag(projectId));
		const result = await directus.request(uploadFiles(formData)) as any;
		return { success: true, data: result };
	} catch (error) {
		handleDirectusError(error);
		return { success: false };
	}
}

export async function renameDokumen(fileId: string, newTitle: string) {
	try {
		await directus.request(updateItem('directus_files' as any, fileId, { title: newTitle }));
		return { success: true };
	} catch (error) {
		handleDirectusError(error);
		return { success: false };
	}
}

export async function deleteDokumen(fileId: string) {
	try {
		const res = await secureDirectusFetch(`/files/${fileId}`, { method: 'DELETE' });
		if (!res.ok && res.status !== 204) throw new Error(`HTTP ${res.status}`);
		return { success: true };
	} catch (error) {
		console.error('deleteDokumen error:', error);
		return { success: false };
	}
}

export function formatFileSize(bytes: number): string {
	if (!bytes) return '-';
	if (bytes < 1024) return `${bytes} B`;
	if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
	return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export function getFileTypeIcon(type: string): string {
	if (!type) return '📄';
	if (type.startsWith('image/')) return '🖼️';
	if (type === 'application/pdf') return '📋';
	if (type.includes('spreadsheet') || type.includes('excel') || type.includes('csv')) return '📊';
	if (type.includes('word') || type.includes('document')) return '📝';
	if (type.includes('zip') || type.includes('rar') || type.includes('7z')) return '📦';
	if (type.startsWith('video/')) return '🎬';
	return '📄';
}
