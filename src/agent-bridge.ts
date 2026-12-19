/** A short-lived agent conversation. Only the bridge signs PAP, never on behalf of a named provider. */
import { generateKeyPairSync, randomBytes, sign, type KeyObject } from 'node:crypto';
import { thumbprint, type Json } from './core/jose.ts';
import { TEST_REPLY } from './core/conversations.ts';
import { now, type Cache } from './store.ts';
import type { SiteConfig } from './sites.ts';

const nonce = () => randomBytes(24).toString('base64url');
const keyPair = () => generateKeyPairSync('ec', { namedCurve: 'P-256' });
const keyName = (client: string) => 'trial-key:' + client;
const prefix = (domain: string) => 'https://' + domain + '/agent-test/keys/';
type KeyRecord = { publicKey: Json; revision: number };
export type Transport = (request: Request) => Promise<Response>;

function jwt(header: Json, payload: Json, key: KeyObject) {
	const encode = (obj: Json) => Buffer.from(JSON.stringify(obj)).toString('base64url');
	const data = encode(header) + '.' + encode(payload);
	return data + '.' + sign('sha256', Buffer.from(data), { key, dsaEncoding: 'ieee-p1363' }).toString('base64url');
}

export async function keyDocument(cache: Cache, domain: string, id: string, file: string) {
	if (!/^[\w-]{32}$/.test(id)) return null;
	const base = prefix(domain) + id + '/';
	const client = base + 'client.json';
	const record = await cache.get<KeyRecord>(keyName(client));
	if (!record) return null;
	if (file === 'client.json') return { client_id: client, client_name: 'Doorman Playground bridge', jwks_uri: base + 'jwks.json' };
	if (file === 'jwks.json') return { keys: [record.publicKey] };
	return null;
}

/** Only consulted AFTER normal signature, delegation, audience, replay and rate checks. */
export async function bridgeRevision(cache: Cache, domain: string, client: string): Promise<number | null> {
	if (!client.startsWith(prefix(domain))) return null;
	const record = await cache.get<KeyRecord>(keyName(client));
	return record?.revision ?? -1;
}

export async function askAgent(site: SiteConfig, revision: number, question: string, cache: Cache, send: Transport) {
	const ask = await openBridge(site, revision, cache, send);
	return ask(question);
}

// Only public verification material is cached. The session keys live for this job alone.
export async function openBridge(site: SiteConfig, revision: number, cache: Cache, send: Transport) {
	const origin = 'https://' + site.domain;
	const signal = AbortSignal.timeout(10000);
	const discovery = await send(new Request(origin + '/.well-known/poppy.json', { signal, redirect: 'error', cache: 'no-store' }));
	if (!discovery.ok) throw Error('discovery');
	const doc = await discovery.json();
	const endpoint = origin + '/v1/conversations';
	if (doc?.organization?.domain !== site.domain || doc.protocol_version !== '1.0' ||
		!doc.agent?.protocols?.some((p: Json) => p.type === 'poppy' && p.endpoint === endpoint)) throw Error('discovery');

	const agent = keyPair();
	const session = keyPair();
	const client = prefix(site.domain) + nonce() + '/client.json';
	const jwk = session.publicKey.export({ format: 'jwk' }) as Json;
	const publicKey = { ...agent.publicKey.export({ format: 'jwk' }), kid: 'bridge', alg: 'ES256', use: 'sig' };
	await cache.set(keyName(client), { publicKey, revision }, 240);
	const iat = now();
	const delegation = jwt({ typ: 'poppy-delegation+jwt', alg: 'ES256', kid: 'bridge' },
		{ iss: client, iat, exp: iat + 240, cnf: { jwk } }, agent.privateKey);
	const sid = nonce(), sub = nonce();
	let conversation = '';
	return async (question: string) => {
		const path = conversation ? endpoint + '/' + conversation + '/messages' : endpoint;
		const token = jwt({ typ: 'poppy-session+jwt', alg: 'ES256', kid: thumbprint(jwk), poppy_dlg: delegation },
			{ iss: client, aud: origin, sid, sub, htm: 'POST', htu: path, iat: now(), jti: nonce() }, session.privateKey);
		const id = nonce();
		const response = await send(new Request(path + '?wait=25', {
			method: 'POST', signal: AbortSignal.timeout(47000), redirect: 'error', cache: 'no-store',
			headers: { 'Content-Type': 'application/json', 'Poppy-Session': token, 'Poppy-Version': '1.0' },
			body: JSON.stringify({ id, message: { author: { type: 'agent' }, text: question } }),
		}));
		if (response.status !== (conversation ? 202 : 201)) throw Error('session');
		const result = await response.json();
		if (typeof result?.conversation_id !== 'string' || !/^[a-zA-Z0-9_-]{1,64}$/.test(result.conversation_id) ||
			(conversation && conversation !== result.conversation_id)) throw Error('session');
		conversation = result.conversation_id;
		const answer = result?.events?.find((e: {type: string; message?: Json}) =>
			e.type === 'message' && e.message?.role === 'company' && e.message.as_of_request === id)?.message.text;
		if (typeof answer !== 'string' || !answer.trim() || answer === TEST_REPLY || answer === site.text.unavailable) throw Error('answer');
		return { answer, conversation, receipt: randomBytes(5).toString('hex').toUpperCase() };
	};
}
