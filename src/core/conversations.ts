/**
 * Personal Agent Protocol conversations (spec section 8): the six requests, the event log, request ID
 * deduplication, state, handoff, closing, and Direct Conversations. Ported from the plugin's
 * Conversations (0.3.1), without sign-in: the hosted service offers Personal Agents no accounts yet.
 *
 * Every public method takes a verified Session and returns `{ status, body }`, or throws PapError.
 */
import { randomBytes } from 'node:crypto';
import { PapError } from './errors.ts';
import { b64urlEncode, hashEquals, isObject, sha256, type Json } from './jose.ts';
import { chatWindow, type Brain, type ChatMessage } from './brain.ts';
import type { Session } from './session.ts';
import type { Db, Row } from '../store.ts';
import { now } from '../store.ts';

const ID = /^[A-Za-z0-9_-]{1,256}$/;
const PAGE = 200;
const LOCK_TIME = 120;

/** The fixed answer to a protocol validator's test message. */
export const TEST_REPLY = 'Test message received. This is an automatic reply.';

export interface Result {
	status: number;
	body: Json;
}

export type Query = Record<string, string | undefined>;

export interface ConversationOptions {
	/** Longest `wait`, in seconds. */
	max_wait?: number;
	no_person?: string;
	unavailable?: string;
	assistant_name?: string;
	/** Messages of history sent to the brain. */
	history?: number;
}

interface Parsed {
	kind: 'message' | 'context';
	object: Json;
	context: Json;
}

/**
 * Whether a message is one of the protocol validator's test messages: "Validator test message. Please ignore.",
 * or a message with no text whose structured data is marked validator_test.
 */
export function isTestMessage(text: string, data: unknown = null): boolean {
	if (text.trim() === '') {
		return isObject(data) && Object.hasOwn(data, 'validator_test');
	}
	return /^\s*Validator test message\b[^\n]{0,40}\bPlease ignore\.?\s*$/i.test(text);
}

function randomId(): string {
	return b64urlEncode(randomBytes(15));
}

function sleep(ms: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

export class Conversations {
	private db: Db;
	private brain: Brain;
	private defer: (job: () => Promise<void>) => void;
	private options: ConversationOptions;

	/**
	 * @param defer Runs a job after the response is sent (on Vercel, `waitUntil`), or right away.
	 */
	constructor(db: Db, brain: Brain, defer: (job: () => Promise<void>) => void, options: ConversationOptions = {}) {
		this.db = db;
		this.brain = brain;
		this.defer = defer;
		this.options = options;
	}

	// ---------------------------------------------------------------- requests

	/** `POST {endpoint}`: starts a conversation, or a Direct Conversation. */
	async start(session: Session, raw: string, query: Query): Promise<Result> {
		const body = Conversations.decode(raw);
		const requestId = Conversations.requestId(body);
		const wait = Conversations.wait(query);
		const hash = Conversations.bodyHash(body);

		const previous = await this.findRequest(session, requestId);
		if (previous) {
			return this.retried(previous, '/', hash, query, wait);
		}

		let parent: Row | null = null;
		if (Object.hasOwn(body, 'parent_conversation_id')) {
			const parentId = body.parent_conversation_id;
			if (typeof parentId !== 'string' || !ID.test(parentId)) {
				throw PapError.invalidRequest('parent_conversation_id is not a valid ID.');
			}
			parent = await this.owned(session, parentId);
			if (Number(parent.closed)) {
				throw new PapError('conversation_closed', 409);
			}
			if (parent.parent_id !== '') {
				throw PapError.invalidRequest('A Direct Conversation cannot be the parent of another.');
			}
			await this.refuseIfDirectOpen(parent);
			if (Object.hasOwn(body, 'user_requested_event_id')) {
				// This site never adds user_requested events, so no ID can name one.
				throw PapError.invalidRequest('user_requested_event_id does not name a user_requested event in the parent.');
			}
		} else if (Object.hasOwn(body, 'user_requested_event_id')) {
			throw PapError.invalidRequest('user_requested_event_id needs parent_conversation_id.');
		}
		const message = Conversations.parseMessage(body);

		const id = 'cnv_' + randomId();
		const t = now();
		if (!(await this.storeRequest(session, requestId, id, '/', hash, message.kind, 201))) {
			// Another request with this ID got there first.
			const again = await this.findRequest(session, requestId);
			if (again) {
				return this.retried(again, '/', hash, query, wait);
			}
			throw new PapError('server_error', 500);
		}
		await this.db.run(
			'INSERT INTO conversations (id, site, owner_key, client_id, client_name, version, parent_id, working, context, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
			[id, session.site, session.owner_key, session.client_id, session.client_name, session.version, parent ? String(parent.id) : '', message.kind === 'message' ? 1 : 0, '{}', t, t],
		);
		await this.recordUserMessage(id, requestId, message);
		if (parent) {
			await this.addEvent(String(parent.id), 'direct_opened', { conversation_id: id });
		}
		return this.accepted(id, 201, query, wait);
	}

	/** `POST {endpoint}/{id}/messages`. */
	async message(session: Session, id: string, raw: string, query: Query): Promise<Result> {
		const body = Conversations.decode(raw);
		const requestId = Conversations.requestId(body);
		const wait = Conversations.wait(query);
		const hash = Conversations.bodyHash(body);
		const conversation = await this.owned(session, id);
		const path = `/${id}/messages`;

		const previous = await this.findRequest(session, requestId);
		if (previous) {
			return this.retried(previous, path, hash, query, wait);
		}
		const message = Conversations.parseMessage(body);
		if (Number(conversation.closed)) {
			throw new PapError('conversation_closed', 409);
		}
		await this.refuseIfDirectOpen(conversation);

		if (!(await this.storeRequest(session, requestId, id, path, hash, message.kind, 202))) {
			const again = await this.findRequest(session, requestId);
			if (again) {
				return this.retried(again, path, hash, query, wait);
			}
			throw new PapError('server_error', 500);
		}
		if (message.kind === 'message') {
			await this.db.run('UPDATE conversations SET working = 1, updated_at = ? WHERE id = ? AND closed = 0', [now(), id]);
		}
		await this.recordUserMessage(id, requestId, message);
		return this.accepted(id, 202, query, wait);
	}

	/** `POST {endpoint}/{id}/handoff`, `/handoff/cancel`, and `/close`. */
	async action(session: Session, id: string, kind: 'handoff' | 'cancel' | 'close', raw: string, query: Query): Promise<Result> {
		const body = Conversations.decode(raw);
		const requestId = Conversations.requestId(body);
		const wait = Conversations.wait(query);
		const hash = Conversations.bodyHash(body);
		const conversation = await this.owned(session, id);
		const path = `/${id}/` + (kind === 'cancel' ? 'handoff/cancel' : kind);

		const previous = await this.findRequest(session, requestId);
		if (previous) {
			return this.retried(previous, path, hash, query, wait);
		}
		if (kind !== 'close') {
			if (Number(conversation.closed)) {
				throw new PapError('conversation_closed', 409);
			}
			await this.refuseIfDirectOpen(conversation);
		}
		if (!(await this.storeRequest(session, requestId, id, path, hash, kind, 202, kind === 'close' ? 1 : 0))) {
			const again = await this.findRequest(session, requestId);
			if (again) {
				return this.retried(again, path, hash, query, wait);
			}
			throw new PapError('server_error', 500);
		}
		if (kind === 'close') {
			// A close doesn't wait its turn (8.12).
			await this.close(id);
		} else {
			await this.db.run('UPDATE conversations SET working = 1, updated_at = ? WHERE id = ? AND closed = 0', [now(), id]);
		}
		return this.accepted(id, 202, query, wait);
	}

	/** `GET {endpoint}/{id}/events`. */
	async events(session: Session, id: string, query: Query): Promise<Result> {
		const wait = Conversations.wait(query);
		await this.owned(session, id);
		return { status: 200, body: await this.read(id, query, wait ?? 0) };
	}

	// ---------------------------------------------------------------- reading

	private async read(id: string, query: Query, wait: number): Promise<Json> {
		let cursor: string | null = null;
		let cursorSeq = 0;
		if (query.cursor !== undefined && query.cursor !== '') {
			cursor = query.cursor;
			const rows = ID.test(cursor) ? await this.db.all('SELECT seq FROM events WHERE event_id = ? AND conversation_id = ?', [cursor, id]) : [];
			if (!rows.length) {
				throw new PapError('invalid_cursor', 400);
			}
			cursorSeq = Number(rows[0].seq);
		}

		const deadline = Date.now() + 1000 * Math.min(wait, this.options.max_wait ?? 25);
		let wasWorking: boolean | null = null;
		let conversation: Row | null;
		let rows: Row[];
		let working: boolean;
		for (;;) {
			conversation = await this.load(id);
			if (conversation === null) {
				throw PapError.notFound();
			}
			if (Number(conversation.working) && Number(conversation.lock_until) < now()) {
				// A turn was accepted but nothing is acting on it, so act on it now.
				await this.act(id);
				conversation = await this.load(id);
				if (conversation === null) {
					throw PapError.notFound();
				}
			}
			rows = await this.db.all(`SELECT event_id, body FROM events WHERE conversation_id = ? AND seq > ? ORDER BY seq ASC LIMIT ${PAGE + 1}`, [id, cursorSeq]);
			working = Boolean(Number(conversation.working));
			wasWorking ??= working;
			if (rows.length || Date.now() >= deadline || (wasWorking && !working)) {
				break;
			}
			await sleep(250);
		}

		const events: unknown[] = [];
		for (const row of rows.slice(0, PAGE)) {
			events.push(JSON.parse(String(row.body)));
			cursor = String(row.event_id);
		}
		return {
			conversation_id: id,
			events,
			cursor,
			has_more: rows.length > PAGE,
			working,
			handoff: String(conversation.handoff),
			responder: String(conversation.responder),
			closed: Boolean(Number(conversation.closed)),
		};
	}

	/** The response to an accepted POST: just the ID, or a read when `wait` was sent (8.3). */
	private async accepted(id: string, status: number, query: Query, wait: number | null): Promise<Result> {
		if (wait === null) {
			this.defer(() => this.act(id));
			return { status, body: { conversation_id: id } };
		}
		await this.act(id);
		return { status, body: await this.read(id, query, wait) };
	}

	private async retried(previous: Row, path: string, hash: string, query: Query, wait: number | null): Promise<Result> {
		if (previous.path !== path || !hashEquals(String(previous.body_hash), hash)) {
			throw new PapError('request_id_conflict', 409);
		}
		const id = String(previous.conversation_id);
		const status = Number(previous.status);
		if (wait === null) {
			return { status, body: { conversation_id: id } };
		}
		return { status, body: await this.read(id, query, wait) };
	}

	// ---------------------------------------------------------------- acting

	/** Acts on a conversation's accepted requests, in the order they were accepted (8.3). */
	async act(id: string): Promise<void> {
		for (let round = 0; round < 5; round++) {
			const t = now();
			const lock = await this.db.run('UPDATE conversations SET lock_until = ? WHERE id = ? AND lock_until < ?', [t + LOCK_TIME, id, t]);
			if (!lock) {
				return; // Another request is acting on this conversation.
			}
			try {
				while (await this.actOnNext(id)) {
					// Keep going.
				}
			} finally {
				await this.db.run('UPDATE conversations SET lock_until = 0, working = 0, updated_at = ? WHERE id = ?', [now(), id]);
			}
			// A request may have been accepted between the last look and the unlock.
			if (!(await this.pending(id)).length) {
				return;
			}
			await this.db.run('UPDATE conversations SET working = 1 WHERE id = ? AND closed = 0', [id]);
		}
	}

	private pending(id: string): Promise<Row[]> {
		return this.db.all('SELECT seq, kind FROM requests WHERE conversation_id = ? AND acted = 0 ORDER BY seq ASC LIMIT 50', [id]);
	}

	private async actOnNext(id: string): Promise<boolean> {
		const pending = await this.pending(id);
		if (!pending.length) {
			return false;
		}
		const conversation = await this.load(id);
		if (conversation === null || Number(conversation.closed)) {
			await this.db.run('UPDATE requests SET acted = 2 WHERE conversation_id = ? AND acted = 0', [id]);
			return false;
		}
		const first = pending[0];
		switch (first.kind) {
			case 'message': {
				// Answer a run of messages with one reply.
				let last = Number(first.seq);
				for (const request of pending) {
					if (request.kind !== 'message') {
						break;
					}
					last = Number(request.seq);
				}
				await this.reply(conversation);
				await this.db.run('UPDATE requests SET acted = 1 WHERE conversation_id = ? AND acted = 0 AND seq <= ?', [id, last]);
				return true;
			}
			case 'handoff':
				if (conversation.handoff === 'none' && conversation.responder === 'agent') {
					// No live-agent desk is connected yet: look, find no one, and say so (8.9).
					await this.setState(id, { handoff: 'pending' });
					await this.setState(id, { handoff: 'none' });
					await this.addCompanyMessage(id, this.options.no_person ?? 'No one is available to join this conversation right now. I can keep helping here.', null);
				}
				break;
			case 'cancel':
				if (conversation.handoff === 'pending') {
					await this.setState(id, { handoff: 'none' });
				}
				break;
		}
		await this.db.run('UPDATE requests SET acted = 1 WHERE seq = ?', [Number(first.seq)]);
		return true;
	}

	/** Asks the brain for a reply to the conversation so far, and records it. */
	private async reply(conversation: Row): Promise<void> {
		const id = String(conversation.id);
		let history: ChatMessage[] = [];
		let latest: string | null = null;
		let test = false;
		let human = false;
		const parentId = String(conversation.parent_id);
		const sources = parentId !== '' ? [parentId, id] : [id];
		for (const source of sources) {
			const rows = await this.db.all("SELECT body FROM events WHERE conversation_id = ? AND type = 'message' ORDER BY seq ASC", [source]);
			for (const row of rows) {
				const message = (JSON.parse(String(row.body)) as Json).message;
				if (!isObject(message)) {
					continue;
				}
				let text = typeof message.text === 'string' ? message.text : '';
				if (message.data !== undefined && message.data !== null) {
					text += (text === '' ? '' : '\n') + 'Structured details: ' + JSON.stringify(message.data);
				}
				const author = isObject(message.author) ? message.author : {};
				if (message.role === 'user') {
					if (source === id) {
						latest = typeof message.id === 'string' ? message.id : latest;
						human = author.type === 'human';
					}
					if (text === '') {
						continue; // A context-only message.
					}
					if (source === id) {
						test = isTestMessage(typeof message.text === 'string' ? message.text : '', message.data ?? null);
					}
					const who = author.type === 'human' ? "[The user's own words]" : "[The user's personal agent]";
					history.push({ role: 'user', content: `${who} ${text}` });
				} else if (text !== '') {
					history.push({ role: 'assistant', content: text });
				}
			}
		}
		if (!history.length || history[history.length - 1].role !== 'user') {
			return;
		}
		if (test) {
			// The protocol validator's test messages get a fixed answer: no AI call, no spend, no daily budget.
			const current = await this.load(id);
			if (current !== null && !Number(current.closed)) {
				await this.addCompanyMessage(id, TEST_REPLY, latest);
			}
			return;
		}
		// Cut in steps, so each reply's request repeats the one before it and the provider can cache it.
		const max = this.options.history ?? 30;
		history = chatWindow(history, max, Math.max(1, Math.floor(max / 3)));
		let context: Json = {};
		try {
			const parsed: unknown = JSON.parse(String(conversation.context));
			context = isObject(parsed) ? parsed : {};
		} catch {
			// Keep it empty.
		}

		let text = '';
		try {
			// One cache name per conversation; a direct conversation shares its parent's.
			const cacheName = 'pap-' + sha256(parentId !== '' ? parentId : id).slice(0, 32);
			text = (await this.brain.reply(history, { channel: 'agent', agent: String(conversation.client_name), human, direct: parentId !== '', context, conversation: cacheName })).trim();
		} catch {
			text = '';
		}
		if (text === '') {
			text = this.options.unavailable ?? "Sorry, I can't answer right now. Please try again later.";
		}
		// The conversation may have closed while the reply was being written (8.12).
		const current = await this.load(id);
		if (current === null || Number(current.closed)) {
			return;
		}
		await this.addCompanyMessage(id, text, latest);
	}

	private async close(id: string): Promise<void> {
		const changed = await this.db.run("UPDATE conversations SET closed = 1, handoff = 'none', working = 0, updated_at = ? WHERE id = ? AND closed = 0", [now(), id]);
		if (!changed) {
			return;
		}
		await this.db.run('UPDATE requests SET acted = 2 WHERE conversation_id = ? AND acted = 0', [id]);
		await this.addStateEvent(id);
		const conversation = await this.load(id);
		if (conversation && conversation.parent_id !== '') {
			await this.addEvent(String(conversation.parent_id), 'direct_closed', { conversation_id: id });
		}
		for (const child of await this.db.all('SELECT id FROM conversations WHERE parent_id = ? AND closed = 0', [id])) {
			await this.close(String(child.id));
		}
	}

	/** Closes conversations with no activity for `idle` seconds, and deletes those older than `keep` seconds. */
	async tidy(idle: number, keep: number): Promise<void> {
		const t = now();
		for (const row of await this.db.all('SELECT id FROM conversations WHERE closed = 0 AND updated_at < ? LIMIT 200', [t - idle])) {
			await this.addCompanyMessage(String(row.id), 'Closing this conversation because it has been inactive.', null);
			await this.close(String(row.id));
		}
		for (const row of await this.db.all('SELECT id FROM conversations WHERE closed = 1 AND updated_at < ? LIMIT 200', [t - keep])) {
			await this.db.run('DELETE FROM events WHERE conversation_id = ?', [String(row.id)]);
			await this.db.run('DELETE FROM requests WHERE conversation_id = ?', [String(row.id)]);
			await this.db.run('DELETE FROM conversations WHERE id = ?', [String(row.id)]);
		}
		await this.db.run('DELETE FROM sessions WHERE created_at < ?', [t - keep]);
	}

	// ---------------------------------------------------------------- events and state

	private async recordUserMessage(id: string, requestId: string, message: Parsed): Promise<void> {
		const record: Json = { ...message.object, id: requestId, role: 'user' };
		await this.addEvent(id, 'message', { message: record });

		if (Object.keys(message.context).length) {
			const conversation = await this.load(id);
			let context: Json = {};
			try {
				const parsed: unknown = JSON.parse(String(conversation?.context ?? '{}'));
				context = isObject(parsed) ? parsed : {};
			} catch {
				// Start over.
			}
			for (const [key, value] of Object.entries(message.context)) {
				if (value === null) {
					delete context[key];
				} else {
					context[key] = value;
				}
			}
			await this.db.run('UPDATE conversations SET context = ? WHERE id = ?', [JSON.stringify(context), id]);
		}
	}

	private async addCompanyMessage(id: string, text: string, asOfRequest: string | null): Promise<void> {
		const message: Json = { id: 'msg_' + randomId(), role: 'company', author: { type: 'agent' } };
		const name = this.options.assistant_name ?? '';
		if (name !== '') {
			(message.author as Json).name = name;
		}
		if (asOfRequest !== null) {
			message.as_of_request = asOfRequest;
		}
		message.text = text;
		await this.addEvent(id, 'message', { message });
	}

	private async setState(id: string, changes: { handoff?: string; responder?: string }): Promise<void> {
		if (changes.handoff !== undefined) {
			await this.db.run('UPDATE conversations SET handoff = ? WHERE id = ?', [changes.handoff, id]);
		}
		if (changes.responder !== undefined) {
			await this.db.run('UPDATE conversations SET responder = ? WHERE id = ?', [changes.responder, id]);
		}
		await this.addStateEvent(id);
	}

	private async addStateEvent(id: string): Promise<void> {
		const conversation = await this.load(id);
		if (conversation) {
			await this.addEvent(id, 'state', {
				handoff: String(conversation.handoff),
				responder: String(conversation.responder),
				closed: Boolean(Number(conversation.closed)),
			});
		}
	}

	private async addEvent(id: string, type: string, fields: Json): Promise<void> {
		const eventId = 'evt_' + randomId();
		const t = now();
		const body = { id: eventId, type, created_at: new Date(t * 1000).toISOString().replace(/\.\d{3}Z$/, 'Z'), ...fields };
		await this.db.run('INSERT INTO events (conversation_id, event_id, type, body, created_at) VALUES (?, ?, ?, ?, ?)', [id, eventId, type, JSON.stringify(body), t]);
		await this.db.run('UPDATE conversations SET updated_at = ? WHERE id = ?', [t, id]);
	}

	// ---------------------------------------------------------------- lookups

	private async load(id: string): Promise<Row | null> {
		const rows = await this.db.all('SELECT * FROM conversations WHERE id = ?', [id]);
		return rows[0] ?? null;
	}

	/** The conversation, if it belongs to this site, Personal Agent, and User (8.2). */
	private async owned(session: Session, id: string): Promise<Row> {
		const conversation = ID.test(id) && id.length <= 64 ? await this.load(id) : null;
		if (conversation === null || conversation.site !== session.site || !hashEquals(String(conversation.owner_key), session.owner_key)) {
			throw PapError.notFound();
		}
		return conversation;
	}

	private async refuseIfDirectOpen(conversation: Row): Promise<void> {
		const open = await this.db.all('SELECT id FROM conversations WHERE parent_id = ? AND closed = 0 LIMIT 1', [String(conversation.id)]);
		if (open.length) {
			throw new PapError('direct_conversation_open', 409, '', { conversation_id: String(open[0].id) });
		}
	}

	private async findRequest(session: Session, requestId: string): Promise<Row | null> {
		const rows = await this.db.all('SELECT * FROM requests WHERE rkey = ?', [Conversations.requestKey(session, requestId)]);
		return rows[0] ?? null;
	}

	private async storeRequest(session: Session, requestId: string, id: string, path: string, hash: string, kind: string, status: number, acted: number | null = null): Promise<boolean> {
		// Only messages that say something, handoffs, and cancels wait for a turn.
		const done = acted ?? (kind === 'context' ? 1 : 0);
		return Boolean(await this.db.run(
			'INSERT INTO requests (rkey, conversation_id, path, body_hash, kind, status, acted) VALUES (?, ?, ?, ?, ?, ?, ?)',
			[Conversations.requestKey(session, requestId), id, path, hash, kind, status, done],
		));
	}

	private static requestKey(session: Session, requestId: string): string {
		// Request IDs are unique for the User, across all conversations (8.3). owner_key already names the site.
		return sha256(`${session.owner_key}\n${requestId}`);
	}

	// ---------------------------------------------------------------- parsing

	static decode(raw: string): Json {
		let value: unknown;
		try {
			value = JSON.parse(raw);
		} catch {
			throw PapError.invalidRequest('The body must be a JSON object.');
		}
		if (!isObject(value) || Conversations.depth(value) > 64) {
			throw PapError.invalidRequest('The body must be a JSON object.');
		}
		return value;
	}

	private static depth(value: unknown): number {
		if (value === null || typeof value !== 'object') {
			return 0;
		}
		let deepest = 0;
		for (const item of Object.values(value)) {
			deepest = Math.max(deepest, Conversations.depth(item));
			if (deepest > 64) {
				break;
			}
		}
		return deepest + 1;
	}

	private static requestId(body: Json): string {
		const id = body.id;
		if (typeof id !== 'string' || !ID.test(id)) {
			throw PapError.invalidRequest('The body needs a request id of 1 to 256 URL-safe base64 characters.');
		}
		return id;
	}

	static wait(query: Query): number | null {
		if (query.wait === undefined) {
			return null;
		}
		if (!/^[0-9]{1,9}$/.test(query.wait)) {
			throw PapError.invalidRequest('wait must be a whole number of seconds.');
		}
		return Number(query.wait);
	}

	/** Checks a message (8.4). `kind` is `message`, or `context` when it says nothing to answer. */
	static parseMessage(body: Json): Parsed {
		const message = body.message;
		if (!isObject(message)) {
			throw PapError.invalidRequest('The body needs a message.');
		}
		const author = message.author;
		if (!isObject(author) || typeof author.type !== 'string' || author.type === '') {
			throw PapError.invalidRequest('The message needs author.type.');
		}
		const hasText = Object.hasOwn(message, 'text');
		if (hasText && typeof message.text !== 'string') {
			throw PapError.invalidRequest('text must be a string.');
		}
		for (const field of ['data', 'context', 'extensions']) {
			if (Object.hasOwn(message, field) && !isObject(message[field])) {
				throw PapError.invalidRequest(`${field} must be a JSON object.`);
			}
		}
		if (!hasText && message.data === undefined && message.context === undefined && message.extensions === undefined) {
			throw PapError.invalidRequest('A message needs text, data, context, or extensions.');
		}
		if (Buffer.byteLength(JSON.stringify(message)) > 65536) {
			throw PapError.invalidRequest('The message is too long.');
		}
		const saysSomething = (hasText && (message.text as string).trim() !== '') || message.data !== undefined;
		return {
			kind: saysSomething ? 'message' : 'context',
			object: structuredClone(message),
			context: isObject(message.context) ? message.context : {},
		};
	}

	static bodyHash(body: Json): string {
		return sha256(JSON.stringify(Conversations.canonical(body)));
	}

	private static canonical(value: unknown): unknown {
		if (Array.isArray(value)) {
			return value.map((v) => Conversations.canonical(v));
		}
		if (isObject(value)) {
			const sorted: Json = {};
			for (const key of Object.keys(value).sort()) {
				sorted[key] = Conversations.canonical(value[key]);
			}
			return sorted;
		}
		return value;
	}
}
