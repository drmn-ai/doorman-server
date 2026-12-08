/** Creates the tables. The service also does this on its first request. */
import { connect, migrate, PgDb } from '../src/store.ts';

const sql = connect();
await migrate(new PgDb(sql));
await sql.end();
console.log('Tables are ready.');
