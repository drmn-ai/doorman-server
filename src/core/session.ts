/**
 * Verifies the `Poppy-Session` header (spec 5.2 and 5.3). Ported from the plugin's SessionVerifier.
 * The hosted service offers no sign-in yet, so a request with an access token is refused.
 */
import { PapError } from './errors.ts';
import { AgentDirectory, httpsHost } from './agents.ts';
import { hashEquals, hasPrivateMembers, isObject, isP256, parse, sha256, thumbprint, verify, type Json } from './jose.ts';
import type { Cache, Db } from '../store.ts';

export const VERSION = '1.0';

export interface Session {
	site: string;
	client_id: string;
	client_name: string;
	sub: string;
	agent_id: string | null;
	owner_key: string;
	version: string;
}

export interface VerifierOptions {
	window?: number;
	skew?: number;
	/** client_id hosts to refuse, and, when not empty, the only ones to accept. */
	block?: string[];
	allow?: string[];
	/** Requests per minute for each Personal Agent. */
	rate?: number;
}

export interface SessionHeaders {
	session: string | null;
	version: string | null;
	authorization: string | null;
}

/** Scheme and host in lowercase, default port removed, query and fragment dropped (RFC 9449 section 4.3). */
export function normalizeUrl(url: string): string {
	let parsed: URL;
	try {
		parsed = new URL(url);
	} catch {
		return '';
	}
	if (!parsed.protocol || !parsed.hostname) {
		return '';
	}
	return `${parsed.protocol}//${parsed.host.toLowerCase()}${parsed.pathname || '/'}`;
}

export class SessionVerifier {
	private db: Db;
	private cache: Cache;
	private agents: AgentDirectory;
	private site: string;
	private identifiers: string[];
	private options: VerifierOptions;

	/**
	 * @param site       The site's id, which keeps its Sessions, replays, and conversations apart from other sites'.
	 * @param identifier `https://{organization.domain}`, lowercase host, no trailing slash. A list when
	 *                   the site's own host also publishes a poppy.json for this endpoint: each one
	 *                   is an accepted audience, the first one is named in errors.
	 */
	constructor(db: Db, cache: Cache, agents: AgentDirectory, site: string, identifier: string | string[], options: VerifierOptions = {}) {
		this.db = db;
		this.cache = cache;
		this.agents = agents;
		this.site = site;
		this.identifiers = Array.isArray(identifier) ? identifier : [identifier];
		this.options = options;
	}

	/**
	 * @param method The request method.
	 * @param url    The public URL of the request, from configuration, never from the Host header.
	 */
	async verify(headers: SessionHeaders, method: string, url: string): Promise<Session> {
		const now = Math.floor(Date.now() / 1000);
		const window = this.options.window ?? 60;
		const skew = this.options.skew ?? 30;

		if (headers.authorization !== null && headers.authorization.trim() !== '') {
			throw new PapError('invalid_token', 401, 'This site offers Personal Agents no sign-in, so it accepts no access token.', {}, {
				'WWW-Authenticate': 'Bearer error="invalid_token"',
			});
		}
		if (headers.session === null || headers.session === '') {
			throw PapError.invalidSession('The Poppy-Session header is missing.');
		}
		const jwt = parse(headers.session);
		if (jwt === null) {
			throw PapError.invalidSession('The Poppy-Session header is not a JWT.');
		}
		const h = jwt.header;
		const p = jwt.payload;

		if (h.typ !== 'poppy-session+jwt' || h.alg !== 'ES256' || typeof h.kid !== 'string' || typeof h.poppy_dlg !== 'string') {
			throw PapError.invalidSession('The Session JWT needs typ poppy-session+jwt, alg ES256, a kid, and a delegation in poppy_dlg.');
		}
		for (const claim of ['iss', 'aud', 'sid', 'sub', 'htm', 'htu', 'jti']) {
			if (typeof p[claim] !== 'string' || p[claim] === '') {
				throw PapError.invalidSession(`The Session JWT is missing the ${claim} claim.`);
			}
		}
		const sid = p.sid as string;
		const sub = p.sub as string;
		const jti = p.jti as string;
		if (!Number.isInteger(p.iat) || !/^[A-Za-z0-9_-]{22,256}$/.test(sid) || Buffer.byteLength(sub) > 512 || Buffer.byteLength(jti) > 512
			|| (p.agent_id !== undefined && (typeof p.agent_id !== 'string' || p.agent_id === '' || Buffer.byteLength(p.agent_id) > 512))) {
			throw PapError.invalidSession('A Session JWT claim has the wrong form.');
		}
		const clientId = p.iss as string;
		const host = httpsHost(clientId);
		if (host === null || !this.accepted(host)) {
			throw PapError.invalidSession('This Personal Agent is not accepted here.');
		}

		// 1. The delegation, signed by a key from the agent's jwks_uri.
		const delegation = await this.delegation(h.poppy_dlg, clientId, now, skew);

		// 2. The Session JWT, signed by the delegated key.
		const jwk = delegation.jwk;
		if (!hashEquals(thumbprint(jwk), h.kid) || !verify('ES256', jwk, jwt.signed, jwt.signature)) {
			throw PapError.invalidSession('The Session JWT is not signed by the delegated key.');
		}

		// 3. Claims.
		if (!this.identifiers.includes(p.aud as string)) {
			throw PapError.invalidSession(`aud must be ${this.identifiers.join(' or ')}.`);
		}
		if (p.htm !== method.toUpperCase() || normalizeUrl(p.htu as string) !== normalizeUrl(url)) {
			throw PapError.invalidSession('htm and htu must match the request.');
		}
		const iat = p.iat as number;
		if (iat < now - window - skew || iat > now + skew) {
			throw PapError.invalidSession('iat is outside the acceptance window.');
		}
		if (Object.hasOwn(p, 'ath')) {
			throw PapError.invalidSession('ath must be absent on a request without an access token.');
		}

		// 4. Replays: each jti is accepted once within the window.
		await this.remember(clientId, jti, now + window + 2 * skew);

		// 5. Rate limit for each Personal Agent.
		const rate = this.options.rate ?? 300;
		if (rate > 0) {
			const count = await this.cache.incr(`rate_${this.site}_${sha256(clientId)}_${Math.floor(now / 60)}`, 120);
			if (count > rate) {
				throw new PapError('rate_limited', 429, 'Too many requests.', {}, { 'Retry-After': String(60 - (now % 60)) });
			}
		}

		// 6. The Session record.
		const agentId = typeof p.agent_id === 'string' ? p.agent_id : null;
		await this.session(clientId, sid, sub, agentId, now);

		// 7. The protocol version.
		const version = headers.version;
		const m = version === null ? null : /^([0-9]+)\.([0-9]+)$/.exec(version.trim());
		if (m === null || Number(m[1]) !== 1) {
			throw new PapError('version_unsupported', 400);
		}

		return {
			site: this.site,
			client_id: clientId,
			client_name: delegation.name,
			sub,
			agent_id: agentId,
			owner_key: sha256(`${this.site}\n${clientId}\n${sub}`),
			version: VERSION,
		};
	}

	private async delegation(compact: string, clientId: string, now: number, skew: number): Promise<{ jwk: Json; name: string }> {
		// A verified delegation is cached by its whole content, never by its jti.
		const cacheKey = 'dlg_' + sha256(compact);
		const cached = await this.cache.get<{ iss: string; exp: number; jwk: Json; name: string }>(cacheKey);
		if (cached && cached.iss === clientId && cached.exp > now) {
			return { jwk: cached.jwk, name: cached.name };
		}

		const dlg = parse(compact);
		if (dlg === null) {
			throw PapError.invalidSession('poppy_dlg is not a JWT.');
		}
		const h = dlg.header;
		const p = dlg.payload;
		if (h.typ !== 'poppy-delegation+jwt' || !(h.alg === 'ES256' || h.alg === 'PS384') || typeof h.kid !== 'string') {
			throw PapError.invalidSession('The delegation needs typ poppy-delegation+jwt, alg ES256 or PS384, and a kid.');
		}
		if (p.iss !== clientId) {
			throw PapError.invalidSession("The delegation's iss must be the Session JWT's iss.");
		}
		const iat = p.iat;
		const exp = p.exp;
		if (!Number.isInteger(iat) || !Number.isInteger(exp) || (exp as number) <= now
			|| (exp as number) - (iat as number) > 86400 || (exp as number) < (iat as number) || (iat as number) > now + skew) {
			throw PapError.invalidSession('The delegation has expired, or lasts longer than 24 hours.');
		}
		const cnf = isObject(p.cnf) ? p.cnf.jwk : null;
		if (!isObject(cnf) || hasPrivateMembers(cnf) || !isP256(cnf)) {
			throw PapError.invalidSession("The delegation's cnf.jwk must be a public P-256 key.");
		}

		const agent = await this.agents.keyFor(clientId, h.kid);
		if (!verify(h.alg, agent.key, dlg.signed, dlg.signature)) {
			throw PapError.invalidSession("The delegation's signature does not verify.");
		}

		const jwk = { kty: 'EC', crv: 'P-256', x: cnf.x, y: cnf.y };
		await this.cache.set(cacheKey, { iss: clientId, exp, jwk, name: agent.name }, Math.max(1, Math.min(3600, (exp as number) - now)));
		return { jwk, name: agent.name };
	}

	/** Accepts each Session JWT `jti` once (spec 5.2). */
	private async remember(clientId: string, jti: string, expires: number): Promise<void> {
		const key = sha256(`${this.site}\n${clientId}\n${jti}`);
		if (await this.db.run('INSERT INTO jtis (jkey, expires) VALUES (?, ?)', [key, expires])) {
			return;
		}
		if ((await this.db.all('SELECT jkey FROM jtis WHERE jkey = ?', [key])).length) {
			throw PapError.invalidSession('This Session JWT was already used.');
		}
		throw PapError.serverError('The site could not record this request.');
	}

	/** Finds or starts the Session named by client_id, sid, and User ID. */
	private async session(clientId: string, sid: string, sub: string, agentId: string | null, now: number): Promise<void> {
		const skey = sha256(`${this.site}\n${clientId}\n${sid}`);
		const select = 'SELECT sub, agent_id, ended FROM sessions WHERE skey = ?';
		let rows = await this.db.all(select, [skey]);
		if (!rows.length) {
			await this.db.run(
				'INSERT INTO sessions (skey, site, client_id, sub, agent_id, ended, created_at) VALUES (?, ?, ?, ?, ?, 0, ?)',
				[skey, this.site, clientId, sub, agentId ?? '', now],
			);
			rows = await this.db.all(select, [skey]);
			if (!rows.length) {
				throw PapError.serverError('The site could not start the Session.');
			}
		}
		const row = rows[0];
		if (!hashEquals(String(row.sub), sub) || !hashEquals(String(row.agent_id), agentId ?? '')) {
			throw PapError.invalidSession('This Session belongs to another User ID or Agent ID.');
		}
		if (Number(row.ended)) {
			throw new PapError('session_ended', 400);
		}
	}

	private accepted(host: string): boolean {
		if ((this.options.block ?? []).includes(host)) {
			return false;
		}
		const allow = this.options.allow ?? [];
		return !allow.length || allow.includes(host);
	}
}
