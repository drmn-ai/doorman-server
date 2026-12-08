/**
 * The service as it runs on Vercel: Postgres from DATABASE_URL (or POSTGRES_URL), jobs after the
 * response with waitUntil, and the tables made on the first request each instance serves.
 */
import { waitUntil } from '@vercel/functions';
import { createApp } from './app.ts';
import { connect, DbCache, migrate, PgDb } from './store.ts';
import { SITES } from './sites.ts';

const db = new PgDb(connect());
let ready: Promise<void> | null = null;

/** Extra hosts for a site, such as a preview deployment's: `{"my-app.vercel.app":"example"}`. */
function aliases(): Record<string, string> {
	try {
		const value: unknown = JSON.parse(process.env.DOORMAN_ALIASES ?? '{}');
		return value !== null && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, string>) : {};
	} catch {
		return {};
	}
}

const inner = createApp({
	db,
	cache: new DbCache(db),
	sites: SITES,
	aliases: aliases(),
	defer: (job) => waitUntil(job().catch((e: unknown) => console.error(e))),
});

export async function handle(request: Request): Promise<Response> {
	ready ??= migrate(db).catch((e: unknown) => {
		ready = null;
		throw e;
	});
	await ready;
	return inner.fetch(request);
}

export { db };
