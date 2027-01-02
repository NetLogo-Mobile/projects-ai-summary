import { spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  DATA_COLUMNS, FTS_COLUMNS, INSERT_MAX_BYTES, dataInsertStatements, digest, ftsInsertStatements, fullStatements,
  loadSnapshot, Manifest, publishMetadata, revision, Snapshot, sqlValue, writeStatements,
} from './exportD1Sql';

type Mode = 'audit' | 'adopt' | 'sync' | 'repair' | 'full';
type SqlRow = Record<string, string | number | null>;
export type Query = (sql: string) => Promise<SqlRow[]>;
export const SCAN_SIZE = 1000;
const MAX_DELTA = 500;

async function readMeta(query: Query): Promise<Map<string, string>> {
  const rows = await query(`SELECT key, value FROM meta WHERE key IN ('contentRevision', 'syncPending', 'rowCount', 'generatedAt') OR key GLOB 'worksPage:*'`);
  return new Map(rows.map(row => [String(row.key), String(row.value)]));
}

// Read real D1 content, even if the checked-out snapshot didn't change. Legacy imports
// could succeed without a corresponding git push. Never sort/seek FTS by its UNINDEXED id.
export async function readRemote(query: Query) {
  const tables = await query("SELECT name FROM sqlite_schema WHERE type='table' AND name IN ('data','data_fts','meta')");
  const manifest: Manifest = { data: new Map(), fts: new Map() };
  const ftsRowids = new Map<string, number[]>();
  if (tables.length !== 0 && tables.length !== 3) throw new Error('Incomplete D1 schema; inspect before continuing');
  const meta = tables.length ? await readMeta(query) : new Map<string, string>();
  if (tables.length) {
    for (const table of ['data', 'data_fts'] as const) {
      const columns = table === 'data' ? DATA_COLUMNS : FTS_COLUMNS;
      const hashes = table === 'data' ? manifest.data : manifest.fts;
      let cursor: number | undefined;
      for (;;) {
        const where = cursor === undefined ? '' : `WHERE rowid > ${cursor}`;
        const rows = await query(`SELECT rowid AS rid, ${columns.join(',')} FROM ${table} ${where} ORDER BY rowid LIMIT ${SCAN_SIZE}`);
        for (const row of rows) {
          const { id, rid } = row;
          if (typeof id !== 'string' || !id || typeof rid !== 'number' || !Number.isSafeInteger(rid) ||
              (cursor !== undefined && rid <= cursor) || columns.some(k => !(k in row))) {
            throw new Error(`Unexpected ${table} scan result`);
          }
          cursor = rid;
          const hash = digest(columns.map(k => row[k]));
          if (table === 'data_fts') {
            const ids = ftsRowids.get(id) ?? [];
            ids.push(rid);
            ftsRowids.set(id, ids);
          }
          // A duplicate FTS document is a mismatch too, even when the text is identical.
          hashes.set(id, hashes.has(id) ? digest([hashes.get(id), hash]) : hash);
        }
        if (rows.length < SCAN_SIZE) break;
      }
    }
  }
  return { manifest, ftsRowids, meta, revision: tables.length ? revision(manifest) : 'empty' };
}

type Remote = Awaited<ReturnType<typeof readRemote>>;

function changedIds(before: Map<string, string>, after: Map<string, string>): Set<string> {
  const ids = new Set([...before.keys(), ...after.keys()]);
  return new Set([...ids].filter(id => before.get(id) !== after.get(id)));
}

export function plan(mode: Mode, target: Snapshot, remote: Remote, expected?: string): string[] {
  const { meta, manifest } = remote;
  const stored = meta.get('contentRevision');
  const pending = meta.get('syncPending');
  const data = changedIds(manifest.data, target.manifest.data);
  const fts = changedIds(manifest.fts, target.manifest.fts);
  const changed = new Set([...data, ...fts]);
  const removed = [...data].filter(id => !target.manifest.data.has(id));
  const same = target.revision === remote.revision;
  const generatedAt = same && meta.get('generatedAt') || new Date().toISOString();
  const metadata = publishMetadata(target, meta, generatedAt);
  console.log('[D1]', JSON.stringify({ mode, stored, pending, remote: remote.revision, target: target.revision,
    dataChanges: data.size, ftsChanges: fts.size, deletes: removed.length, metadataStatements: metadata.length }));
  if (mode === 'audit') {
    console.log('[D1] sample changed/removed IDs', JSON.stringify({ changed: [...changed].slice(0, 20), removed: removed.slice(0, 20) }));
    return [];
  }
  if (mode === 'full' || mode === 'repair') {
    if (expected !== remote.revision) throw new Error('Run audit first and confirm its exact remote revision');
  } else if (mode === 'adopt') {
    if (!same || pending) throw new Error('Cannot adopt: D1 data/FTS do not match or an import is pending');
  } else if (mode === 'sync') {
    if (!stored || (pending ? pending !== target.revision : stored !== remote.revision)) {
      throw new Error('Unknown or changed baseline. Run audit; never infer D1 state from Git or counts');
    }
  } else {
    throw new Error(`Unknown sync mode: ${mode}`);
  }
  if (same) return metadata;
  if (mode === 'full') return fullStatements(target);
  if (remote.revision === 'empty' || changed.size > MAX_DELTA) {
    throw new Error(`No automatic rebuild. Check schema and review changes (delta limit ${MAX_DELTA})`);
  }

  const statements = [`INSERT OR REPLACE INTO meta (key, value) VALUES ('syncPending', ${sqlValue(target.revision)});`];
  const stale = [...fts].flatMap(id => remote.ftsRowids.get(id) ?? []);
  if (stale.length) statements.push(`DELETE FROM data_fts WHERE rowid IN (${stale.join(',')});`);
  if (removed.length) statements.push(`DELETE FROM data WHERE id IN (${removed.map(sqlValue).join(',')});`);
  statements.push(...dataInsertStatements(target.rows.filter(row => data.has(row.id))));
  statements.push(...ftsInsertStatements(target.rows.filter(row => fts.has(row.id))));
  statements.push(...metadata);
  if (!metadata.length) statements.push("DELETE FROM meta WHERE key = 'syncPending';");
  return statements;
}

export function verify(target: Snapshot, remote: Remote): void {
  if (remote.revision !== target.revision || !remote.meta.get('generatedAt') ||
      publishMetadata(target, remote.meta, remote.meta.get('generatedAt')!).length) {
    throw new Error('D1 verification failed: content, FTS, metadata or page lists differ');
  }
}

const configFile = './cloudflare/wrangler.toml';
function remoteQuery(): Query {
  const { CLOUDFLARE_ACCOUNT_ID: account, D1_DATABASE_ID: id, CLOUDFLARE_API_TOKEN: token } = process.env;
  const configured = readFileSync(configFile, 'utf8').match(/^database_id\s*=\s*"([\da-f-]+)"/m)?.[1];
  if (!token || !account || !/^[\da-f]{32}$/i.test(account) || !id || id !== configured) {
    throw new Error('Check Cloudflare credentials and D1_DATABASE_ID against the DB binding');
  }
  let rowsRead = 0;
  process.once('exit', () => console.log(`[D1] REST reads (reported rows_read): ${rowsRead}; import metrics are separate`));
  return async sql => {
    const response = await fetch(`https://api.cloudflare.com/client/v4/accounts/${account}/d1/database/${id}/query`, {
      method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ sql }), signal: AbortSignal.timeout(60_000), redirect: 'error',
    });
    const body = await response.json() as { success: boolean; result?: { success: boolean; results: SqlRow[]; meta?: { rows_read: number } }[] };
    const result = body.result?.[0];
    if (!response.ok || !body.success || !result?.success || !Array.isArray(result.results)) {
      throw new Error(`D1 read failed (HTTP ${response.status}); not assuming an empty result`);
    }
    rowsRead += result.meta?.rows_read ?? 0;
    if (rowsRead > 400_000) throw new Error('D1 read safety threshold exceeded; inspect query plans before retrying');
    return result.results;
  };
}

async function main(): Promise<void> {
  const query = remoteQuery();
  let mode = process.argv[2];
  if (mode === 'preflight') {
    const meta = await readMeta(query);
    if (!meta.has('contentRevision')) throw new Error('Run manual audit and adopt before enabling collection');
    if (!meta.has('syncPending')) return;
    // Resume against the already-pushed snapshot before collecting anything else.
    mode = 'sync';
  }
  const target = await loadSnapshot();
  const prepared = join(process.env.RUNNER_TEMP || '.', 'pl-d1-plan.json');
  if ((mode === 'prepare' || mode === 'apply') && !process.env.RUNNER_TEMP) throw new Error('Missing runner temp directory');
  let statements: string[];
  let base: string;
  if (mode === 'apply') {
    const saved = JSON.parse(readFileSync(prepared, 'utf8'));
    if (saved.target !== target.revision) throw new Error('Snapshot changed after planning');
    ({ statements, base } = saved);
  } else {
    const remote = await readRemote(query);
    statements = plan(mode === 'prepare' ? 'sync' : mode as Mode, target, remote, process.env.EXPECTED_REVISION);
    base = remote.revision === 'empty' ? 'empty' : digest([...remote.meta].sort());
  }
  if (statements.some(sql => Buffer.byteLength(sql) > INSERT_MAX_BYTES)) throw new Error('Delta contains oversized SQL');
  if (mode !== 'full' && (statements.length > 400 || Buffer.byteLength(statements.join('\n\n')) > 4 * 1024 * 1024)) {
    throw new Error('Delta exceeds the single-file safety budget; review before proceeding');
  }
  if (mode === 'prepare') {
    // Only the runner's private temp directory crosses the git push step, never the repo.
    writeFileSync(prepared, JSON.stringify({ statements, base, target: target.revision }), { mode: 0o600 });
    return;
  }
  if (!statements.length) return;
  // The Actions concurrency group is the sole writer. Recheck publication state just
  // before importing one file; never retry a write on an ambiguous CLI response.
  if (base !== 'empty' && digest([...await readMeta(query)].sort()) !== base) {
    throw new Error('D1 metadata changed during preparation');
  }
  const file = writeStatements(statements);
  const result = spawnSync(process.execPath, ['./node_modules/wrangler/bin/wrangler.js', 'd1', 'execute', 'DB',
    '--config', configFile, '--remote', '--file', file, '--yes'], { stdio: 'inherit' });
  verify(target, await readRemote(query));
  if (result.status !== 0) console.warn('[D1] Wrangler failed but actual data, FTS, revision and page lists verified');
  console.log('[D1] verified', target.revision);
}

if (require.main === module) main().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
