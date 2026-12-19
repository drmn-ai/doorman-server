import { test } from 'node:test';
import assert from 'node:assert/strict';
import { testApp, SITE } from './helpers.ts';

const other = { ...SITE, id: 'second', domain: 'second.example.test', name: 'Second' };
const key = 'test-key-for-controls-only-000000000000000';
const env = {
	DOORMAN_PUBLISH: 'enabled',
	DOORMAN_CONTROL_HOSTS: SITE.domain + ',' + other.domain,
	DOORMAN_CONTROL_KEY: key,
};

test('management is opt-in, site scoped and excludes private configuration', async () => {
	const { call, app } = await testApp({ sites: [SITE, other], env });
	const headers = { Authorization: 'Bearer ' + key };
	const path = '/v1/console';
	assert.equal((await call('GET', path)).status, 404);
	assert.equal((await call('GET', path + '?site=unknown', undefined, headers)).status, 404);
	const initial = await call('GET', path, undefined, headers);
	assert.equal(initial.status, 200);
	assert.equal(initial.headers.get('access-control-allow-origin'), null);
	assert.equal(initial.json.revision, 0);
	assert.doesNotMatch(JSON.stringify(initial.json), /api_key|webhook|owner_email|test-key/);
	const save = (changes: object, revision = 0) => call('POST', path, { changes, revision }, headers);
	for (const changes of [
		{ ai: {} },
		{ website: 'https://example.org' },
		{ title: '' },
		{ invite_delay: 121 },
		{ daily_replies: SITE.limits.daily_replies + 1 },
		{ voice: 0 },
	])
		assert.equal((await save(changes)).status, 400);
	assert.equal((await save({ title: 'First only', agents: false, position: 'middle-left', voice: false })).status, 200);
	assert.equal((await save({ chat: false })).status, 409);
	assert.equal((await call('GET', '/.well-known/poppy.json')).status, 404);
	const embed = async (host: string) =>
		(await app.fetch(new Request('https://' + host + '/embed.js', { headers: { Host: host } }))).text();
	assert.match(await embed(SITE.domain), /First only/);
	assert.doesNotMatch(await embed(other.domain), /First only/);
	assert.equal((await call('GET', path + '?site=' + other.domain, undefined, headers)).json.revision, 0);
	assert.equal((await save({ title: SITE.text.title, agents: true }, 1)).status, 200);
	assert.equal((await call('GET', '/.well-known/poppy.json')).status, 200);
	assert.doesNotMatch(await embed(SITE.domain), /First only/);
});

test('one aggregate per successful chat or voice grant, no sample traffic', async () => {
	const { call, jobs } = await testApp({ env });
	const headers = { Authorization: 'Bearer ' + key };
	const origin = { Origin: SITE.origins[0] };
	assert.equal((await call('POST', '/v1/chat', { messages: [{ role: 'user', content: 'Hi' }] }, origin)).status, 200);
	assert.equal((await call('POST', '/v1/voice/session', {}, origin)).status, 200);
	assert.equal((await call('POST', '/v1/chat', {})).status, 403);
	await Promise.all(jobs);
	const response = await call('GET', '/v1/console', undefined, headers);
	const usage = response.json.usage as { rows: { kind: string; total: number }[]; replies: number; voice: number };
	assert.deepEqual(usage.rows.map((r) => r.kind).sort(), ['chat', 'voice']);
	assert.equal(usage.replies, 1);
	assert.equal(usage.voice, 1);
});

test('the control key is read-only unless publishing is explicitly enabled', async () => {
	const { call } = await testApp({ env: { ...env, DOORMAN_PUBLISH: undefined } });
	const headers = { Authorization: 'Bearer ' + key };
	assert.equal((await call('GET', '/v1/console', undefined, headers)).status, 200);
	assert.equal((await call('POST', '/v1/console', { revision: 0, changes: { chat: false } }, headers)).status, 403);
});
