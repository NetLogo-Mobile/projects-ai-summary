import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { fullStatements, RawRecord, snapshot } from './exportD1Sql';
import { plan, Query, readRemote, SCAN_SIZE, verify } from './syncD1';

function row(id: string, name = '静力学'): RawRecord {
  return { id, name, contentLength: 1, userID: null, userName: "O'Reilly", editorID: null, editorName: null,
    year: 2026, summary: '实验', primaryDiscipline: null, secondaryDiscipline: null, keyWords: null,
    readability: 1.5, taggingModel: null, source: null };
}

function fixture(rows: RawRecord[]) {
  const db = new DatabaseSync(':memory:');
  const target = snapshot(rows);
  const query: Query = async sql => db.prepare(sql).all() as Awaited<ReturnType<Query>>;
  const read = () => readRemote(query);
  const execute = (statements: string[]) => db.exec(statements.join('\n'));
  execute(fullStatements(target));
  return { db, target, read, execute };
}

test('identical snapshots do not import, including full maintenance; audit is read-only', async () => {
  const { target, read } = fixture([row('a')]);
  const remote = await read();
  verify(target, remote);
  assert.deepEqual(plan('sync', target, remote), []);
  assert.deepEqual(plan('full', target, remote, remote.revision), []);
  assert.deepEqual(plan('audit', snapshot([row('b')]), remote), []);
});

test('legacy adoption requires exact data and FTS, not equal counts or local files', async () => {
  const { db, target, read, execute } = fixture([row('a')]);
  db.exec("DELETE FROM meta WHERE key='contentRevision' OR key GLOB 'worksPage:*';");
  const legacy = await read();
  assert.throws(() => plan('sync', target, legacy), /baseline/);
  assert.throws(() => plan('adopt', snapshot([row('a', '新作品')]), legacy), /Cannot adopt/);
  const adopt = plan('adopt', target, legacy);
  assert.ok(adopt.every(sql => sql.includes('meta')));
  execute(adopt);
  verify(target, await read());
  db.exec("UPDATE data_fts SET name='错' WHERE id='a';");
  const drift = await read();
  assert.throws(() => verify(target, drift));
  assert.throws(() => plan('sync', target, drift), /baseline/);
  assert.throws(() => plan('adopt', target, drift), /Cannot adopt/);
  assert.throws(() => plan('repair', target, drift, legacy.revision), /confirm/);
  execute(plan('repair', target, drift, drift.revision));
  verify(target, await read());
});

test('delta changes same-count data and FTS, preserves other tables, retries without duplicates', async () => {
  const { db, read, execute } = fixture([row('a'), row('b'), row('c')]);
  db.exec("CREATE TABLE analytics(n); INSERT INTO analytics VALUES(42); INSERT INTO meta VALUES ('custom','ok');");
  const before = await read();
  const target = snapshot([row('a', '电路'), row('c'), row("d'1", '黑洞')]);
  const delta = plan('sync', target, before);
  assert.doesNotMatch(delta.join('\n'), /DROP|DELETE FROM data;|DELETE FROM meta;|DELETE FROM data_fts;|\('c',/);
  // Simulate a failed/rolled-back import, then re-plan from the actual state.
  db.exec('BEGIN');
  assert.throws(() => execute([...delta, 'SELECT * FROM missing_table;']));
  db.exec('ROLLBACK');
  assert.equal((await read()).revision, before.revision);
  execute(plan('sync', target, await read()));
  const after = await read();
  verify(target, after);
  assert.deepEqual(plan('sync', target, after), []);
  const match = (q: string) => db.prepare('SELECT id FROM data_fts WHERE data_fts MATCH ?').all(q).map(hit => hit.id);
  assert.deepEqual(match('力学'), ['c']);
  assert.deepEqual(match('电路'), ['a']);
  assert.deepEqual(match('黑洞'), ["d'1"]);
  assert.equal(db.prepare('SELECT n FROM analytics').get()?.n, 42);
  assert.equal(db.prepare("SELECT value FROM meta WHERE key='custom'").get()?.value, 'ok');
});

test('pending partial write only resumes for its exact target; duplicate FTS rows are repaired', async () => {
  const { db, read, execute } = fixture([row('a'), row('b')]);
  const target = snapshot([row('b'), row('c')]);
  execute(plan('sync', target, await read()).slice(0, 2));
  const partial = await read();
  assert.throws(() => verify(target, partial));
  assert.throws(() => plan('sync', snapshot([row('x')]), partial), /baseline/);
  execute(plan('sync', target, partial));
  verify(target, await read());
  db.exec("INSERT INTO data_fts SELECT * FROM data_fts WHERE id='b';");
  const duplicates = await read();
  assert.throws(() => verify(target, duplicates));
  execute(plan('repair', target, duplicates, duplicates.revision));
  verify(target, await read());
});

test('rowid scans paginate; cap large deltas; pages shrink without stale mirror entries', async () => {
  const rows = Array.from({ length: SCAN_SIZE + 1 }, (_, i) => row(String(i).padStart(5, '0')));
  const { target, read, execute } = fixture(rows);
  const before = await read();
  verify(target, before);
  assert.throws(() => plan('sync', snapshot([row('z')]), before), /delta limit/);
  const smaller = snapshot(rows.slice(0, -1));
  execute(plan('sync', smaller, before));
  const after = await read();
  verify(smaller, after);
  assert.equal(after.meta.has('worksPage:200:6'), false);
  assert.throws(() => snapshot([]));
});

test('real CLI preflight must finish pending R1 before prepare/apply can publish R2', async t => {
  // Execute the compiled CLI, replacing only the network and Wrangler binary. The
  // temporary repo contains no credentials and both databases are local SQLite.
  const root = mkdtempSync(join(tmpdir(), 'pl-sync-cli-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, 'cloudflare'));
  mkdirSync(join(root, 'node_modules/wrangler/bin'), { recursive: true });
  writeFileSync(join(root, 'cloudflare/wrangler.toml'), 'database_id = "1234"');
  writeFileSync(join(root, 'offline.cjs'), `
    const { DatabaseSync } = require('node:sqlite');
    globalThis.fetch = async (_, { body }) => {
      const db = new DatabaseSync('remote.db', { readOnly: true });
      const results = db.prepare(JSON.parse(body).sql).all();
      db.close();
      return Response.json({ success: true, result: [{ success: true, results }] });
    };
  `);
  writeFileSync(join(root, 'node_modules/wrangler/bin/wrangler.js'), `
    const { DatabaseSync } = require('node:sqlite');
    const sql = require('node:fs').readFileSync(process.argv[process.argv.indexOf('--file') + 1], 'utf8');
    const db = new DatabaseSync('remote.db');
    db.exec('BEGIN'); db.exec(sql); db.exec('COMMIT'); db.close();
  `);
  const cli = (mode: string) => spawnSync(process.execPath,
    ['--require', './offline.cjs', resolve(__dirname, 'syncD1.js'), mode], {
      cwd: root, encoding: 'utf8', env: { CLOUDFLARE_ACCOUNT_ID: '0'.repeat(32), D1_DATABASE_ID: '1234',
        CLOUDFLARE_API_TOKEN: 'offline', RUNNER_TEMP: root },
    });
  const source = new DatabaseSync(join(root, 'data.db'));
  const remote = new DatabaseSync(join(root, 'remote.db'));
  t.after(() => { source.close(); remote.close(); });
  const read = () => readRemote(async sql => remote.prepare(sql).all() as Awaited<ReturnType<Query>>);
  const id = 'a'.repeat(24);
  const r0 = snapshot([row(id, '旧记录')]);
  const r1 = snapshot([row(id, '电路')]);
  const r2 = snapshot([row(id, '力学')]);
  remote.exec(fullStatements(r0).join('\n'));
  remote.exec(plan('sync', r1, await read()).slice(0, 2).join('\n'));
  source.exec(fullStatements(r2).join('\n'));
  const wrong = cli('preflight');
  assert.equal(wrong.status, 1);
  assert.match(wrong.stderr, /baseline/);
  assert.equal((await read()).meta.get('syncPending'), r1.revision);
  source.exec(fullStatements(r1).join('\n'));
  const recovery = cli('preflight');
  assert.equal(recovery.status, 0, recovery.stderr);
  verify(r1, await read()); // Crucial: verify R1 was really published, not just planned.
  source.exec(fullStatements(r2).join('\n')); // Now it is safe to collect R2.
  const prepare = cli('prepare');
  assert.equal(prepare.status, 0, prepare.stderr);
  verify(r1, await read());
  const apply = cli('apply');
  assert.equal(apply.status, 0, apply.stderr);
  verify(r2, await read());
});

test('empty remote requires explicit full with reviewed empty marker; failed reads do not become empty', async () => {
  const remote = await readRemote(async () => []);
  const target = snapshot([row('a')]);
  assert.throws(() => plan('sync', target, remote), /baseline/);
  assert.throws(() => plan('full', target, remote), /confirm/);
  assert.match(plan('full', target, remote, 'empty').join('\n'), /CREATE VIRTUAL TABLE/);
  await assert.rejects(readRemote(async () => { throw new Error('offline'); }), /offline/);
  await assert.rejects(readRemote(async () => [{ name: 'data' }]), /Incomplete/);
});
