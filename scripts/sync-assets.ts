/**
 * Copies widget.js and mic-worklet.js into public/assets from a checkout that already has them:
 * `npm run sync-assets -- /path/to/wp-doorman-ai`.
 * The WordPress plugin is https://github.com/drmn-ai/wp-doorman-ai. Its assets/ folder holds the two files.
 */
import { copyFileSync } from 'node:fs';
import { resolve } from 'node:path';

const plugin = process.argv[2];
if (plugin === undefined) {
	console.error('Give the path to a wp-doorman-ai checkout (https://github.com/drmn-ai/wp-doorman-ai) whose assets/ folder contains widget.js and mic-worklet.js: npm run sync-assets -- /path/to/wp-doorman-ai');
	process.exit(1);
}
for (const file of ['widget.js', 'mic-worklet.js']) {
	copyFileSync(resolve(plugin, 'assets', file), new URL(`../public/assets/${file}`, import.meta.url));
}
console.log('Copied widget.js and mic-worklet.js.');
