import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { runInNewContext } from 'node:vm';
import { testApp, freshDb, fakeGet, SITE } from './helpers.ts';
import { crawl, readPage, SiteKnowledge, sitemapUrls } from '../src/core/knowledge.ts';

const HOME = `<!doctype html><html lang="en"><head><title>Example&#39;s Shop | Home</title>
<meta name="description" content="A sample shop"><script>var x = 1;</script></head>
<body><nav>Home Services Contact</nav><h1>Welcome</h1><p>Personal service &amp; plain advice.</p>
<style>.a{}</style><nav>Home Services Contact</nav></body></html>`;
const SERVICES = '<html><head><title>Services</title></head><body><h2>Service packages</h2><p>Our VIP package includes coaching sessions.</p></body></html>';

const PAGES = {
	'https://www.example.test/sitemap.xml': '<?xml version="1.0"?><sitemapindex><sitemap><loc>https://www.example.test/pages-sitemap.xml</loc></sitemap><sitemap><loc>https://evil.test/x.xml</loc></sitemap></sitemapindex>',
	'https://www.example.test/pages-sitemap.xml': '<urlset><url><loc>https://www.example.test</loc></url><url><loc>https://www.example.test/services</loc></url><url><loc>https://elsewhere.test/page</loc></url></urlset>',
	'https://www.example.test': HOME,
	'https://www.example.test/services': SERVICES,
};

test('readPage keeps the text people see, once', () => {
	const page = readPage(HOME);
	assert.equal(page.title, "Example's Shop | Home");
	assert.equal(page.description, 'A sample shop');
	assert.equal(page.lang, 'en');
	assert.ok(page.body.includes('Personal service & plain advice.'));
	assert.ok(!page.body.includes('var x'));
	assert.equal(page.body.split('Home Services Contact').length, 2);
});

test('the sitemap gives the site own pages only', async () => {
	const urls = await sitemapUrls('https://www.example.test/', fakeGet(PAGES));
	assert.deepEqual(urls, ['https://www.example.test', 'https://www.example.test/services']);
});

test('a crawl stores pages, and search finds the best one', async () => {
	const { db } = await freshDb();
	const result = await crawl(db, 'example', 'https://www.example.test/', fakeGet(PAGES));
	assert.equal(result.pages, 2);
	const knowledge = new SiteKnowledge(db, 'example', 'Example', 'https://www.example.test');
	const hits = await knowledge.search('What is in the VIP package?');
	assert.equal(hits[0].url, 'https://www.example.test/services');
	assert.match(await knowledge.overview(), /Tagline: A sample shop/);
});

test('the widget endpoints answer only the site pages', async () => {
	const { app } = await testApp();
	const send = (origin: string | null) => app.fetch(new Request('https://agent.example.test/v1/chat', {
		method: 'POST',
		headers: { Host: 'agent.example.test', 'Content-Type': 'application/json', ...(origin ? { Origin: origin } : {}) },
		body: JSON.stringify({ messages: [{ role: 'user', content: 'Hi' }] }),
	}));
	const ok = await send('https://www.example.test');
	assert.equal(ok.status, 200);
	assert.equal(ok.headers.get('access-control-allow-origin'), 'https://www.example.test');
	assert.equal(((await ok.json()) as any).reply, 'Here is what the site says.');
	assert.equal((await send('https://evil.test')).status, 403);
	assert.equal((await send(null)).status, 403);

	const preflight = await app.fetch(new Request('https://agent.example.test/v1/chat', { method: 'OPTIONS', headers: { Host: 'agent.example.test', Origin: 'https://www.example.test' } }));
	assert.equal(preflight.status, 204);

	const voice = await app.fetch(new Request('https://agent.example.test/v1/voice/session', { method: 'POST', headers: { Host: 'agent.example.test', Origin: 'https://www.example.test' }, body: '{}' }));
	const session = (await voice.json()) as any;
	assert.equal(session.provider, 'xai');
	assert.equal(session.token, 'ephemeral-token');
	assert.equal(session.url, 'wss://api.x.ai/v1/realtime?model=grok-voice-latest');
	assert.equal(session.session.tools[0].name, 'search_site');
	assert.equal(session.settings, undefined);
});

test('embed.js configures the widget and loads it from the agent host', async () => {
	const { app } = await testApp();
	const res = await app.fetch(new Request('https://agent.example.test/embed.js', { headers: { Host: 'agent.example.test' } }));
	const script = await res.text();
	assert.match(res.headers.get('content-type') ?? '', /javascript/);
	assert.equal(res.headers.get('cache-control'), 'public, max-age=0, must-revalidate');
	assert.ok(script.includes('"rest":"https://agent.example.test/v1/"'));
	assert.ok(script.includes('"position":"bottom-right"'));
	const widgetId = createHash('sha256').update(readFileSync(new URL('../public/assets/widget.js', import.meta.url))).digest('hex').slice(0, 12);
	const workletId = createHash('sha256').update(readFileSync(new URL('../public/assets/mic-worklet.js', import.meta.url))).digest('hex').slice(0, 12);
	assert.ok(script.includes(`https://agent.example.test/assets/widget.js?v=${widgetId}`));
	assert.ok(script.includes(`https://agent.example.test/assets/mic-worklet.js?v=${workletId}`));
	assert.notEqual(widgetId, workletId);
	assert.ok(script.includes("getAttribute('data-position')"));
});

/** Runs the generated embed script with a stand-in page and returns the config it published. */
function runEmbed(script: string, dataPosition: string | null, currentScript: boolean): { position?: string } {
	const tag = {
		src: 'https://agent.example.test/embed.js',
		getAttribute: (name: string) => (name === 'data-position' ? dataPosition : null),
	};
	const window: { DoormanAi?: { position?: string } } = {};
	const document = {
		currentScript: currentScript ? tag : null,
		getElementsByTagName: () => [tag],
		createElement: () => ({ defer: false }),
		head: { appendChild: () => {} },
	};
	runInNewContext(script, { window, document });
	return window.DoormanAi ?? {};
}

test('embed.js takes DOORMAN_POSITION and falls back when it is not a position', async () => {
	const left = await testApp({ env: { DOORMAN_POSITION: ' BOTTOM-LEFT ' } });
	const leftScript = await (await left.app.fetch(new Request('https://agent.example.test/embed.js', { headers: { Host: 'agent.example.test' } }))).text();
	assert.ok(leftScript.includes('"position":"bottom-left"'));
	assert.equal(runEmbed(leftScript, 'middle-right', true).position, 'middle-right');
	assert.equal(runEmbed(leftScript, 'nope', true).position, 'bottom-left');
	assert.equal(runEmbed(leftScript, 'bottom-center', false).position, 'bottom-center');

	const bad = await testApp({ env: { DOORMAN_POSITION: 'top-left' } });
	const badScript = await (await bad.app.fetch(new Request('https://agent.example.test/embed.js', { headers: { Host: 'agent.example.test' } }))).text();
	assert.ok(badScript.includes('"position":"bottom-right"'));
	assert.equal(runEmbed(badScript, null, true).position, 'bottom-right');
	for (const spot of ['bottom-right', 'bottom-left', 'bottom-center', 'middle-right', 'middle-left']) {
		assert.ok(badScript.includes(spot), spot);
	}
});

test('a site\'s own position beats DOORMAN_POSITION, and data-position on the tag beats both', async () => {
	const { app } = await testApp({ sites: [{ ...SITE, position: 'bottom-right' }], env: { DOORMAN_POSITION: 'bottom-left' } });
	const script = await (await app.fetch(new Request('https://agent.example.test/embed.js', { headers: { Host: 'agent.example.test' } }))).text();
	assert.ok(script.includes('"position":"bottom-right"'));
	assert.equal(runEmbed(script, 'middle-left', true).position, 'middle-left');
	const shared = await testApp({ sites: [{ ...SITE, position: '' }], env: { DOORMAN_POSITION: 'bottom-left' } });
	const sharedScript = await (await shared.app.fetch(new Request('https://agent.example.test/embed.js', { headers: { Host: 'agent.example.test' } }))).text();
	assert.ok(sharedScript.includes('"position":"bottom-left"'), 'a site without a position keeps the deployment\'s');
});

test('embed.js passes the invite only when the site turned it on', async () => {
	const off = await testApp();
	const offScript = await (await off.app.fetch(new Request('https://agent.example.test/embed.js', { headers: { Host: 'agent.example.test' } }))).text();
	assert.ok(offScript.includes('"invite":null'));
	const on = await testApp({ sites: [{ ...SITE, invite: { enabled: true, text: 'Need a hand? </script> I can help.', delay: 4 } }] });
	const onScript = await (await on.app.fetch(new Request('https://agent.example.test/embed.js', { headers: { Host: 'agent.example.test' } }))).text();
	assert.ok(onScript.includes('"invite":{"text":"Need a hand? \\u003c/script> I can help.","delay":4}'));
	assert.ok(onScript.includes('"dismiss":"Hide this message"'));
});

test('the widget can anchor the launcher and the panel on each edge', () => {
	const widget = readFileSync(new URL('../public/assets/widget.js', import.meta.url), 'utf8');
	for (const spot of ['bottom-right', 'bottom-left', 'bottom-center', 'middle-right', 'middle-left']) {
		assert.ok(widget.includes(spot), spot);
	}
	assert.match(widget, /translateX\(-50%\)/);
	assert.match(widget, /translateY\(-50%\)/);
	assert.match(widget, /margin-right:\s*auto/);
});

test('the served widget is the plugin widget', (t) => {
	// Optional. Set DOORMAN_PLUGIN_DIR to a checkout with assets/widget.js to compare. Tests pass when it is unset.
	const plugin = process.env.DOORMAN_PLUGIN_DIR;
	for (const file of ['widget.js', 'mic-worklet.js']) {
		const served = readFileSync(new URL(`../public/assets/${file}`, import.meta.url), 'utf8');
		assert.ok(served.length > 0, `${file} is empty`);
		if (plugin !== undefined && plugin !== '') {
			assert.equal(served, readFileSync(resolve(plugin, 'assets', file), 'utf8'), `${file} differs; run npm run sync-assets -- ${plugin}`);
		}
	}
	if (plugin === undefined || plugin === '') {
		t.diagnostic('DOORMAN_PLUGIN_DIR not set, so the widget was not compared with the plugin');
	}
});
