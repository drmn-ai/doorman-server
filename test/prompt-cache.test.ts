import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ChatBrain, chatWindow, lowEffort, type BrainSettings } from '../src/core/brain.ts';
import type { Knowledge, PageHit } from '../src/core/knowledge.ts';
import { webConversation } from '../src/app.ts';

const PAGES: PageHit[] = [{ title: 'Pricing', url: 'https://www.example.test/pricing', excerpt: 'Plans start at 10 a month.' } as PageHit];

const knowledge = (pages: PageHit[] = PAGES): Knowledge => ({
	overview: async () => 'Example: a sample shop.',
	search: async () => pages,
});

interface Sent {
	url: string;
	headers: Record<string, string>;
	json: { messages: { role: string; content?: string | null }[] };
}

function brain(base_url = 'https://api.x.ai/v1', pages: PageHit[] = PAGES) {
	const sent: Sent[] = [];
	const settings: BrainSettings = {
		base_url,
		api_key: 'test-key',
		model: 'grok-4.7',
		site_name: 'Example',
		instructions: 'Be George, the doorman. Keep it warm.',
		assistant_name: 'George',
		max_reply_tokens: 200,
		leads: false,
	};
	const post = async (url: string, headers: Record<string, string>, json: unknown) => {
		sent.push({ url, headers, json: json as Sent['json'] });
		return { status: 200, headers: new Headers(), body: JSON.stringify({ choices: [{ message: { content: 'Sure.' }, finish_reason: 'stop' }] }) };
	};
	return { chat: new ChatBrain(knowledge(pages), settings, post), sent };
}

test('chatWindow keeps up to max messages and then moves its start in steps', () => {
	const range = (a: number, b: number) => Array.from({ length: b - a + 1 }, (_, i) => a + i);
	assert.deepEqual(chatWindow(range(1, 16), 16, 6), range(1, 16));
	assert.deepEqual(chatWindow(range(1, 17), 16, 6), range(7, 17));
	assert.deepEqual(chatWindow(range(1, 22), 16, 6), range(7, 22), 'the start stays put until the window is full again');
	assert.deepEqual(chatWindow(range(1, 23), 16, 6), range(13, 23));
	assert.deepEqual(chatWindow(range(1, 31), 30, 10), range(11, 31));
});

test('on xAI the instructions stay the same on every turn and the pages go after the latest message', async () => {
	const { chat, sent } = brain();
	await chat.reply([{ role: 'user', content: 'How much is it?' }], { channel: 'web', conversation: 'web-0123456789abcdef' });
	await chat.reply([
		{ role: 'user', content: 'How much is it?' },
		{ role: 'assistant', content: 'Sure.' },
		{ role: 'user', content: 'And for a year?' },
	], { channel: 'web', conversation: 'web-0123456789abcdef' });
	const [first, second] = sent.map((s) => s.json.messages);
	assert.equal(first[0].role, 'system');
	assert.equal(first[0].content, second[0].content, 'the same instructions start every request');
	assert.match(String(first[0].content), /Instructions from the site owner:\nBe George, the doorman/);
	assert.doesNotMatch(String(first[0].content), /PAGE: Pricing/, 'the per-question pages are not in the instructions');
	const tail = second[second.length - 1];
	assert.equal(tail.role, 'system');
	assert.match(String(tail.content), /^Pages from the site that may help answer the latest message above/);
	assert.match(String(tail.content), /PAGE: Pricing\nURL: https:\/\/www\.example\.test\/pricing/);
	assert.deepEqual(second.slice(0, 2).map((m) => m.content), [first[0].content, first[1].content], 'the second request repeats the first up to its latest message');
	assert.equal(sent[0].headers['x-grok-conv-id'], 'web-0123456789abcdef');
	assert.equal(sent[0].headers.Authorization, 'Bearer test-key');
});

test('other providers keep the pages inside the instructions and get no conversation header', async () => {
	const { chat, sent } = brain('https://llm.example.test/v1');
	await chat.reply([{ role: 'user', content: 'How much is it?' }], { channel: 'web', conversation: 'web-0123456789abcdef' });
	const messages = sent[0].json.messages;
	assert.equal(messages.length, 2);
	assert.match(String(messages[0].content), /PAGE: Pricing/);
	assert.equal(sent[0].headers['x-grok-conv-id'], undefined);
});

test('with no matching pages the request is the instructions and the conversation only', async () => {
	const { chat, sent } = brain('https://api.x.ai/v1', []);
	await chat.reply([{ role: 'user', content: 'Hello' }], { channel: 'web' });
	assert.deepEqual(sent[0].json.messages.map((m) => m.role), ['system', 'user']);
	assert.equal(sent[0].headers['x-grok-conv-id'], undefined, 'no conversation id, no header');
});

test('a conversation id that is not a short plain token is never sent', async () => {
	for (const conversation of ['short', 'has spaces in it', 'x'.repeat(65), 'line\nbreak-1234']) {
		const { chat, sent } = brain();
		await chat.reply([{ role: 'user', content: 'Hi' }], { channel: 'web', conversation });
		assert.equal(sent[0].headers['x-grok-conv-id'], undefined, conversation);
	}
});

test('what changes per conversation comes after the site information', async () => {
	const { chat } = brain();
	const agent = await chat.system({ channel: 'agent', agent: 'Poppy', direct: true, context: { locale: 'fr-FR' } });
	const site = agent.indexOf('SITE INFORMATION');
	assert.ok(site > 0);
	assert.ok(agent.indexOf('The personal agent in this conversation is Poppy.') > site);
	assert.ok(agent.indexOf('The user has now joined') > site);
	assert.ok(agent.indexOf('About the user: {"locale":"fr-FR"}') > site);
	const other = await chat.system({ channel: 'agent', agent: 'Another agent' });
	assert.equal(agent.slice(0, site), other.slice(0, site), 'two agents share the cached start');
	const web = await chat.system({ channel: 'web' });
	assert.ok(web.indexOf('Reply in the language of the latest message.') > web.indexOf('SITE INFORMATION'));
});

test('a website chat is named by a keyed hash of the widget\'s id, never the id itself', () => {
	const id = '3f2a1c9e-1b2d-4c5e-8f90-123456789abc';
	const name = webConversation('drmn', id, 'salt');
	assert.match(name, /^web-[0-9a-f]{32}$/);
	assert.ok(!name.includes(id.slice(0, 8)));
	assert.equal(webConversation('drmn', id, 'salt'), name, 'the same chat keeps its name');
	assert.notEqual(webConversation('other-site', id, 'salt'), name, 'each site has its own names');
	assert.notEqual(webConversation('drmn', id, 'other-salt'), name);
	assert.equal(webConversation('drmn', '', 'salt'), '');
	assert.equal(webConversation('drmn', 'bad id with spaces', 'salt'), '');
});

test('website chat sends its hashed conversation name to xAI and cuts long chats in steps', async () => {
	const { testApp } = await import('./helpers.ts');
	const sent: Sent[] = [];
	const post = async (url: string, headers: Record<string, string>, json: unknown) => {
		sent.push({ url, headers, json: json as Sent['json'] });
		return { status: 200, headers: new Headers(), body: JSON.stringify({ choices: [{ message: { content: 'Sure.' }, finish_reason: 'stop' }] }) };
	};
	const { app } = await testApp({ post, env: { VISITOR_SALT: 'pepper' } });
	const chat = (messages: { role: string; content: string }[]) => app.fetch(new Request('https://agent.example.test/v1/chat', {
		method: 'POST',
		headers: { Host: 'agent.example.test', Origin: 'https://www.example.test', 'Content-Type': 'application/json' },
		body: JSON.stringify({ messages, conversation: '3f2a1c9e-1b2d-4c5e-8f90-123456789abc' }),
	}));
	const long = Array.from({ length: 17 }, (_, i) => ({ role: i % 2 ? 'assistant' : 'user', content: `message ${i + 1}` }));
	const res = await chat(long);
	assert.equal(res.status, 200);
	assert.equal(sent.length, 1);
	assert.equal(sent[0].headers['x-grok-conv-id'], webConversation('example', '3f2a1c9e-1b2d-4c5e-8f90-123456789abc', 'pepper'));
	const contents = sent[0].json.messages.filter((m) => m.role !== 'system').map((m) => m.content);
	assert.deepEqual(contents, long.slice(6).map((m) => m.content), '17 messages are cut to the last 11, as the widget does');

	// A client that sends a long history keeps the same start from one message to the next.
	const starts: string[] = [];
	for (const count of [59, 61, 63]) {
		sent.length = 0;
		await chat(Array.from({ length: count }, (_, i) => ({ role: i % 2 ? 'assistant' : 'user', content: `message ${i + 1}` })));
		starts.push(String(sent[0].json.messages.find((m) => m.role === 'user')?.content));
	}
	assert.deepEqual(starts, ['message 49', 'message 49', 'message 49'], 'the window stays put between steps, however long the history');
});

test('low reasoning effort goes only to models known to take it', () => {
	assert.ok(lowEffort('api.x.ai', 'grok-4.7'));
	assert.ok(!lowEffort('api.x.ai', 'other-model'));
	assert.ok(lowEffort('api.openai.com', 'gpt-5.5'));
	assert.ok(lowEffort('api.openai.com', 'gpt-6-luna'));
	assert.ok(lowEffort('api.openai.com', 'gpt-6.2-sol'));
	assert.ok(!lowEffort('api.openai.com', 'gpt-4.1'));
	assert.ok(lowEffort('generativelanguage.googleapis.com', 'gemini-3.8-flash'));
	assert.ok(lowEffort('generativelanguage.googleapis.com', 'gemini-4-argon'));
	assert.ok(!lowEffort('generativelanguage.googleapis.com', 'gemini-2.5-flash'));
	assert.ok(!lowEffort('example.com', 'gpt-5.5'));
});
