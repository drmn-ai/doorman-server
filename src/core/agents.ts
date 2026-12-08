/**
 * Fetches and caches a Personal Agent's client metadata document and key set (spec 4.1).
 * Ported from the plugin's AgentDirectory.
 */
import { PapError } from './errors.ts';
import { hasPrivateMembers, isObject, sha256, type Json } from './jose.ts';
import type { Cache } from '../store.ts';
import { safeGet } from '../http.ts';

const METADATA_TTL = 600;
const FAILURE_TTL = 30;
const REFETCH_GAP = 60;

interface Agent {
	name: string;
	keys: Json[];
	fetched: number;
	failed?: string;
}

/** The lowercase host (with port) of an HTTPS URL without credentials or a fragment, or null. */
export function httpsHost(url: string): string | null {
	if (url.length > 2048 || /[\s\x00-\x1f]/.test(url)) {
		return null;
	}
	let parsed: URL;
	try {
		parsed = new URL(url);
	} catch {
		return null;
	}
	if (parsed.protocol !== 'https:' || parsed.hostname === '' || parsed.username || parsed.password || url.includes('#')) {
		return null;
	}
	return parsed.host.toLowerCase(); // URL drops the default port 443.
}

export class AgentDirectory {
	private cache: Cache;
	private get: typeof safeGet;

	constructor(cache: Cache, get: typeof safeGet = safeGet) {
		this.cache = cache;
		this.get = get;
	}

	/** The Personal Agent's name and the key named by `kid`. Throws `invalid_session` when it can't be verified. */
	async keyFor(clientId: string, kid: string): Promise<{ name: string; key: Json }> {
		let agent = await this.load(clientId, false);
		let key = agent.keys.find((k) => k.kid === kid) ?? null;
		if (key === null && Math.floor(Date.now() / 1000) - agent.fetched >= REFETCH_GAP) {
			// The agent may have rotated its keys since we cached them.
			agent = await this.load(clientId, true);
			key = agent.keys.find((k) => k.kid === kid) ?? null;
		}
		if (key === null) {
			throw PapError.invalidSession("The delegation names a key that is not in the Personal Agent's jwks_uri.");
		}
		return { name: agent.name, key };
	}

	private async load(clientId: string, fresh: boolean): Promise<Agent> {
		const cacheKey = 'agent_' + sha256(clientId);
		if (!fresh) {
			const cached = await this.cache.get<Agent>(cacheKey);
			if (cached) {
				if (cached.failed !== undefined) {
					throw PapError.invalidSession(cached.failed);
				}
				return cached;
			}
		}
		let agent: Agent;
		try {
			agent = await this.fetch(clientId);
		} catch (e) {
			if (e instanceof PapError) {
				await this.cache.set(cacheKey, { failed: e.message }, FAILURE_TTL);
			}
			throw e;
		}
		await this.cache.set(cacheKey, agent, METADATA_TTL);
		return agent;
	}

	private async fetch(clientId: string): Promise<Agent> {
		const host = httpsHost(clientId);
		if (host === null) {
			throw PapError.invalidSession("The Personal Agent's client_id is not an HTTPS URL.");
		}
		const doc = await this.getJson(clientId);
		if (doc === null || doc.client_id !== clientId) {
			throw PapError.invalidSession('The client metadata document could not be fetched, or its client_id is not its URL.');
		}
		const jwksUri = doc.jwks_uri;
		if (typeof jwksUri !== 'string' || httpsHost(jwksUri) !== host) {
			throw PapError.invalidSession('jwks_uri must be an HTTPS URL on the same domain as client_id.');
		}
		const jwks = await this.getJson(jwksUri);
		if (jwks === null || !Array.isArray(jwks.keys)) {
			throw PapError.invalidSession("The Personal Agent's key set could not be fetched.");
		}
		const keys: Json[] = [];
		for (const jwk of (jwks.keys as unknown[]).slice(0, 50)) {
			if (isObject(jwk) && typeof jwk.kid === 'string' && !hasPrivateMembers(jwk)) {
				keys.push(jwk);
			}
		}
		const name = typeof doc.client_name === 'string' ? doc.client_name : host;
		return { name: [...name].slice(0, 120).join(''), keys, fetched: Math.floor(Date.now() / 1000) };
	}

	private async getJson(url: string): Promise<Json | null> {
		const response = await this.get(url);
		if (response === null || response.status !== 200) {
			return null;
		}
		try {
			const value: unknown = JSON.parse(response.body);
			return isObject(value) ? value : null;
		} catch {
			return null;
		}
	}
}
