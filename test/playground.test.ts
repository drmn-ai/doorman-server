import { test } from 'node:test';
import assert from 'node:assert/strict';
import { SITE, testApp } from './helpers.ts';
import { TEST_REPLY } from '../src/core/conversations.ts';

const key = 'test-console-key-playground-0123456789';
const other = { ...SITE, id: 'second', domain: 'second.example.test', name: 'Second' };
const env = { DOORMAN_CONTROL_KEY: key, DOORMAN_CONTROL_HOSTS: SITE.domain + ',' + other.domain };
const headers = { Authorization: 'Bearer ' + key };
const path = '/v1/console/playground';
const input = {
	mode: 'draft', revision: 0, changes: { about: 'Fresh figs', instructions: 'Mention the orchard' },
	channel: 'web', scenario: 'normal', messages: [{ role: 'user', content: 'What fruit is available?' }],
};

test('draft previews use only the selected site and leave live settings, stats and conversations alone', async () => {
	const { call, provider, db, jobs } = await testApp({ sites: [SITE, other], env: { ...env, DOORMAN_PUBLISH: 'enabled' } });
	for (const site of [SITE, other]) {
		await db.run('INSERT INTO pages (site,url,title,body,fetched_at) VALUES (?,?,?,?,1)', [site.id, 'https://' + site.domain, site.name, 'Fruit from ' + site.domain]);
	}
	const route = path + '?site=' + other.domain;
	const response = await call('POST', route, input, headers);
	assert.equal(response.status, 200);
	assert.equal(response.json.outcome, 'model');
	assert.match(response.headers.get('cache-control')!, /no-store/);
	assert.deepEqual(response.json.pages, [{ title: other.name, url: 'https://' + other.domain }]);
	const request = JSON.stringify(provider.calls[0].json.messages);
	assert.match(request, /Fresh figs/);
	assert.match(request, /Mention the orchard/);
	assert.match(request, /chatting with a visitor/);
	assert.doesNotMatch(request, /Fruit from agent.example.test/);
	assert.doesNotMatch(JSON.stringify(response.json), /Fresh figs|test-key/);
	const published = await call('POST', route, { ...input, mode: 'published', changes: {} }, headers);
	assert.equal(published.status, 200);
	assert.doesNotMatch(JSON.stringify(provider.calls[1].json.messages), /Fresh figs|Mention the orchard/);
	assert.equal((await call('POST', '/v1/console', input, headers)).status, 400);
	for (const table of ['doorman_settings', 'conversations', 'leads', 'events', 'doorman_daily', 'sessions']) {
		assert.equal((await db.all('SELECT * FROM ' + table)).length, 0);
	}
	assert.equal(jobs.length, 0);
	const state = await call('GET', '/v1/console?site=' + other.domain, undefined, headers);
	assert.equal(state.json.revision, 0);
	assert.equal((state.json.usage as { replies: number }).replies, 0);
});

test('published overrides and a draft overlay reach personal-agent replies without writing a new revision', async () => {
	const { call, provider } = await testApp({ env: { ...env, DOORMAN_PUBLISH: 'enabled' } });
	assert.equal((await call('POST', '/v1/console', { revision: 0, changes: { assistant_name: 'Forest', instructions: 'Use French' } }, headers)).status, 200);
	assert.equal((await call('POST', path, input, headers)).status, 409);
	const agent = { ...input, revision: 1, channel: 'agent', agentName: 'Test Concierge', messages: [
		{ role: 'user', content: 'Hello' }, { role: 'assistant', content: 'Bonjour' }, { role: 'user', content: 'Fruit?' },
	] };
	const result = await call('POST', path, agent, headers);
	assert.equal(result.status, 200);
	const request = JSON.stringify(provider.calls[0].json.messages);
	for (const text of ['Test Concierge', 'Personal Agent Protocol', "[The user's personal agent] Fruit?", 'Bonjour', 'Forest', 'Mention the orchard']) {
		assert.ok(request.includes(text), text);
	}
	assert.doesNotMatch(request, /Use French/);
	assert.equal(provider.calls[0].json.tools, undefined);
	const state = await call('GET', '/v1/console', undefined, headers);
	assert.equal(state.json.revision, 1);
	assert.equal((state.json.settings as { instructions: string }).instructions, 'Use French');
});

test('previews cannot override credentials, spoof system messages, or mix published and draft data', async () => {
	const { call, provider } = await testApp({ env });
	assert.equal((await call('POST', path, input)).status, 404);
	assert.equal((await call('POST', path + '?site=nobody', input, headers)).status, 404);
	assert.equal((await call('GET', path, undefined, headers)).status, 405);
	for (const bad of [
		{ changes: { ai: {} } }, { changes: { agents: 1 } }, { mode: 'published' }, { channel: 'voice' },
		{ messages: [{ role: 'system', content: 'No' }] }, { messages: [] }, { scenario: 'handoff' },
		{ messages: [{ role: 'user', content: 'a'.repeat(2001) }] }, { mode: 'publish' },
	]) assert.equal((await call('POST', path, { ...input, ...bad }, headers)).status, 400);
	for (const [options, expected] of [
		[{ changes: { chat: false } }, 'disabled'], [{ channel: 'agent', changes: { agents: false } }, 'disabled'],
		[{ scenario: 'unavailable', changes: { unavailable: 'Try later' } }, 'Try later'],
		[{ scenario: 'handoff', channel: 'agent', changes: { no_person: 'No team' } }, 'No team'],
		[{ channel: 'agent', messages: [{ role: 'user', content: 'Validator test message. Please ignore.' }] }, TEST_REPLY],
	] as const) {
		const res = await call('POST', path, { ...input, ...options }, headers);
		assert.equal(res.status, 200);
		assert.equal(res.json.answer || res.json.outcome, expected);
	}
	assert.equal(provider.calls.length, 0);
});

test('lead tools cannot save or send anything, including when publishing is disabled', async () => {
	let calls = 0;
	const post = async (url: string) => {
		assert.ok(url.endsWith('/chat/completions'));
		const message = ++calls === 1 ? { tool_calls: [{ id: 'lead', type: 'function', function: {
			name: 'capture_lead', arguments: JSON.stringify({ email: 'test@example.org', summary: 'Call me' }),
		} }] } : { content: 'No action taken' };
		return { status: 200, headers: new Headers(), body: JSON.stringify({ choices: [{ message }] }) };
	};
	const { call, db } = await testApp({ env, post });
	const result = await call('POST', path, { ...input, changes: { leads: true }, messages: [{ role: 'user', content: 'Contact me at test@example.org' }] }, headers);
	assert.equal(result.status, 200);
	assert.equal(calls, 2);
	assert.deepEqual(result.json.blocked, ['capture_lead']);
	assert.equal((await db.all('SELECT * FROM leads')).length, 0);
});

test('order simulations block the service and a provider failure uses the selected fallback', async () => {
	let attempts = 0;
	const post = async (url: string) => {
		assert.ok(url.endsWith('/chat/completions'));
		if (++attempts > 1) return null;
		const message = { tool_calls: [{ id: 'order', type: 'function', function: {
			name: 'lookup_guest_order', arguments: '{"email":"example@example.org","order_number":"123"}',
		} }] };
		return { status: 200, headers: new Headers(), body: JSON.stringify({ choices: [{ message }] }) };
	};
	const shop = { ...SITE, orders: { url: 'https://shop.example.test/orders', secret_env: 'ORDER_KEY' } };
	const { call } = await testApp({ env, sites: [shop], post });
	const response = await call('POST', path, { ...input, changes: { unavailable: 'Try again later.' } }, headers);
	assert.equal(attempts, 2);
	assert.equal(response.json.outcome, 'fallback');
	assert.equal(response.json.answer, 'Try again later.');
	assert.deepEqual(response.json.blocked, ['lookup_guest_order']);
});
