import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { assetVersionId } from '../src/app.ts';

test('an asset version is a hash of that file', () => {
	const bytes = Buffer.from('widget-bytes');
	assert.equal(assetVersionId(bytes, {}, '0.1.0'), createHash('sha256').update(bytes).digest('hex').slice(0, 12));
});

test('a missing asset falls back to the short git SHA, then the package version', () => {
	assert.equal(assetVersionId(null, { VERCEL_GIT_COMMIT_SHA: 'AbCdEf0123456789' }, '0.1.0'), 'abcdef0');
	assert.equal(assetVersionId(null, { VERCEL_GIT_COMMIT_SHA: 'nope' }, '0.1.0'), '0.1.0');
	assert.equal(assetVersionId(null, {}, '0.1.0'), '0.1.0');
});

test('versioned asset responses are cached as immutable', () => {
	const config = JSON.parse(readFileSync(new URL('../vercel.json', import.meta.url), 'utf8')) as {
		headers: { has?: { type: string; key: string }[]; missing?: { type: string; key: string }[]; headers: { key: string; value: string }[] }[];
	};
	const cache = (rule: (typeof config.headers)[number]) => rule.headers.find((h) => h.key === 'Cache-Control')?.value;
	const versioned = config.headers.find((rule) => rule.has?.some((h) => h.type === 'query' && h.key === 'v'));
	const plain = config.headers.find((rule) => rule.missing?.some((h) => h.type === 'query' && h.key === 'v'));
	assert.equal(cache(versioned!), 'public, max-age=31536000, immutable');
	assert.equal(cache(plain!), 'public, max-age=3600');
});
