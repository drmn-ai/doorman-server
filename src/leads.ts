/**
 * Lead capture: when the assistant cannot answer, or the visitor wants a person, it asks for an
 * email and records what they need. The row is always stored for the site. Delivery to the owner
 * is best-effort email (Resend) and/or a webhook, and a failure still keeps the row.
 *
 * Owner addresses, webhook URLs, and secrets stay on the server. Nothing returned to the browser
 * or to the model includes them.
 */
import { createHash, createHmac } from 'node:crypto';
import { isIP } from 'node:net';
import { outboundBlockReason, postJson, safePost, isPrivateAddress, type HttpResponse } from './http.ts';
import type { Cache, Db } from './store.ts';
import { now } from './store.ts';
import { Limits, visitor } from './limits.ts';

export interface LeadConfig {
	/** When false, the assistant does not offer a handoff and the endpoint refuses. */
	enabled: boolean;
	/** Inbox for this site. Empty uses DOORMAN_LEAD_EMAIL, then no email. */
	owner_email: string;
	/** Per-site webhook. Empty uses DOORMAN_LEAD_WEBHOOK_URL, then no webhook. */
	webhook_url: string;
	/** Environment variable that holds the HMAC secret for this site's webhook. Empty uses DOORMAN_LEAD_WEBHOOK_SECRET. */
	webhook_secret_env: string;
}

export const LEAD_DEFAULTS: LeadConfig = {
	enabled: true,
	owner_email: '',
	webhook_url: '',
	webhook_secret_env: '',
};

/** Five captures per 10 minutes, and twenty per day, for one visitor. */
export const LEAD_BURST = 5;
export const LEAD_BURST_WINDOW = 600;
export const LEAD_DAILY = 20;

const EMAIL = /^[a-z0-9.!#$%&'*+/=?^_`{|}~-]+@[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/i;
const ENV_NAME = /^[A-Z][A-Z0-9_]{0,127}$/;
const PHONE = /^[0-9+().\-\s]{7,40}$/;

export interface LeadToolSpec {
	name: 'capture_lead';
	description: string;
	parameters: {
		type: 'object';
		properties: Record<string, { type: 'string'; description: string }>;
		required: ['email', 'summary'];
	};
}

export const CAPTURE_LEAD_TOOL: LeadToolSpec = {
	name: 'capture_lead',
	description: "Pass this visitor to the site team. Call it only after they have given their email and agreed to be contacted. Never invent an email, name, or phone number. summary is what they need, taken from their own words.",
	parameters: {
		type: 'object',
		properties: {
			email: { type: 'string', description: 'The email address the visitor just gave' },
			name: { type: 'string', description: 'Their name, only if they gave one' },
			phone: { type: 'string', description: 'Their phone number, only if they gave one' },
			summary: { type: 'string', description: 'What they need, in a few sentences, from the conversation' },
		},
		required: ['email', 'summary'],
	},
};

/** Instructions added for website chat and for both voice providers. Personal agents do not get them. */
export function handoffInstructions(channel: 'web' | 'voice'): string {
	if (channel === 'voice') {
		return "If you cannot answer from the site information, or the visitor wants pricing, a demo, a custom request, a booking, a callback, or other help a person should handle, offer to pass it to the team. Ask for their email. A name or phone is optional; ask only if it comes up naturally. Call capture_lead only after they say an email and agree to be contacted. Never invent an email, and never call the tool before they agree. Then say, in one sentence, exactly whether the tool result says the request was sent or only saved. You still cannot place orders, change accounts, or change anything on the site. capture_lead is the only action you can take.";
	}
	return "If the site information does not answer the question, or the visitor wants pricing, a demo, a custom request, a booking, a callback, or other help a person should handle, offer to pass the request to the team. Ask for their email. A name or phone is optional; ask only if it comes up naturally. When they give an email and agree, call capture_lead with a short summary of what they need, based on this conversation. Never invent an email, and never call the tool before they agree. Then tell them exactly what the tool result says: whether the request was sent, or only saved. You still cannot place orders, change accounts, or change anything on the site. capture_lead is the only action you can take.";
}

/** One line after the page text, so a voice model still sees the rule. */
export function handoffReminder(): string {
	return 'Use capture_lead only after the visitor gives an email and agrees to be contacted. Never invent an email.';
}

type Fail = (field: string, why: string) => never;

/** Reads the optional `leads` object. Secrets are environment variable names, never the secret itself. */
export function readLeadConfig(input: unknown, allowPrivate: boolean, fail: Fail): LeadConfig {
	if (input === undefined) {
		return { ...LEAD_DEFAULTS };
	}
	if (input === null || typeof input !== 'object' || Array.isArray(input)) {
		return fail('leads', 'must be an object');
	}
	const group = input as Record<string, unknown>;
	const enabled = group.enabled === undefined ? true : typeof group.enabled === 'boolean' ? group.enabled : fail('leads.enabled', 'must be true or false');
	const owner = group.owner_email === undefined ? '' : typeof group.owner_email === 'string' ? group.owner_email.trim() : fail('leads.owner_email', 'must be an email address');
	if (owner !== '' && !emailOk(owner)) {
		fail('leads.owner_email', 'must be an email address');
	}
	const webhook = group.webhook_url === undefined ? '' : typeof group.webhook_url === 'string' ? group.webhook_url.trim() : fail('leads.webhook_url', 'must be an https:// address');
	if (webhook !== '') {
		const problem = leadWebhookProblem(webhook, allowPrivate);
		if (problem !== null) {
			fail('leads.webhook_url', problem);
		}
	}
	const secretEnv = group.webhook_secret_env === undefined ? '' : typeof group.webhook_secret_env === 'string' ? group.webhook_secret_env.trim() : fail('leads.webhook_secret_env', 'must be an environment variable name such as ACME_LEAD_SECRET');
	if (secretEnv !== '' && !ENV_NAME.test(secretEnv)) {
		fail('leads.webhook_secret_env', 'must be an environment variable name such as ACME_LEAD_SECRET');
	}
	return { enabled, owner_email: owner.toLowerCase(), webhook_url: webhook, webhook_secret_env: secretEnv };
}

/** Same rule as a site address: https always, http only for a local run. */
function webhookScheme(value: string, allowPrivate: boolean): string | null {
	let url: URL;
	try {
		url = new URL(value);
	} catch {
		return 'must be a full address that starts with https://';
	}
	if (url.protocol === 'https:' || (allowPrivate && url.protocol === 'http:')) {
		return null;
	}
	return allowPrivate ? 'must start with https:// or http://' : 'must start with https:// (http:// only with DOORMAN_ALLOW_PRIVATE=1, for a local run)';
}

/** Why a configured webhook URL cannot be stored, or null. DNS is checked again at delivery time. */
export function leadWebhookProblem(value: string, allowPrivate: boolean): string | null {
	if (value.length > 2000 || /[\r\n\0]/.test(value)) {
		return 'must be a single https:// address';
	}
	const insecure = webhookScheme(value, allowPrivate);
	if (insecure !== null) {
		return insecure;
	}
	let url: URL;
	try {
		url = new URL(value);
	} catch {
		return 'must be a full address that starts with https://';
	}
	if (url.username !== '' || url.password !== '') {
		return 'must not include a username or password';
	}
	const host = url.hostname.replace(/^\[|\]$/g, '');
	if (isIP(host) && isPrivateAddress(host) && !allowPrivate) {
		return 'must be a public https:// address';
	}
	return null;
}

export function emailOk(value: string): boolean {
	const email = value.trim();
	return email.length <= 254 && !/[\r\n\0\s]/.test(email) && !email.includes('..') && EMAIL.test(email);
}

const EMAIL_IN_TEXT = /[a-z0-9.!#$%&'*+/=?^_`{|}~-]+@[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+/gi;

/** True when the visitor wrote this address as a whole email, not as part of a longer one. */
export function emailWasGiven(email: string, userText: string): boolean {
	const want = email.trim().toLowerCase();
	if (!emailOk(want)) {
		return false;
	}
	return (userText.match(EMAIL_IN_TEXT) ?? []).some((found) => found.toLowerCase() === want);
}

/** A page on this site, without the query or fragment, or empty when it isn't one of the site's origins. */
export function visitorPage(raw: string, origins: string[]): string {
	if (raw.length > 4000 || /[\r\n\0]/.test(raw)) {
		return '';
	}
	let url: URL;
	try {
		url = new URL(raw.trim());
	} catch {
		return '';
	}
	if ((url.protocol !== 'https:' && url.protocol !== 'http:') || url.username !== '' || url.password !== '') {
		return '';
	}
	if (!origins.includes(url.origin)) {
		return '';
	}
	return `${url.origin}${url.pathname}`.slice(0, 2000);
}

export interface LeadOutcome {
	ok: boolean;
	saved: boolean;
	delivered: boolean;
	message: string;
}

export interface LeadRequest {
	email: unknown;
	name?: unknown;
	phone?: unknown;
	summary: unknown;
	page?: unknown;
	channel: 'chat' | 'voice';
	/** Joined visitor messages. Chat requires the email to appear here. Voice has no transcript on the server. */
	userText?: string;
	/** Optional chat id, rate-limited on its own when it looks like an id the widget minted. */
	session?: string;
	ip: string;
}

export interface LeadEnv {
	RESEND_API_KEY?: string;
	DOORMAN_LEAD_FROM?: string;
	DOORMAN_LEAD_EMAIL?: string;
	DOORMAN_LEAD_WEBHOOK_URL?: string;
	DOORMAN_LEAD_WEBHOOK_SECRET?: string;
	[key: string]: string | undefined;
}

type Poster = (url: string, headers: Record<string, string>, json: unknown, timeoutMs?: number) => Promise<HttpResponse | null>;

export interface LeadDeps {
	db: Db;
	cache: Cache;
	limits: Limits;
	siteId: string;
	siteName: string;
	origins: string[];
	leads: LeadConfig;
	env: LeadEnv;
	/** Chat and email POST. Webhooks go through safePost unless this is set, so tests can catch both. */
	post?: Poster;
	/** When set, used instead of the real public-host check. Tests pass this so they don't depend on DNS. */
	guard?: (url: string) => Promise<string | null>;
	permitPrivate?: boolean;
}

interface CleanLead {
	email: string;
	name: string;
	phone: string;
	summary: string;
	page: string;
}

/** HMAC of `timestamp.body`. Receivers should reject a timestamp more than a few minutes off. */
export function leadSignature(secret: string, timestamp: string, body: string): string {
	return `sha256=${createHmac('sha256', secret).update(`${timestamp}.${body}`).digest('hex')}`;
}

function textField(value: unknown, max: number): string {
	if (typeof value !== 'string') {
		return '';
	}
	return [...value.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '').trim()].slice(0, max).join('');
}

function cleanLead(req: LeadRequest, origins: string[]): { lead: CleanLead } | { outcome: LeadOutcome } {
	const email = typeof req.email === 'string' ? req.email.trim().toLowerCase() : '';
	if (!emailOk(email)) {
		return { outcome: { ok: false, saved: false, delivered: false, message: 'That email address cannot be used. Ask the visitor for their email and wait until they give one. Do not invent an email.' } };
	}
	if (req.userText !== undefined && !emailWasGiven(email, req.userText)) {
		return { outcome: { ok: false, saved: false, delivered: false, message: 'That email does not appear in the visitor\'s own words. Ask them to type or say it, and wait. Do not invent an email.' } };
	}
	const summary = textField(req.summary, 2000);
	if (summary === '') {
		return { outcome: { ok: false, saved: false, delivered: false, message: 'A short summary of what the visitor needs is required. Write it from what they said, then call the tool again.' } };
	}
	const phone = textField(req.phone, 40);
	if (phone !== '' && (!PHONE.test(phone) || phone.replace(/\D/g, '').length < 7)) {
		return { outcome: { ok: false, saved: false, delivered: false, message: 'That phone number cannot be used. Leave it out, or ask the visitor for a number made of digits, spaces, and plus signs.' } };
	}
	return {
		lead: {
			email,
			name: textField(req.name, 80),
			phone,
			summary,
			page: typeof req.page === 'string' ? visitorPage(req.page, origins) : '',
		},
	};
}

function escapeHtml(value: string): string {
	return value.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c] ?? c);
}

function fromAddress(raw: string | undefined): string | null {
	const text = (raw ?? '').trim();
	if (text === '' || /[\r\n\0]/.test(text) || text.length > 200) {
		return null;
	}
	const plain = /^[^\s<>@]+@[^\s<>@]+\.[^\s<>@]+$/;
	const named = /^[^<>]{1,80}<[^\s<>@]+@[^\s<>@]+\.[^\s<>@]+>$/;
	return plain.test(text) || named.test(text) ? text : null;
}

function singleLine(value: string, max: number): string {
	return [...value.replace(/[\r\n\0]/g, ' ').trim()].slice(0, max).join('');
}

function hashKey(parts: string[]): string {
	return createHash('sha256').update(parts.join('\n')).digest('hex').slice(0, 32);
}

/**
 * Validates, rate-limits, stores, and delivers one lead.
 * `status` is 200 when the visitor can be told the outcome, 429 when they should wait.
 */
export async function submitLead(deps: LeadDeps, req: LeadRequest): Promise<{ status: number; outcome: LeadOutcome }> {
	const cleaned = cleanLead(req, deps.origins);
	if ('outcome' in cleaned) {
		return { status: 400, outcome: cleaned.outcome };
	}
	const lead = cleaned.lead;
	const dupKey = `leadok_${deps.siteId}_${hashKey([lead.email, lead.name, lead.phone, lead.summary, lead.page, req.channel])}`;
	const again = await deps.cache.get<{ delivered?: boolean }>(dupKey);
	if (again?.delivered === true) {
		return { status: 200, outcome: { ok: true, saved: true, delivered: true, message: sentMessage(lead.email) } };
	}
	const who = visitor(req.ip);
	const session = typeof req.session === 'string' && /^[A-Za-z0-9-]{8,80}$/.test(req.session) ? req.session : '';
	const allowed = (await deps.limits.allow(`lead_${who}`, LEAD_BURST, LEAD_BURST_WINDOW))
		&& (await deps.limits.allow(`lead_day_${who}_${Limits.today()}`, LEAD_DAILY, 86400))
		&& (await deps.limits.allow(`lead_mail_${hashKey([deps.siteId, lead.email])}`, LEAD_DAILY, 86400))
		&& (session === '' || (await deps.limits.allow(`lead_sess_${hashKey([deps.siteId, session])}`, LEAD_BURST, 3600)));
	if (!allowed) {
		return { status: 429, outcome: { ok: false, saved: false, delivered: false, message: "You're sending requests quickly. Please wait a few minutes and try again." } };
	}

	const t = now();
	const rows = await deps.db.all(
		'INSERT INTO leads (site, email, name, phone, summary, page_url, channel, delivered, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?) RETURNING id',
		[deps.siteId, lead.email, lead.name, lead.phone, lead.summary, lead.page, req.channel, t],
	);
	const id = Number(rows[0]?.id ?? 0);
	const delivered = await deliver(deps, lead, req.channel, id, t);
	if (delivered && id > 0) {
		try {
			await deps.db.run('UPDATE leads SET delivered = 1 WHERE id = ? AND site = ?', [id, deps.siteId]);
			await deps.cache.set(dupKey, { delivered: true }, LEAD_BURST_WINDOW);
		} catch (e) {
			// The row is already stored and the owner was already notified. A bookkeeping miss must not look like a failed capture.
			console.error(`lead bookkeeping failed for site ${deps.siteId}: ${(e as Error).message}`);
		}
	}
	return {
		status: 200,
		outcome: {
			ok: true,
			saved: true,
			delivered,
			message: delivered ? sentMessage(lead.email) : savedMessage(),
		},
	};
}

function sentMessage(email: string): string {
	return `Your request was sent to the team. They will follow up at ${email}.`;
}

function savedMessage(): string {
	return "Your request was saved. It could not be delivered to the team just now, so please also use the contact page on the website if you need a reply soon.";
}

async function deliver(deps: LeadDeps, lead: CleanLead, channel: 'chat' | 'voice', id: number, created: number): Promise<boolean> {
	const owner = deps.leads.owner_email || (deps.env.DOORMAN_LEAD_EMAIL ?? '').trim().toLowerCase();
	const from = fromAddress(deps.env.DOORMAN_LEAD_FROM);
	const resend = (deps.env.RESEND_API_KEY ?? '').trim();
	const emailReady = owner !== '' && emailOk(owner) && from !== null && resend !== '' && !/[\r\n]/.test(resend);
	if (owner !== '' && !emailReady) {
		console.error(`lead email skipped for site ${deps.siteId}: set RESEND_API_KEY and DOORMAN_LEAD_FROM, and a valid owner address`);
	}
	const webhook = deps.leads.webhook_url || (deps.env.DOORMAN_LEAD_WEBHOOK_URL ?? '').trim();
	let emailOkSend = false;
	let hookOk = false;
	if (emailReady && from !== null) {
		emailOkSend = await sendEmail(deps, lead, channel, owner, from, resend, created);
	}
	if (webhook !== '') {
		hookOk = await sendWebhook(deps, lead, channel, webhook, id, created);
	}
	return emailOkSend || hookOk;
}

async function sendEmail(deps: LeadDeps, lead: CleanLead, channel: 'chat' | 'voice', owner: string, from: string, apiKey: string, created: number): Promise<boolean> {
	const site = singleLine(deps.siteName, 80) || 'your site';
	const when = new Date(created * 1000).toISOString().replace(/\.\d{3}Z$/, 'Z');
	const lines = [
		`A visitor asked ${site} for help.`,
		'',
		`Email: ${lead.email}`,
		...(lead.name !== '' ? [`Name: ${lead.name}`] : []),
		...(lead.phone !== '' ? [`Phone: ${lead.phone}`] : []),
		`Channel: ${channel}`,
		...(lead.page !== '' ? [`Page: ${lead.page}`] : []),
		`When: ${when}`,
		'',
		'What they need:',
		lead.summary,
	];
	const text = lines.join('\n');
	const html = `<div>${lines.map((line) => (line === '' ? '<br>' : `<div>${escapeHtml(line)}</div>`)).join('')}</div>`;
	const post = deps.post ?? postJson;
	try {
		const response = await post('https://api.resend.com/emails', { Authorization: `Bearer ${apiKey}` }, {
			from,
			to: [owner],
			subject: singleLine(`New visitor request for ${site}`, 120),
			text,
			html,
		}, 15000);
		if (response !== null && response.status >= 200 && response.status < 300) {
			return true;
		}
		console.error(`lead email failed for site ${deps.siteId}: status ${response?.status ?? 'no response'}`);
		return false;
	} catch (e) {
		console.error(`lead email failed for site ${deps.siteId}: ${(e as Error).message}`);
		return false;
	}
}

/** A usable HMAC secret, '' when signing was not configured, or null when it was configured but cannot be used. */
function webhookSecret(deps: LeadDeps): string | null {
	const named = deps.leads.webhook_secret_env;
	const raw = named !== '' ? (deps.env[named] ?? '') : (deps.env.DOORMAN_LEAD_WEBHOOK_SECRET ?? '');
	if (raw === '') {
		if (named !== '') {
			console.error(`lead webhook skipped for site ${deps.siteId}: ${named} is not set`);
			return null;
		}
		return '';
	}
	if (/[\r\n\0]/.test(raw) || raw.length > 256 || raw.trim() === '') {
		console.error(`lead webhook skipped for site ${deps.siteId}: the signing secret is not a single line`);
		return null;
	}
	return raw.trim();
}

async function sendWebhook(deps: LeadDeps, lead: CleanLead, channel: 'chat' | 'voice', url: string, id: number, created: number): Promise<boolean> {
	const permit = deps.permitPrivate ?? false;
	const guard = deps.guard ?? ((target: string) => outboundBlockReason(target, permit));
	const blocked = await guard(url);
	if (blocked !== null) {
		let host = 'invalid-url';
		try {
			host = new URL(url).hostname;
		} catch {
			// Keep the placeholder.
		}
		console.error(`lead webhook blocked for site ${deps.siteId} (${host}): ${blocked}`);
		return false;
	}
	const payload = {
		id: String(id),
		site_id: deps.siteId,
		site_name: deps.siteName,
		email: lead.email,
		name: lead.name,
		phone: lead.phone,
		summary: lead.summary,
		page_url: lead.page,
		channel,
		created_at: new Date(created * 1000).toISOString().replace(/\.\d{3}Z$/, 'Z'),
	};
	const body = JSON.stringify(payload);
	const timestamp = String(created);
	const headers: Record<string, string> = { 'X-Doorman-Timestamp': timestamp };
	const signing = webhookSecret(deps);
	if (signing === null) {
		return false;
	}
	if (signing !== '') {
		headers['X-Doorman-Signature'] = leadSignature(signing, timestamp, body);
	}
	const post = deps.post ?? ((target: string, hdrs: Record<string, string>, json: unknown, timeoutMs?: number) => safePost(target, hdrs, json, timeoutMs, permit));
	try {
		const response = await post(url, headers, payload, 10000);
		if (response !== null && response.status >= 200 && response.status < 300) {
			return true;
		}
		// A redirect is not followed. 3xx is a failure, same as a network error.
		console.error(`lead webhook failed for site ${deps.siteId}: status ${response?.status ?? 'no response'}`);
		return false;
	} catch (e) {
		console.error(`lead webhook failed for site ${deps.siteId}: ${(e as Error).message}`);
		return false;
	}
}
