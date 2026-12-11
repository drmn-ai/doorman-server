/**
 * Lead capture: chat and voice tool calls, storage, email and webhook delivery,
 * validation, rate limits, and the checks that keep a webhook off private hosts.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { readFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { ChatBrain, type ChatTool } from '../src/core/brain.ts';
import type { Knowledge } from '../src/core/knowledge.ts';
import { outboundBlockReason, safePost, type HttpResponse } from '../src/http.ts';
import {
	emailWasGiven,
	leadSignature,
	leadWebhookProblem,
	submitLead,
	visitorPage,
	type LeadDeps,
} from '../src/leads.ts';
import { sitesFromEnv, type SiteConfig } from '../src/sites.ts';
import { SITE, freshDb, testApp } from './helpers.ts';

const KEY = 're_test_key_should_stay_server_side';
const SECRET = 'webhook-secret-should-stay-server-side';
const OWNER = 'owner@acme.test';
const HOOK = 'https://1.1.1.1/hooks/leads';

const knowledge = {
	search: async () => [],
	overview: async () => 'Home page.',
} as unknown as Knowledge;

function brain(leads: boolean) {
	return new ChatBrain(knowledge, {
		base_url: 'https://api.x.ai/v1',
		api_key: 'test-key',
		model: 'grok-4.7',
		site_name: 'Example',
		instructions: '',
		assistant_name: '',
		max_reply_tokens: 200,
		leads,
	}, async () => ({ status: 200, body: JSON.stringify({ choices: [{ message: { content: 'ok' } }] }), headers: new Headers() }));
}

function site(leads: Partial<SiteConfig['leads']>, name = 'Example\r\nBcc: evil@evil.test'): SiteConfig {
	return {
		...SITE,
		name,
		ai: { ...SITE.ai },
		limits: { ...SITE.limits },
		text: { ...SITE.text },
		deepgram: { ...SITE.deepgram },
		leads: { ...SITE.leads, ...leads },
	};
}

test('handoff instructions are in website and voice prompts, and not in personal-agent prompts', async () => {
	const on = brain(true);
	assert.match(await on.system({ channel: 'web' }), /capture_lead/);
	assert.match(await on.system({ channel: 'voice' }), /Never invent an email/);
	assert.doesNotMatch(await on.system({ channel: 'agent' }), /capture_lead/);
	assert.match(await on.system({ channel: 'agent' }), /can only give information/);
	const off = brain(false);
	assert.doesNotMatch(await off.system({ channel: 'web' }), /capture_lead/);
	assert.match(await off.system({ channel: 'voice' }), /can only give information/);
});

test('the chat brain runs capture_lead and tells the visitor what the tool said', async () => {
	const seen: { tools: boolean; toolResult: string; followUp: unknown } = { tools: false, toolResult: '', followUp: null };
	let round = 0;
	const post = async (_url: string, _headers: Record<string, string>, json: unknown): Promise<HttpResponse> => {
		const body = json as { tools?: unknown; messages?: { role: string; content?: string; tool_calls?: unknown }[] };
		if (round === 0) {
			round++;
			seen.tools = Array.isArray(body.tools);
			return {
				status: 200,
				headers: new Headers(),
				body: JSON.stringify({
					choices: [{
						message: {
							content: null,
							tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'capture_lead', arguments: '{"email":"ada@example.com"}' } }],
						},
					}],
				}),
			};
		}
		const tool = body.messages?.find((m) => m.role === 'tool');
		seen.toolResult = tool?.content ?? '';
		seen.followUp = body.messages?.find((m) => m.role === 'assistant')?.tool_calls;
		return { status: 200, headers: new Headers(), body: JSON.stringify({ choices: [{ message: { content: 'I passed that along.' } }] }) };
	};
	const tool: ChatTool = {
		name: 'capture_lead',
		description: 'capture',
		parameters: { type: 'object', properties: {} },
		call: async () => JSON.stringify({ ok: true, saved: true, delivered: true, message: 'Your request was sent to the team. They will follow up at ada@example.com.' }),
	};
	const chat = new ChatBrain(knowledge, {
		base_url: 'https://api.x.ai/v1',
		api_key: 'test-key',
		model: 'grok-4.7',
		site_name: 'Example',
		instructions: '',
		assistant_name: '',
		max_reply_tokens: 0,
		leads: true,
	}, post);
	const reply = await chat.reply([{ role: 'user', content: 'Email me at ada@example.com' }], { channel: 'web', tools: [tool] });
	assert.equal(reply, 'I passed that along.');
	assert.equal(seen.tools, true);
	assert.match(seen.toolResult, /ada@example.com/);
	assert.doesNotMatch(seen.toolResult, /owner@/);
	assert.deepEqual(seen.followUp, [{
		id: 'call_1',
		type: 'function',
		function: { name: 'capture_lead', arguments: '{"email":"ada@example.com"}' },
	}]);
});

test('a provider that rejects tools still gets an answer', async () => {
	let calls = 0;
	const post = async (_url: string, _headers: Record<string, string>, json: unknown): Promise<HttpResponse> => {
		calls++;
		const body = json as { tools?: unknown };
		if (body.tools) {
			return { status: 400, headers: new Headers(), body: '{"error":"tools"}' };
		}
		return { status: 200, headers: new Headers(), body: JSON.stringify({ choices: [{ message: { content: 'From the pages.' } }] }) };
	};
	const chat = new ChatBrain(knowledge, {
		base_url: 'https://api.x.ai/v1',
		api_key: 'test-key',
		model: 'grok-4.7',
		site_name: 'Example',
		instructions: '',
		assistant_name: '',
		max_reply_tokens: 100,
		leads: true,
	}, post);
	const reply = await chat.reply([{ role: 'user', content: 'Hours?' }], {
		channel: 'web',
		tools: [{ name: 'capture_lead', description: 'capture', parameters: {}, call: async () => '{}' }],
	});
	assert.equal(reply, 'From the pages.');
	assert.equal(calls, 2);
});

test('private and credentialed webhook addresses are refused before any request', async () => {
	for (const url of ['https://127.0.0.1/lead', 'https://10.1.2.3/lead', 'https://169.254.169.254/latest', 'https://[::1]/lead', 'https://192.168.1.1/lead']) {
		assert.match(leadWebhookProblem(url, false) ?? '', /https:\/\/|public/, url);
		assert.equal(await outboundBlockReason(url, false), 'The address is not a public host.', url);
	}
	assert.equal(await outboundBlockReason('http://192.168.1.1/lead', false), 'The address must start with https://.');
	assert.match(leadWebhookProblem('https://user:pass@hooks.example.com/lead', false) ?? '', /username or password/);
	assert.equal(await outboundBlockReason('http://1.1.1.1/lead', false), 'The address must start with https://.');
	assert.equal(await outboundBlockReason('https://1.1.1.1/lead', false), null);
	assert.equal(leadWebhookProblem('https://hooks.example.com/lead', false), null);
	assert.equal(await safePost('https://127.0.0.1/lead', {}, { ok: true }, 1000, false), null);
	assert.equal(emailWasGiven('ada@example.com', 'please use ADA@example.com'), true);
	assert.equal(emailWasGiven('ada@example.com', 'please call me back'), false);
	assert.equal(emailWasGiven('ada@example.com', 'write to notada@example.com'), false);
	assert.equal(visitorPage('https://www.example.test/pricing?token=secret#part', ['https://www.example.test']), 'https://www.example.test/pricing');
	assert.equal(visitorPage('https://evil.test/pricing', ['https://www.example.test']), '');
});

test('a redirecting webhook is not followed', async () => {
	let hits = 0;
	const server = createServer((_req, res) => {
		hits++;
		res.writeHead(302, { Location: 'http://169.254.169.254/latest' }).end('go away');
	});
	await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
	const port = (server.address() as AddressInfo).port;
	try {
		const direct = await safePost(`http://127.0.0.1:${port}/hook`, {}, { a: 1 }, 2000, true);
		assert.equal(direct?.status, 302);
		assert.equal(direct?.body, 'go away');
		assert.equal(hits, 1);

		const { db, cache } = await freshDb();
		const { Limits } = await import('../src/limits.ts');
		const result = await submitLead(deps(db, cache, new Limits(cache, 'example'), {
			leads: { enabled: true, owner_email: '', webhook_url: `http://127.0.0.1:${port}/hook`, webhook_secret_env: '' },
			permitPrivate: true,
		}), {
			email: 'ada@example.com',
			summary: 'Wants a demo next week.',
			channel: 'voice',
			ip: '203.0.113.5',
		});
		assert.equal(result.outcome.saved, true);
		assert.equal(result.outcome.delivered, false);
		assert.match(result.outcome.message, /saved/);
		assert.equal(hits, 2);
		const rows = await db.all('SELECT email, delivered, channel FROM leads');
		assert.equal(rows.length, 1);
		assert.equal(rows[0].delivered, 0);
		assert.equal(rows[0].channel, 'voice');
	} finally {
		await new Promise<void>((resolve) => server.close(() => resolve()));
	}
});

test('chat capture stores the lead, signs the webhook, escapes the email, and hides secrets', async () => {
	const calls: { url: string; headers: Record<string, string>; json: Record<string, unknown> }[] = [];
	const post = async (url: string, headers: Record<string, string>, json: unknown): Promise<HttpResponse> => {
		const record = json as { messages?: { role?: string }[] };
		calls.push({ url, headers, json: record as Record<string, unknown> });
		if (url.endsWith('/chat/completions')) {
			const answered = record.messages?.some((message) => message.role === 'tool');
			if (!answered) {
				return {
					status: 200,
					headers: new Headers(),
					body: JSON.stringify({
						choices: [{
							message: {
								content: '',
								tool_calls: [{
									id: 'call_1',
									type: 'function',
									function: {
										name: 'capture_lead',
										arguments: JSON.stringify({
											email: 'ada@example.com',
											name: '<b>Ada</b>',
											phone: '+1 555 0100',
											summary: 'Wants a demo of the VIP package. <script>alert(1)</script>',
										}),
									},
								}],
							},
						}],
					}),
				};
			}
			return { status: 200, headers: new Headers(), body: JSON.stringify({ choices: [{ message: { content: 'I sent that to the team.' } }] }) };
		}
		if (url.endsWith('/realtime/client_secrets')) {
			return { status: 200, headers: new Headers(), body: JSON.stringify({ value: 'ephemeral-token' }) };
		}
		return { status: 200, headers: new Headers(), body: '{"id":"ok"}' };
	};
	const configured = site({ owner_email: OWNER, webhook_url: HOOK, webhook_secret_env: 'ACME_LEAD_SECRET' });
	const { app, db } = await testApp({
		sites: [configured],
		env: { RESEND_API_KEY: KEY, DOORMAN_LEAD_FROM: 'Doorman <leads@example.com>', ACME_LEAD_SECRET: SECRET },
		post,
	});
	const headers = { Host: 'agent.example.test', Origin: 'https://www.example.test', 'Content-Type': 'application/json' };
	const chat = await app.fetch(new Request('https://agent.example.test/v1/chat', {
		method: 'POST',
		headers,
		body: JSON.stringify({
			messages: [{ role: 'user', content: 'Please email ada@example.com about a demo' }],
			page: 'https://www.example.test/pricing?token=secret#hours',
			conversation: 'chat-session-1',
		}),
	}));
	const payload = await chat.json() as { reply: string; request?: boolean; saved?: boolean; delivered?: boolean };
	assert.equal(chat.status, 200);
	assert.equal(payload.reply, 'I sent that to the team.');
	assert.equal(payload.request, true);
	assert.equal(payload.saved, true);
	assert.equal(payload.delivered, true);
	const client = JSON.stringify(payload);
	assert.equal(client.includes(KEY), false);
	assert.equal(client.includes(SECRET), false);
	assert.equal(client.includes(OWNER), false);
	assert.equal(client.includes(HOOK), false);

	const rows = await db.all('SELECT email, name, phone, summary, page_url, channel, delivered FROM leads');
	assert.equal(rows.length, 1);
	assert.equal(rows[0].email, 'ada@example.com');
	assert.equal(rows[0].name, '<b>Ada</b>');
	assert.equal(rows[0].phone, '+1 555 0100');
	assert.equal(rows[0].page_url, 'https://www.example.test/pricing');
	assert.equal(rows[0].channel, 'chat');
	assert.equal(rows[0].delivered, 1);

	const email = calls.find((call) => call.url === 'https://api.resend.com/emails');
	assert.ok(email);
	assert.equal(email.headers.Authorization, `Bearer ${KEY}`);
	assert.deepEqual(email.json.to, [OWNER]);
	assert.equal(String(email.json.subject).includes('\n'), false);
	assert.equal(String(email.json.subject).includes('\r'), false);
	assert.match(String(email.json.html), /&lt;b&gt;Ada&lt;\/b&gt;/);
	assert.match(String(email.json.html), /&lt;script&gt;alert\(1\)&lt;\/script&gt;/);
	assert.equal(String(email.json.html).includes('<script>'), false);
	assert.match(String(email.json.text), /ada@example.com/);
	assert.match(String(email.json.text), /VIP package/);

	const hook = calls.find((call) => call.url === HOOK);
	assert.ok(hook);
	assert.equal(hook.json.email, 'ada@example.com');
	assert.equal(hook.json.channel, 'chat');
	assert.equal(hook.json.page_url, 'https://www.example.test/pricing');
	assert.equal(JSON.stringify(hook.json).includes(SECRET), false);
	const timestamp = hook.headers['X-Doorman-Timestamp'];
	assert.match(timestamp, /^[0-9]+$/);
	assert.equal(hook.headers['X-Doorman-Signature'], leadSignature(SECRET, timestamp, JSON.stringify(hook.json)));

	const again = await app.fetch(new Request('https://agent.example.test/v1/chat', {
		method: 'POST',
		headers,
		body: JSON.stringify({
			messages: [{ role: 'user', content: 'Please email ada@example.com about a demo' }],
			page: 'https://www.example.test/pricing?token=secret#hours',
			conversation: 'chat-session-1',
		}),
	}));
	assert.equal(((await again.json()) as { delivered?: boolean }).delivered, true);
	assert.equal(calls.filter((call) => call.url === 'https://api.resend.com/emails').length, 1);
	assert.equal((await db.all('SELECT id FROM leads')).length, 1);

	const invented = await app.fetch(new Request('https://agent.example.test/v1/chat', {
		method: 'POST',
		headers,
		body: JSON.stringify({ messages: [{ role: 'user', content: 'Can someone call me?' }] }),
	}));
	const inventedBody = await invented.json() as { saved?: boolean; request?: boolean };
	assert.equal(invented.status, 200);
	assert.equal(inventedBody.saved, undefined);
	assert.equal(inventedBody.request, undefined);
	assert.equal((await db.all('SELECT id FROM leads')).length, 1);

	const voice = await app.fetch(new Request('https://agent.example.test/v1/voice/session', { method: 'POST', headers, body: '{}' }));
	const session = await voice.json() as { session: { tools: { name: string }[]; instructions: string }; token: string };
	assert.deepEqual(session.session.tools.map((tool) => tool.name), ['search_site', 'capture_lead']);
	assert.match(session.session.instructions, /capture_lead/);
	const voiceText = JSON.stringify(session);
	assert.equal(voiceText.includes(KEY), false);
	assert.equal(voiceText.includes(SECRET), false);
	assert.equal(voiceText.includes(OWNER), false);
});

test('voice capture accepts the tool call, and a turned-off site does not', async () => {
	const calls: { url: string; json: Record<string, unknown> }[] = [];
	const post = async (url: string, _headers: Record<string, string>, json: unknown): Promise<HttpResponse> => {
		calls.push({ url, json: json as Record<string, unknown> });
		if (url.includes('deepgram.com')) {
			return { status: 200, headers: new Headers(), body: JSON.stringify({ access_token: 'voice-token' }) };
		}
		return { status: 200, headers: new Headers(), body: '{"id":"ok"}' };
	};
	const { app } = await testApp({
		sites: [site({ owner_email: OWNER, webhook_url: HOOK }, 'Example')],
		env: { RESEND_API_KEY: KEY, DOORMAN_LEAD_FROM: 'leads@example.com', DOORMAN_LEAD_WEBHOOK_SECRET: SECRET, DEEPGRAM_API_KEY: 'dg-secret' },
		post,
	});
	const headers = { Host: 'agent.example.test', Origin: 'https://www.example.test', 'Content-Type': 'application/json', 'X-Forwarded-For': '203.0.113.9' };
	const lead = await app.fetch(new Request('https://agent.example.test/v1/leads', {
		method: 'POST',
		headers,
		body: JSON.stringify({ email: 'bea@example.com', summary: 'Needs a callback about pricing.', page: 'https://evil.test/phish', channel: 'chat' }),
	}));
	const body = await lead.json() as { ok: boolean; saved: boolean; delivered: boolean; message: string };
	assert.equal(lead.status, 200);
	assert.equal(body.saved, true);
	assert.equal(body.delivered, true);
	assert.match(body.message, /bea@example.com/);
	assert.equal(JSON.stringify(body).includes(OWNER), false);
	assert.equal(JSON.stringify(body).includes(SECRET), false);
	assert.equal(JSON.stringify(body).includes('dg-secret'), false);
	const hook = calls.find((call) => call.url === HOOK);
	assert.equal(hook?.json.channel, 'voice');
	assert.equal(hook?.json.page_url, '');

	const deepgramSite = site({ enabled: true }, 'Example');
	deepgramSite.voice_provider = 'deepgram';
	const deep = await testApp({
		sites: [deepgramSite],
		env: { DEEPGRAM_API_KEY: 'dg-secret' },
		post,
	});
	const session = await deep.app.fetch(new Request('https://agent.example.test/v1/voice/session', { method: 'POST', headers, body: '{}' }));
	const sessionBody = await session.json() as { settings: { agent: { think: { functions: { name: string }[]; prompt: string } } } };
	assert.equal(session.status, 200);
	assert.deepEqual(sessionBody.settings.agent.think.functions.map((fn) => fn.name), ['search_site', 'capture_lead']);
	assert.match(sessionBody.settings.agent.think.prompt, /capture_lead/);
	assert.equal(JSON.stringify(sessionBody).includes('dg-secret'), false);

	const off = await testApp({ sites: [site({ enabled: false }, 'Example')] });
	const offHeaders = { Host: 'agent.example.test', Origin: 'https://www.example.test', 'Content-Type': 'application/json' };
	const refused = await off.app.fetch(new Request('https://agent.example.test/v1/leads', {
		method: 'POST',
		headers: offHeaders,
		body: JSON.stringify({ email: 'bea@example.com', summary: 'Hello there' }),
	}));
	assert.equal(refused.status, 404);
	const offVoice = await off.app.fetch(new Request('https://agent.example.test/v1/voice/session', { method: 'POST', headers: offHeaders, body: '{}' }));
	const offSession = await offVoice.json() as { session: { tools: { name: string }[]; instructions: string } };
	assert.deepEqual(offSession.session.tools.map((tool) => tool.name), ['search_site']);
	assert.doesNotMatch(offSession.session.instructions, /capture_lead/);
	const offChat = await off.app.fetch(new Request('https://agent.example.test/v1/chat', {
		method: 'POST',
		headers: offHeaders,
		body: JSON.stringify({ messages: [{ role: 'user', content: 'Hi' }] }),
	}));
	assert.equal(offChat.status, 200);
	const completion = off.provider.calls.find((call) => call.url.endsWith('/chat/completions'));
	assert.equal((completion?.json as { tools?: unknown }).tools, undefined);

	const chatOnly = site({ enabled: true }, 'Example');
	chatOnly.voice = false;
	const quiet = await testApp({ sites: [chatOnly] });
	const noVoice = await quiet.app.fetch(new Request('https://agent.example.test/v1/leads', {
		method: 'POST',
		headers: offHeaders,
		body: JSON.stringify({ email: 'bea@example.com', summary: 'Hello there from chat only' }),
	}));
	assert.equal(noVoice.status, 404);
});

test('bad fields and a burst of requests do not spam the owner', async () => {
	const { app, db } = await testApp({ sites: [site({}, 'Example')] });
	const send = (body: unknown, ip = '203.0.113.8') => app.fetch(new Request('https://agent.example.test/v1/leads', {
		method: 'POST',
		headers: { Host: 'agent.example.test', Origin: 'https://www.example.test', 'Content-Type': 'application/json', 'X-Forwarded-For': ip },
		body: JSON.stringify(body),
	}));
	const badEmail = await send({ email: 'not-an-email\nBcc: evil@evil.test', summary: 'A demo please' });
	assert.equal(badEmail.status, 400);
	assert.match(((await badEmail.json()) as { message: string }).message, /email/i);
	const badPhone = await send({ email: 'ada@example.com', phone: 'call me maybe', summary: 'A demo please' });
	assert.equal(badPhone.status, 400);
	assert.equal((await db.all('SELECT id FROM leads')).length, 0);

	for (let i = 0; i < 5; i++) {
		const ok = await send({ email: 'ada@example.com', summary: `Callback request number ${i} today` });
		assert.equal(ok.status, 200, await ok.clone().text());
		assert.equal(((await ok.json()) as { saved: boolean }).saved, true);
	}
	const blocked = await send({ email: 'ada@example.com', summary: 'One more callback request' });
	assert.equal(blocked.status, 429);
	assert.equal((await db.all('SELECT id FROM leads')).length, 5);
	const other = await send({ email: 'ada@example.com', summary: 'A different visitor' }, '203.0.113.50');
	assert.equal(other.status, 200);

	const stranger = await app.fetch(new Request('https://agent.example.test/v1/leads', {
		method: 'POST',
		headers: { Host: 'agent.example.test', Origin: 'https://evil.test', 'Content-Type': 'application/json' },
		body: JSON.stringify({ email: 'ada@example.com', summary: 'A demo please' }),
	}));
	assert.equal(stranger.status, 403);
});

test('a blocked webhook still keeps the lead and does not call it', async () => {
	let called = false;
	const { db, cache } = await freshDb();
	const { Limits } = await import('../src/limits.ts');
	const result = await submitLead(deps(db, cache, new Limits(cache, 'example'), {
		leads: { enabled: true, owner_email: '', webhook_url: 'https://127.0.0.1/latest', webhook_secret_env: '' },
		post: async () => {
			called = true;
			return { status: 200, body: 'no', headers: new Headers() };
		},
	}), {
		email: 'ada@example.com',
		name: 'Ada\u0000',
		summary: 'Custom installation for a shop.',
		page: 'https://www.example.test/contact',
		channel: 'chat',
		userText: 'I am ada@example.com and I need a custom installation',
		ip: '203.0.113.7',
	});
	assert.equal(called, false);
	assert.equal(result.outcome.saved, true);
	assert.equal(result.outcome.delivered, false);
	assert.match(result.outcome.message, /contact page/);
	const rows = await db.all('SELECT name, page_url, channel FROM leads');
	assert.equal(rows[0].name, 'Ada');
	assert.equal(rows[0].page_url, 'https://www.example.test/contact');
	assert.equal(rows[0].channel, 'chat');
});

test('a corrected phone is sent again, and a missing named secret is not sent unsigned', async () => {
	let posts = 0;
	const { db, cache } = await freshDb();
	const { Limits } = await import('../src/limits.ts');
	const limits = new Limits(cache, 'example');
	const post = async () => {
		posts++;
		return { status: 200, body: '{}', headers: new Headers() };
	};
	const shared = {
		leads: { enabled: true, owner_email: '', webhook_url: HOOK, webhook_secret_env: '' },
		env: { DOORMAN_LEAD_WEBHOOK_SECRET: SECRET },
		post,
		guard: async () => null,
	};
	const base = { email: 'ada@example.com', summary: 'Needs a callback.', channel: 'voice' as const, ip: '203.0.113.20' };
	const first = await submitLead(deps(db, cache, limits, shared), { ...base, phone: '+1 555 0100' });
	const corrected = await submitLead(deps(db, cache, limits, shared), { ...base, phone: '+1 555 0199' });
	assert.equal(first.outcome.delivered, true);
	assert.equal(corrected.outcome.delivered, true);
	assert.equal(posts, 2);
	const rows = await db.all('SELECT phone FROM leads ORDER BY id');
	assert.deepEqual(rows.map((row) => row.phone), ['+1 555 0100', '+1 555 0199']);

	posts = 0;
	const skipped = await submitLead(deps(db, cache, limits, {
		leads: { enabled: true, owner_email: '', webhook_url: HOOK, webhook_secret_env: 'ACME_LEAD_SECRET' },
		env: {},
		post,
		guard: async () => null,
	}), { ...base, phone: '+1 555 0101', summary: 'A different callback.' });
	assert.equal(skipped.outcome.saved, true);
	assert.equal(skipped.outcome.delivered, false);
	assert.equal(posts, 0);
});

test('the widget confirms a sent request in chat and answers capture_lead on both voice sockets', () => {
	const widget = readFileSync(new URL('../public/assets/widget.js', import.meta.url), 'utf8');
	assert.match(widget, /capture_lead/);
	assert.match(widget, /pageUrl\(\)/);
	assert.match(widget, /location\.origin \+ location\.pathname/);
	assert.match(widget, /cfg\.leads \? \{ page: pageUrl\(\) \}/);
	assert.match(widget, /noteLead/);
	assert.match(widget, /cfg\.rest \+ 'leads'/);
	assert.match(widget, /data\.delivered && t\.sent/);
	const embed = readFileSync(new URL('../src/app.ts', import.meta.url), 'utf8');
	assert.match(embed, /Your request was sent/);
	assert.match(embed, /Your request was saved/);
});

test('lead settings parse and a global inbox is not required for the default', () => {
	const [parsed] = sitesFromEnv(JSON.stringify([{
		id: 'acme',
		domain: 'agent.acme.test',
		website: 'https://www.acme.test/',
		name: 'Acme',
		leads: { owner_email: 'Hello@Acme.Test', webhook_url: 'https://hooks.acme.test/lead', webhook_secret_env: 'ACME_LEAD_SECRET' },
	}]), false, {});
	assert.equal(parsed.leads.enabled, true);
	assert.equal(parsed.leads.owner_email, 'hello@acme.test');
	assert.equal(parsed.leads.webhook_url, 'https://hooks.acme.test/lead');
	assert.equal(parsed.leads.webhook_secret_env, 'ACME_LEAD_SECRET');
	const [local] = sitesFromEnv(JSON.stringify([{
		id: 'acme',
		domain: 'agent.acme.test',
		website: 'http://127.0.0.1:8080/',
		name: 'Acme',
		origins: ['http://127.0.0.1:8080'],
		leads: { webhook_url: 'http://127.0.0.1:9/lead' },
	}]), true, {});
	assert.equal(local.leads.webhook_url, 'http://127.0.0.1:9/lead');
});

function deps(db: LeadDeps['db'], cache: LeadDeps['cache'], limits: LeadDeps['limits'], extra: Partial<LeadDeps>): LeadDeps {
	return {
		db,
		cache,
		limits,
		siteId: 'example',
		siteName: 'Example',
		origins: ['https://www.example.test'],
		leads: { enabled: true, owner_email: '', webhook_url: '', webhook_secret_env: '' },
		env: {},
		...extra,
	};
}
