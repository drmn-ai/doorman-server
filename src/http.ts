/**
 * Outbound HTTP. `safeGet` is for URLs another party supplied (a Personal Agent's metadata and keys)
 * and for crawling the site: it refuses loopback, private, and link-local addresses and doesn't follow
 * redirects, as the protocol requires (spec 3, "Redirects and addresses").
 */
import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';

export interface HttpResponse {
	status: number;
	body: string;
	headers: Headers;
}

/** Only for local testing, like the plugin's must-use filter. Never set in production. */
function allowPrivate(): boolean {
	return process.env.DOORMAN_ALLOW_PRIVATE === '1';
}

export function isPrivateAddress(address: string): boolean {
	const kind = isIP(address);
	if (kind === 4) {
		const [a, b] = address.split('.').map(Number);
		return a === 0 || a === 10 || a === 127 || (a === 100 && b >= 64 && b <= 127) || (a === 169 && b === 254)
			|| (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || a >= 224;
	}
	if (kind === 6) {
		const v = address.toLowerCase();
		if (v.startsWith('::ffff:')) {
			return isPrivateAddress(v.slice(7));
		}
		return v === '::' || v === '::1' || v.startsWith('fc') || v.startsWith('fd') || v.startsWith('fe8')
			|| v.startsWith('fe9') || v.startsWith('fea') || v.startsWith('feb') || v.startsWith('ff');
	}
	return true;
}

async function hostIsPublic(host: string): Promise<boolean> {
	if (allowPrivate()) {
		return true;
	}
	const bare = host.replace(/^\[|\]$/g, '');
	if (isIP(bare)) {
		return !isPrivateAddress(bare);
	}
	try {
		const addresses = await lookup(bare, { all: true, verbatim: true });
		return addresses.length > 0 && addresses.every((a) => !isPrivateAddress(a.address));
	} catch {
		return false;
	}
}

async function readLimited(response: Response, maxBytes: number): Promise<string | null> {
	if (!response.body) {
		return '';
	}
	const reader = response.body.getReader();
	const chunks: Uint8Array[] = [];
	let total = 0;
	for (;;) {
		const { done, value } = await reader.read();
		if (done) {
			break;
		}
		total += value.length;
		if (total > maxBytes) {
			await reader.cancel();
			return null;
		}
		chunks.push(value);
	}
	return Buffer.concat(chunks).toString('utf8');
}

/** GET a URL without following redirects. Null when the request failed or was refused. */
export async function safeGet(url: string, maxBytes = 262144, timeoutMs = 10000, accept = 'application/json'): Promise<HttpResponse | null> {
	let parsed: URL;
	try {
		parsed = new URL(url);
	} catch {
		return null;
	}
	const local = allowPrivate() && parsed.protocol === 'http:';
	if ((parsed.protocol !== 'https:' && !local) || parsed.username || parsed.password) {
		return null;
	}
	if (!(await hostIsPublic(parsed.hostname))) {
		return null;
	}
	try {
		const response = await fetch(parsed, {
			redirect: 'manual',
			signal: AbortSignal.timeout(timeoutMs),
			headers: { Accept: accept, 'User-Agent': 'Doorman.ai (+https://drmn.ai)' },
		});
		const body = await readLimited(response, maxBytes);
		if (body === null) {
			return null;
		}
		return { status: response.status, body, headers: response.headers };
	} catch {
		return null;
	}
}

/** POST JSON to a URL the site owner configured, such as the AI provider. */
export async function postJson(url: string, headers: Record<string, string>, json: unknown, timeoutMs = 40000): Promise<HttpResponse | null> {
	try {
		const response = await fetch(url, {
			method: 'POST',
			headers: { 'Content-Type': 'application/json', ...headers },
			body: JSON.stringify(json),
			signal: AbortSignal.timeout(timeoutMs),
		});
		return { status: response.status, body: await response.text(), headers: response.headers };
	} catch {
		return null;
	}
}
