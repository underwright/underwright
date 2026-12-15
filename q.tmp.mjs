// Direct Lakebase read query. Usage: UW_PG_TOKEN_CMD=... node q.tmp.mjs "select ..."
import { execFileSync } from 'node:child_process';
import postgres from 'postgres';
const token = execFileSync('/usr/bin/python3', ['/home/alan/code/underwright/.uw/control-plane/state/pg-token.py'], { encoding: 'utf8' }).trim();
const sql = postgres('postgres://alan.dennis%40covasant.com@ep-frosty-mountain-e16q716j-pooler.database.eastus2.azuredatabricks.net/underwright?sslmode=require', { password: token, max: 1 });
const rows = await sql.unsafe(process.argv[2]);
console.log(JSON.stringify(rows, null, 1));
await sql.end();
