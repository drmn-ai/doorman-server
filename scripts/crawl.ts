/** Reads each site's pages into the database now: `npm run crawl`, or `npm run crawl -- example`. */
import { connect, migrate, PgDb } from '../src/store.ts';
import { crawl } from '../src/core/knowledge.ts';
import { SITES } from '../src/sites.ts';

const only = process.argv[2];
const sql = connect();
const db = new PgDb(sql);
await migrate(db);
for (const site of SITES.filter((s) => only === undefined || s.id === only)) {
	const result = await crawl(db, site.id, site.website);
	console.log(`${site.id}: ${result.pages} pages read${result.failed.length ? `, ${result.failed.length} failed: ${result.failed.join(', ')}` : ''}`);
}
await sql.end();
