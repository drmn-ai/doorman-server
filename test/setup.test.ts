import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { sitesFromEnv } from '../src/sites.ts';
import {
	aliasesValue,
	checkField,
	checkVercelHost,
	envLine,
	newSalt,
	normalizeWebsite,
	sitesValue,
	splitList,
	suggestDomain,
	suggestId,
	suggestOrigins,
	type SiteAnswers,
} from '../scripts/setup-sites.ts';

const SCRIPT = fileURLToPath(new URL('../scripts/setup.ts', import.meta.url));

const ANSWERS: SiteAnswers = {
	name: 'Acme Coffee',
	website: 'https://acme-coffee.example/',
	domain: 'agent.acme-coffee.example',
	id: 'acme-coffee',
	origins: ['https://acme-coffee.example', 'https://www.acme-coffee.example'],
	greeting: '',
	instructions: '',
	voice: true,
};

function run(args: string[], input = '', env: Record<string, string | undefined> = {}) {
	const result = spawnSync(process.execPath, [SCRIPT, ...args], {
		input,
		encoding: 'utf8',
		env: { ...process.env, DOORMAN_SITES: undefined, FORCE_COLOR: undefined, ...env },
	});
	return { code: result.status, out: result.stdout + result.stderr };
}

test('suggestions follow the website and the name', () => {
	assert.equal(normalizeWebsite('acme-coffee.example'), 'https://acme-coffee.example/');
	assert.equal(normalizeWebsite(' https://www.acme-coffee.example '), 'https://www.acme-coffee.example/');
	assert.equal(normalizeWebsite('https://acme-coffee.example/shop'), 'https://acme-coffee.example/shop');
	assert.equal(suggestDomain('https://www.acme-coffee.example/'), 'agent.acme-coffee.example');
	assert.equal(suggestId('Café Acme & Co.'), 'cafe-acme-co');
	assert.deepEqual(suggestOrigins('https://www.acme-coffee.example/'), ['https://www.acme-coffee.example', 'https://acme-coffee.example']);
	assert.deepEqual(suggestOrigins('https://acme-coffee.example/'), ['https://acme-coffee.example', 'https://www.acme-coffee.example']);
	assert.deepEqual(suggestOrigins('https://shop.acme-coffee.example/'), ['https://shop.acme-coffee.example']);
	assert.deepEqual(splitList(' a, b  c,'), ['a', 'b', 'c']);
});

test('a name check ignores a bad Deepgram setting inherited from the environment', () => {
	const previousProvider = process.env.DOORMAN_VOICE_PROVIDER;
	const previousEndpoint = process.env.DEEPGRAM_ENDPOINT;
	process.env.DOORMAN_VOICE_PROVIDER = 'deepgram';
	process.env.DEEPGRAM_ENDPOINT = 'https://not-a-socket.example/v1/agent/converse';
	try {
		assert.equal(checkField('name', 'Acme Coffee'), null);
	} finally {
		if (previousProvider === undefined) {
			delete process.env.DOORMAN_VOICE_PROVIDER;
		} else {
			process.env.DOORMAN_VOICE_PROVIDER = previousProvider;
		}
		if (previousEndpoint === undefined) {
			delete process.env.DEEPGRAM_ENDPOINT;
		} else {
			process.env.DEEPGRAM_ENDPOINT = previousEndpoint;
		}
	}
});

test('each answer is checked with the server rules', () => {
	assert.equal(checkField('website', 'https://acme-coffee.example/'), null);
	assert.match(checkField('website', 'http://acme-coffee.example/') ?? '', /must start with https:\/\//);
	assert.equal(checkField('website', 'http://localhost:8080/', true), null);
	assert.match(checkField('domain', 'https://agent.acme-coffee.example') ?? '', /no scheme or path/);
	assert.match(checkField('id', 'Acme') ?? '', /a-z, 0-9 and -/);
	assert.match(checkField('origins', ['https://acme-coffee.example/']) ?? '', /scheme and host alone/);
	assert.match(checkField('name', '') ?? '', /must not be empty/);
	assert.match(checkField('id', 'acme-coffee', false, [ANSWERS]) ?? '', /already used/);
	assert.match(checkField('domain', 'Agent.Acme-Coffee.example', false, [ANSWERS]) ?? '', /already used/);
	assert.equal(checkVercelHost('acme-doorman.vercel.app'), null);
	assert.notEqual(checkVercelHost('https://acme-doorman.vercel.app'), null);
});

test('the value keeps only what differs from the defaults, and the server reads it back', () => {
	const { value, parsed } = sitesValue([ANSWERS, { ...ANSWERS, id: 'beta', domain: 'agent.beta.example', name: 'Beta', voice: false, greeting: 'Hello!', instructions: 'Be brief.' }]);
	assert.deepEqual(JSON.parse(value), [
		{ id: 'acme-coffee', domain: 'agent.acme-coffee.example', website: 'https://acme-coffee.example/', name: 'Acme Coffee', origins: ['https://acme-coffee.example', 'https://www.acme-coffee.example'] },
		{ id: 'beta', domain: 'agent.beta.example', website: 'https://acme-coffee.example/', name: 'Beta', origins: ['https://acme-coffee.example', 'https://www.acme-coffee.example'], instructions: 'Be brief.', voice: false, text: { greeting: 'Hello!' } },
	]);
	assert.deepEqual(sitesFromEnv(value, false), parsed);
	assert.equal(parsed[1].text.greeting, 'Hello!');
	assert.equal(aliasesValue('Acme-Doorman.vercel.app', 'acme-coffee'), '{"acme-doorman.vercel.app":"acme-coffee"}');
	assert.match(newSalt(), /^[0-9a-f]{64}$/);
	assert.equal(envLine('X', '{"c":"#fff"}'), `X='{"c":"#fff"}'`);
	assert.equal(envLine('X', "Don't"), 'X=`Don\'t`');
	assert.equal(envLine('X', "Don't `x`"), null);
});

test('npm run setup asks, re-asks a bad answer, and prints values the server accepts', () => {
	const answers = ['Acme Coffee', 'http://acme-coffee.example', 'acme-coffee.example', '', '', '', '', '', 'n', 'n', 'acme-doorman.vercel.app'];
	const { code, out } = run([], answers.join('\n') + '\n');
	assert.equal(code, 0, out);
	assert.match(out, /website must start with https:\/\//);
	const lines = out.split('\n');
	const sites = lines[lines.indexOf(lines.find((l) => l.startsWith('DOORMAN_SITES '))!) + 1];
	assert.deepEqual(JSON.parse(sites), [{ id: 'acme-coffee', domain: 'agent.acme-coffee.example', website: 'https://acme-coffee.example/', name: 'Acme Coffee', origins: ['https://acme-coffee.example', 'https://www.acme-coffee.example'], voice: false }]);
	assert.equal(sitesFromEnv(sites, false)[0].voice, false);
	assert.ok(lines.includes('{"acme-doorman.vercel.app":"acme-coffee"}'));
	assert.match(out, /<script src="https:\/\/agent\.acme-coffee\.example\/embed\.js" defer><\/script>/);
	assert.match(out, /^VISITOR_SALT='[0-9a-f]{64}'$/m);
});

test('setup stops cleanly when the answers run out', () => {
	const { code, out } = run([], 'Acme Coffee\n');
	assert.equal(code, 1);
	assert.match(out, /nothing was printed/);
});

test('--check reports a good value, a bad one, and an empty one', () => {
	const good = JSON.stringify([{ id: 'acme', domain: 'agent.acme.example', website: 'https://acme.example/', name: 'Acme' }]);
	let r = run(['--check', good]);
	assert.equal(r.code, 0, r.out);
	assert.match(r.out, /valid: 1 site/);
	assert.match(r.out, /answers on +https:\/\/agent\.acme\.example/);
	assert.match(r.out, /leads +on, saved in the database/);

	r = run(['--check', '-'], good);
	assert.equal(r.code, 0, r.out);

	// Leading spaces put the two bytes of "é" on either side of the 64 KiB pipe chunk boundary.
	const accented = JSON.stringify([{ id: 'cafe', domain: 'agent.cafe.example', website: 'https://café.example/', name: 'Café' }]);
	const padding = 65536 - Buffer.byteLength(accented.slice(0, accented.indexOf('é'))) - 1;
	r = run(['--check', '-'], ' '.repeat(padding) + accented);
	assert.equal(r.code, 0, r.out);
	assert.match(r.out, /Café/);

	r = run(['--check'], '', { DOORMAN_SITES: good.replace('https://acme', 'http://acme') });
	assert.equal(r.code, 1);
	assert.match(r.out, /site "acme": website must start with https:\/\//);

	r = run(['--check', '--local'], '', { DOORMAN_SITES: good.replace('https://acme', 'http://acme') });
	assert.equal(r.code, 0, r.out);

	r = run(['--check']);
	assert.equal(r.code, 1);
	assert.match(r.out, /is empty/);

	const explicit = JSON.stringify([{ id: 'acme', domain: 'agent.acme.example', website: 'https://acme.example/', name: 'Acme', voice_provider: 'xai' }]);
	r = run(['--check', explicit], '', { DOORMAN_VOICE_PROVIDER: 'nope', DEEPGRAM_ENDPOINT: 'https://not-a-socket.example/agent' });
	assert.equal(r.code, 0, r.out);
	assert.match(r.out, /voice +xai/);
});
