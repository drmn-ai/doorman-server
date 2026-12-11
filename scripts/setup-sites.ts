/**
 * The pieces behind `npm run setup`: suggestions for each answer, and checks that use the server's
 * own rules. Every check goes through `sitesFromEnv`, the function the server runs at startup, so
 * a value this script accepts is a value the server accepts.
 */

import { randomBytes } from 'node:crypto';
import { sitesFromEnv, type SiteConfig } from '../src/sites.ts';

/** One site's answers, as the setup asks for them. Empty text means "use the default". */
export interface SiteAnswers {
	name: string;
	website: string;
	domain: string;
	id: string;
	origins: string[];
	greeting: string;
	instructions: string;
	voice: boolean;
}

/** A valid site, used to check one field alone. */
const PLACEHOLDER = { id: 'placeholder', domain: 'agent.placeholder.test', website: 'https://www.placeholder.test/', name: 'Placeholder' };

/** The server's error without the "DOORMAN_SITES: site …:" lead, so it reads as a hint. */
function reason(error: unknown): string {
	const message = (error as Error).message;
	const match = /^DOORMAN_SITES: (?:site "[^"]*"|site \d+): (.*?)\.?$/.exec(message);
	const text = match ? match[1] : message.replace(/^DOORMAN_SITES: /, '');
	// The server names its own switch; here the way to allow http:// is the setup's --local.
	return text.replace('only with DOORMAN_ALLOW_PRIVATE=1, for a local run', 'only for a local test: npm run setup -- --local');
}

/**
 * Checks one field with the server's rules. Returns null when it's fine, or the reason it isn't.
 * `others` are the sites already answered, so an id or host used twice is caught at once.
 */
export function checkField(field: 'name' | 'website' | 'domain' | 'id' | 'origins', value: unknown, allowHttp = false, others: SiteAnswers[] = []): string | null {
	if (field === 'id' && others.some((o) => o.id === value)) {
		return `id "${String(value)}" is already used by another site`;
	}
	if (field === 'domain' && typeof value === 'string' && others.some((o) => o.domain === value.toLowerCase())) {
		return `domain "${value}" is already used by another site`;
	}
	try {
		// One answer is checked on its own, with voice off and no voice environment. A bad Deepgram
		// setting in the deployment must not refuse a business name before the operator can turn voice off.
		sitesFromEnv(JSON.stringify([{ ...PLACEHOLDER, voice: false, [field]: value }]), allowHttp, {});
		return null;
	} catch (e) {
		return reason(e);
	}
}

/** Turns "acme.com" or "https://www.acme.com" into "https://acme.com/" or "https://www.acme.com/". */
export function normalizeWebsite(input: string): string {
	let value = input.trim();
	if (value !== '' && !/^[a-z][a-z0-9+.-]*:\/\//i.test(value)) {
		value = `https://${value}`;
	}
	try {
		const url = new URL(value);
		if (url.pathname === '') {
			url.pathname = '/';
		}
		return url.href;
	} catch {
		return value;
	}
}

/** "https://www.acme.com/" suggests "agent.acme.com". */
export function suggestDomain(website: string): string {
	try {
		const host = new URL(website).hostname.toLowerCase();
		return `agent.${host.replace(/^www\./, '')}`;
	} catch {
		return '';
	}
}

/** "Acme Coffee Roasters" suggests "acme-coffee-roasters". */
export function suggestId(name: string): string {
	return name
		.normalize('NFKD')
		.replace(/[̀-ͯ]/g, '')
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, '-')
		.replace(/^-+|-+$/g, '')
		.slice(0, 40)
		.replace(/-+$/, '');
}

/** The website's own origin, and its twin with or without "www.", since visitors reach both. */
export function suggestOrigins(website: string): string[] {
	let url: URL;
	try {
		url = new URL(website);
	} catch {
		return [];
	}
	const host = url.hostname;
	const twin = host.startsWith('www.') ? host.slice(4) : host.split('.').length === 2 ? `www.${host}` : null;
	const port = url.port === '' ? '' : `:${url.port}`;
	const origins = [url.origin];
	if (twin !== null) {
		origins.push(`${url.protocol}//${twin}${port}`);
	}
	return origins;
}

/** Splits "a, b c" into ["a", "b", "c"]. */
export function splitList(input: string): string[] {
	return input.split(/[\s,]+/).filter((s) => s !== '');
}

/** The site object that goes into DOORMAN_SITES: only what differs from the server's defaults. */
export function siteEntry(answers: SiteAnswers): Record<string, unknown> {
	const entry: Record<string, unknown> = {
		id: answers.id,
		domain: answers.domain.toLowerCase(),
		website: answers.website,
		name: answers.name.trim(),
		origins: answers.origins,
	};
	if (answers.instructions.trim() !== '') {
		entry.instructions = answers.instructions.trim();
	}
	if (!answers.voice) {
		entry.voice = false;
	}
	if (answers.greeting.trim() !== '') {
		entry.text = { greeting: answers.greeting.trim() };
	}
	return entry;
}

/**
 * The one-line DOORMAN_SITES value for these sites, checked by the server's own parser.
 * Throws the server's error if it can't be used.
 */
export function sitesValue(sites: SiteAnswers[], allowHttp = false): { value: string; parsed: SiteConfig[] } {
	const value = JSON.stringify(sites.map(siteEntry));
	return { value, parsed: sitesFromEnv(value, allowHttp) };
}

/** DOORMAN_ALIASES for the project's own *.vercel.app host, so it answers before DNS is ready. */
export function aliasesValue(vercelHost: string, siteId: string): string {
	return JSON.stringify({ [vercelHost.trim().toLowerCase()]: siteId });
}

/** Checks a *.vercel.app host typed alone, such as "my-doorman.vercel.app". */
export function checkVercelHost(host: string): string | null {
	const h = host.trim().toLowerCase();
	return /^[a-z0-9-]+(\.[a-z0-9-]+)*\.vercel\.app$/.test(h) ? null : 'must be the project host alone, such as my-doorman.vercel.app';
}

/** A fresh VISITOR_SALT: 32 random bytes as hex, the same as `openssl rand -hex 32`. */
export function newSalt(): string {
	return randomBytes(32).toString('hex');
}

/**
 * The line to put in a local .env file. Quotes keep a # in the JSON from ending the value: single
 * quotes, or backticks when the value has an apostrophe. Null when it has both, which Node's .env
 * reader can't hold.
 */
export function envLine(name: string, value: string): string | null {
	if (!value.includes("'")) {
		return `${name}='${value}'`;
	}
	return value.includes('`') ? null : `${name}=\`${value}\``;
}
