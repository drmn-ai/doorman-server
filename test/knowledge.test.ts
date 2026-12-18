import { test } from 'node:test';
import assert from 'node:assert/strict';
import { freshDb, fakeGet } from './helpers.ts';
import { aboutBlock, crawl, isPlaceholder, pagePath, SiteKnowledge, skipPaths, withoutPlaceholder } from '../src/core/knowledge.ts';

const REAL = 'Ada fixes your bike the same day and tells you the price first. '.repeat(4);

test('demo pages are recognised, and a real page with one demo section is not', () => {
	assert.ok(isPlaceholder('Lorem ipsum dolor sit amet, consectetur'));
	assert.ok(!isPlaceholder('Ada offers bike repairs in Portland.'));
	assert.ok(!isPlaceholder('Ipsum lorem'));
	assert.ok(!isPlaceholder(`${REAL}\nLorem ipsum dolor sit amet.`));
	assert.equal(withoutPlaceholder(`${REAL}\nLorem ipsum dolor sit amet.`), REAL.trim());
	assert.equal(withoutPlaceholder('Book a session. Lorem ipsum dolor. Call us!'), 'Book a session. Call us!');
});

test('skip entries compare as paths', () => {
	assert.equal(pagePath('about'), '/about/');
	assert.equal(pagePath('https://www.example.org/About?x=1#top'), '/about/');
	assert.equal(pagePath('https://example.org/'), '');
	assert.equal(pagePath('/lena-%D1%80/'), '/lena-р/');
	const paths = skipPaths(['# demo pages', '/home-classic/', 'https://example.org/Pricing-Page', '', '/']);
	assert.deepEqual([...paths], ['/home-classic/', '/pricing-page/']);
});

test('the owner text comes first, and demo and skipped pages are left out', async () => {
	const { db } = await freshDb();
	const page = (title: string, body: string) => `<html><head><title>${title}</title></head><body>${body}</body></html>`;
	const pages = {
		'https://www.example.test/sitemap.xml': '<urlset><url><loc>https://www.example.test</loc></url><url><loc>https://www.example.test/demo</loc></url><url><loc>https://www.example.test/mixed</loc></url><url><loc>https://www.example.test/home-classic/</loc></url></urlset>',
		'https://www.example.test': page('Home', '<p>Welcome to the shop.</p>'),
		'https://www.example.test/demo': page('Demo', '<p>Lorem ipsum dolor sit amet.</p>'),
		'https://www.example.test/mixed': page('Mixed', `<p>${REAL}</p><p>Lorem ipsum dolor sit amet.</p>`),
		'https://www.example.test/home-classic/': page('Classic', '<p>Classic home.</p>'),
	};
	const rules = { about: 'Consultation: $150, online or in person.', skip_pages: ['/home-classic/'] };
	const result = await crawl(db, 'example', 'https://www.example.test/', fakeGet(pages), rules);
	assert.equal(result.pages, 2);
	const knowledge = new SiteKnowledge(db, 'example', 'Example', 'https://www.example.test', rules);
	const overview = await knowledge.overview();
	assert.ok(overview.startsWith('About the business, written by the site owner'));
	assert.match(overview, /\$150/);
	assert.ok(!overview.includes('/demo') && !overview.includes('home-classic'));
	const hits = await knowledge.search('bike price same day');
	assert.equal(hits[0].url, 'https://www.example.test/mixed');
	assert.ok(!hits[0].excerpt.includes('Lorem'));
	assert.equal(aboutBlock('  '), '');
});
