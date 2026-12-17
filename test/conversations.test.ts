import { test } from 'node:test';
import assert from 'node:assert/strict';
import { testApp } from './helpers.ts';
import { TEST_REPLY, isTestMessage } from '../src/core/conversations.ts';

const text = (t: string) => ({ author: { type: 'agent' }, text: t });

test('poppy.json names the agent host and the endpoint', async () => {
	const { app } = await testApp();
	const res = await app.fetch(new Request('https://agent.example.test/.well-known/poppy.json', { headers: { Host: 'agent.example.test' } }));
	assert.equal(res.status, 200);
	const doc = await res.json() as Record<string, any>;
	assert.equal(doc.organization.domain, 'agent.example.test');
	assert.deepEqual(doc.auth, { disabled: true });
	assert.equal(doc.agent.protocols[0].endpoint, 'https://agent.example.test/v1/conversations');
});

test('an unknown host gets nothing', async () => {
	const { app } = await testApp();
	const res = await app.fetch(new Request('https://other.test/.well-known/poppy.json', { headers: { Host: 'other.test' } }));
	assert.equal(res.status, 404);
});

test('a conversation gets a reply from the AI, with the reply cap and low effort on Grok', async () => {
	const { call, provider } = await testApp();
	const res = await call('POST', '/v1/conversations?wait=5', { id: 'req-1', message: text('What services do you offer?') });
	assert.equal(res.status, 201);
	const messages = (res.json.events as any[]).filter((e) => e.type === 'message');
	assert.equal(messages.length, 2);
	assert.equal(messages[1].message.role, 'company');
	assert.equal(messages[1].message.text, 'Here is what the site says.');
	assert.equal(messages[1].message.as_of_request, 'req-1');
	assert.equal(res.json.working, false);
	const sent = provider.calls[0].json;
	assert.equal(sent.max_tokens, 1500);
	assert.equal(sent.reasoning_effort, 'low');
	assert.match(String((sent.messages as any[])[1].content), /^\[The user's personal agent\] What services/);
});

test("validator test messages get a fixed answer and don't call the AI", async () => {
	const { call, provider } = await testApp();
	const res = await call('POST', '/v1/conversations?wait=5', { id: 'req-t', message: text('Validator test message. Please ignore.') });
	const last = (res.json.events as any[]).at(-1);
	assert.equal(last.message.text, TEST_REPLY);
	assert.equal(provider.calls.length, 0);
	assert.ok(isTestMessage('', { validator_test: true }));
	assert.ok(!isTestMessage('Hello'));
});

test('a retried request returns the same conversation; a changed one conflicts', async () => {
	const { call } = await testApp();
	const first = await call('POST', '/v1/conversations', { id: 'req-2', message: text('Hello') });
	assert.equal(first.status, 201);
	const again = await call('POST', '/v1/conversations', { id: 'req-2', message: text('Hello') });
	assert.equal(again.json.conversation_id, first.json.conversation_id);
	const changed = await call('POST', '/v1/conversations', { id: 'req-2', message: text('Hi') });
	assert.equal(changed.status, 409);
	assert.equal(changed.json.error, 'request_id_conflict');
});

test('events page with a cursor, and answer without wait in the background', async () => {
	const { call, jobs } = await testApp();
	const start = await call('POST', '/v1/conversations', { id: 'req-3', message: text('Hello') });
	await Promise.all(jobs);
	const id = start.json.conversation_id as string;
	const all = await call('GET', `/v1/conversations/${id}/events`);
	assert.equal((all.json.events as any[]).length, 2);
	const after = await call('GET', `/v1/conversations/${id}/events?cursor=${all.json.cursor}`);
	assert.equal((after.json.events as any[]).length, 0);
	const bad = await call('GET', `/v1/conversations/${id}/events?cursor=nope`);
	assert.equal(bad.json.error, 'invalid_cursor');
});

test('handoff finds no one and says so; close ends it', async () => {
	const { call } = await testApp();
	const start = await call('POST', '/v1/conversations?wait=5', { id: 'req-4', message: text('Hello') });
	const id = start.json.conversation_id as string;
	const handoff = await call('POST', `/v1/conversations/${id}/handoff?wait=5`, { id: 'req-5' });
	const messages = (handoff.json.events as any[]).filter((e) => e.type === 'message');
	assert.match(messages.at(-1).message.text, /No one is available/);
	assert.equal(handoff.json.handoff, 'none');
	const close = await call('POST', `/v1/conversations/${id}/close?wait=1`, { id: 'req-6' });
	assert.equal(close.json.closed, true);
	const late = await call('POST', `/v1/conversations/${id}/messages`, { id: 'req-7', message: text('Still there?') });
	assert.equal(late.status, 409);
	assert.equal(late.json.error, 'conversation_closed');
});

test('bad requests get protocol errors', async () => {
	const { call } = await testApp();
	assert.equal((await call('POST', '/v1/conversations', '{nope')).json.error, 'invalid_request');
	assert.equal((await call('POST', '/v1/conversations', { id: 'x', message: { text: 'no author' } })).json.error, 'invalid_request');
	assert.equal((await call('GET', '/v1/conversations/cnv_missing/events')).status, 404);
	const token = await call('POST', '/v1/conversations', { id: 'y', message: text('Hi') }, { Authorization: 'Bearer abc' });
	assert.equal(token.status, 401);
});

test('a Session is refused for another audience, and each jti is accepted once', async () => {
	const { app, agent } = await testApp();
	const url = 'https://agent.example.test/v1/conversations';
	const body = JSON.stringify({ id: 'req-8', message: text('Hi') });
	const wrong = await app.fetch(new Request(url, { method: 'POST', body, headers: { Host: 'agent.example.test', 'Poppy-Version': '1.0', 'Poppy-Session': agent.session('https://www.example.test', 'POST', url) } }));
	assert.equal(wrong.status, 400);
	assert.equal(((await wrong.json()) as any).error, 'invalid_session');
	const session = agent.session('https://agent.example.test', 'POST', url);
	const ok = await app.fetch(new Request(url, { method: 'POST', body, headers: { Host: 'agent.example.test', 'Poppy-Version': '1.0', 'Poppy-Session': session } }));
	assert.equal(ok.status, 201);
	const replay = await app.fetch(new Request(url, { method: 'POST', body, headers: { Host: 'agent.example.test', 'Poppy-Version': '1.0', 'Poppy-Session': session } }));
	assert.equal(replay.status, 400);
});

test("a site's main host may publish its own poppy.json: Sessions for that host are accepted too", async () => {
	const { SITE } = await import('./helpers.ts');
	const site = { ...SITE, main_domain: 'www.example.test' };
	const { app, agent } = await testApp({ sites: [site] });
	const url = 'https://agent.example.test/v1/conversations';
	const send = (audience: string, id: string) => app.fetch(new Request(url, {
		method: 'POST',
		body: JSON.stringify({ id, message: text('Hi') }),
		headers: { Host: 'agent.example.test', 'Poppy-Version': '1.0', 'Poppy-Session': agent.session(audience, 'POST', url) },
	}));
	assert.equal((await send('https://www.example.test', 'req-main')).status, 201);
	assert.equal((await send('https://agent.example.test', 'req-agent')).status, 201);
	const other = await send('https://example.test', 'req-other');
	assert.equal(other.status, 400);
	const refused = (await other.json()) as any;
	assert.equal(refused.error, 'invalid_session');
	assert.equal(refused.error_description, 'aud must be https://agent.example.test or https://www.example.test.');
	// The agent host's own document still names the agent host, as PAP requires of the host that serves it.
	const doc = await (await app.fetch(new Request('https://agent.example.test/.well-known/poppy.json', { headers: { Host: 'agent.example.test' } }))).json() as Record<string, any>;
	assert.equal(doc.organization.domain, 'agent.example.test');
});
