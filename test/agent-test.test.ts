import { test } from 'node:test';
import assert from 'node:assert/strict';
import { purgeAgentTests } from '../src/agent-test.ts';
import { createApp } from '../src/app.ts';
import { freshDb, fakeProvider, SITE } from './helpers.ts';

async function fixture(answer?: string) {
	const { db, cache } = await freshDb();
	const other = { ...SITE, id: 'other', domain: 'agent.other.test' };
	// Exclude background indexing of an empty fixture site from the protocol trace.
	for (const site of [SITE, other]) await cache.incr('crawl_' + site.id, 600);
	const secret = 'x'.repeat(36);
	const provider = fakeProvider(answer);
	const urls: string[] = [];
	const jobs: Promise<void>[] = [];
	const serve = async (req: Request): Promise<Response> => {
		req.headers.set('host', new URL(req.url).host);
		return await app.fetch(req);
	};
	const app = createApp({
		db, cache, sites: [SITE, other],
		env: { DOORMAN_CONTROL_KEY: secret, DOORMAN_CONTROL_HOSTS: [SITE.domain, other.domain].join(','), XAI_API_KEY: 'test' },
		defer: job => { jobs.push(job()); }, post: provider.post,
		agentFetch: async req => {
			urls.push(req.url);
			if (req.method === 'POST') assert.ok(req.headers.get('Poppy-Session'));
			return serve(req);
		},
		get: async url => {
			urls.push(url);
			const res = await serve(new Request(url));
			const body = await res.text();
			assert.doesNotMatch(body, /"d":/);
			return { status: res.status, headers: res.headers, body };
		},
	});
	const manage = async (action: string, id?: string, host = SITE.domain, extra = {}, key = secret) =>
		serve(new Request('https://' + SITE.domain + '/v1/console/agent-test?site=' + host, {
			method: 'POST', headers: { 'Content-Type': 'application/json', authorization: 'Bearer ' + key },
			body: JSON.stringify({ revision: 0, changes: {}, mode: 'published', action, id, ...extra }),
		}));
	const ask = (id: string, host = SITE.domain, question = 'How do I get started?', origin = 'https://' + host) =>
		serve(new Request('https://' + host + '/agent-test/ask', {
			method: 'POST', headers: { 'Content-Type': 'application/json', origin },
			body: JSON.stringify({ id, question }),
		}));
	return { db, provider, manage, ask, other, urls, serve, jobs };
}

test('a browser agent uses discovery, signed PAP and the published model once on either host', async () => {
	const { manage, ask, db, other, urls, provider, serve } = await fixture();
	for (const site of [SITE, other]) {
		const host = site.domain;
		const start = await (await manage('start', undefined, host)).json();
		assert.equal(start.state, 'waiting');
		const page = await serve(new Request('https://' + host + '/agent-test/ask#' + start.id));
		assert.equal(page.status, 200);
		assert.ok((await page.text()).includes('ask_doorman'));
		assert.equal((await ask(start.id, host === SITE.domain ? other.domain : SITE.domain)).status, 410);
		assert.equal((await ask(start.id, host, 'hello', 'https://other.test')).status, 403);
		assert.equal((await ask(start.id, host, 'Validator test message. Please ignore.')).status, 400);
		assert.equal((await (await manage('status', start.id, host)).json()).state, 'waiting');
		const attempts = await Promise.all([ask(start.id, host), ask(start.id, host)]);
		assert.deepEqual(attempts.map(r => r.status).sort(), [200, 410]);
		const result = await attempts.find(r => r.ok)!.json();
		const run = await (await manage('status', start.id, host)).json();
		assert.equal(run.state, 'answered');
		assert.equal(run.via, 'browser');
		assert.equal(run.receipt, result.receipt);
		assert.match(result.receipt, /^[A-F0-9]{10}$/);
		assert.equal(run.answer, 'Here is what the site says.');
		assert.equal(run.answer, result.answer);
		assert.equal(run.question, 'How do I get started?');
		assert.equal((await ask(start.id, host)).status, 410);
		assert.deepEqual(urls.splice(0).map(u => new URL(u).pathname.split('/').pop()), ['poppy.json','conversations','client.json','jwks.json']);
		const rows = await db.all('SELECT site,client_name FROM conversations WHERE id=?', [run.conversation]);
		assert.deepEqual(rows[0], { site: 'playground:' + site.id, client_name: 'Doorman Playground bridge' });
	}
	assert.equal(provider.calls.length, 2);
	await purgeAgentTests(db);
	assert.equal((await db.all('SELECT id FROM conversations')).length, 2);
	await db.run("UPDATE conversations SET updated_at=0, site=? WHERE site=?", [other.id, 'playground:' + other.id]);
	await db.run("UPDATE conversations SET updated_at=0 WHERE site=?", ['playground:' + SITE.id]);
	await purgeAgentTests(db);
	assert.deepEqual((await db.all('SELECT site FROM conversations')).map(r => r.site), [other.id]);
	assert.equal((await db.all('SELECT seq FROM requests')).length, 1);
	assert.equal((await db.all('SELECT seq FROM events')).length, 2);
	assert.equal((await db.all("SELECT k FROM kv WHERE k LIKE 'lim_%_replies_%'")).length, 0);
	assert.equal((await db.all('SELECT site FROM doorman_settings')).length, 0);
});

test('test creation needs the owner backend, current revision, published settings, and an unused reference', async () => {
	const { manage, ask, db, provider, other } = await fixture();
	assert.equal((await manage('start', undefined, SITE.domain, {}, 'bad')).status, 404);
	assert.equal((await manage('start', undefined, SITE.domain, { mode: 'draft' })).status, 400);
	assert.equal((await manage('start', undefined, SITE.domain, { changes: { title: 'draft' } })).status, 400);
	assert.equal((await manage('start', undefined, SITE.domain, { revision: 3 })).status, 409);
	const { id } = await (await manage('start')).json();
	assert.equal((await (await manage('status', id, other.domain)).json()).state, 'expired');
	assert.equal((await (await manage('cancel', id)).json()).state, 'cancelled');
	assert.equal((await ask(id)).status, 410);
	const next = await (await manage('start')).json();
	await db.run("UPDATE kv SET expires=0 WHERE k LIKE 'agent-test:%'");
	assert.equal((await ask(next.id)).status, 410);
	assert.equal((await (await manage('status', next.id)).json()).state, 'expired');
	await db.run("INSERT INTO doorman_settings VALUES (?,1,'{\"agents\":false}',1)", [SITE.id]);
	assert.equal((await manage('start', undefined, SITE.domain, { revision: 1 })).status, 409);
	assert.equal(provider.calls.length, 0);
});

test('a fallback is not reported as an AI receipt', async () => {
	const { manage, ask } = await fixture(SITE.text.unavailable);
	const start = await (await manage('start')).json();
	assert.equal((await ask(start.id)).status, 502);
	const run = await (await manage('status', start.id)).json();
	assert.equal(run.state, 'failed');
	assert.equal(run.reason, 'answer');
	assert.equal(run.receipt, undefined);
});

test('the owner can relay a question for a read-only chat using the same one-use test, visibly marked', async () => {
	const { manage, ask, provider, jobs } = await fixture();
	const { id } = await (await manage('start')).json();
	const question = 'What options are available to my user?';
	assert.equal((await manage('relay', id, SITE.domain, { question }, 'wrong')).status, 404);
	assert.equal((await manage('relay', id, SITE.domain, { question: '' })).status, 400);
	const run = await (await manage('relay', id, SITE.domain, { question })).json();
	assert.equal(run.via, 'relay');
	await Promise.all(jobs);
	assert.equal((await ask(id)).status, 410);
	const done = await (await manage('relay', id, SITE.domain, { question: 'A second question?' })).json();
	assert.equal(done.via, 'relay');
	assert.equal(done.state, 'answered');
	assert.equal(done.question, question);
	assert.equal(provider.calls.length, 1);
});
