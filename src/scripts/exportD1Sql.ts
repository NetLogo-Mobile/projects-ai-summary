import { createHash } from 'node:crypto';
import fs from 'fs';
import path from 'path';

import { config } from '../config';
import { all, initDatabase } from '../db/client';

// D1 对单条 SQL 语句有 100KB 上限（超出报 SQLITE_TOOBIG），因此除了行数上限外，
// 还要按语句字节数分批：FTS 语句里的中文分词（unigram + bigram）会让单行文本
// 膨胀约 4 倍，仅按行数分批会让 FTS 语句贴线超限。字节上限留 10KB 余量。
export const INSERT_BATCH_SIZE = 20;
export const INSERT_MAX_BYTES = 90 * 1024;

export const DATA_COLUMNS = [
  'id',
  'name',
  'contentLength',
  'userID',
  'userName',
  'editorID',
  'editorName',
  'year',
  'summary',
  'primaryDiscipline',
  'secondaryDiscipline',
  'keyWords',
  'readability',
  'taggingModel',
  'source',
] as const;

export const FTS_COLUMNS = [
  'id',
  'name',
  'keyWords',
  'primaryDiscipline',
  'secondaryDiscipline',
  'userName',
  'editorName',
  'source',
  'summary',
] as const;

const CJK_RUN = /[\u3400-\u9fff\uF900-\uFAFF]+/g;

export function toFtsText(value: unknown): string {
  const text = String(value ?? '');
  if (!text) return '';
  const tokens: string[] = [];
  CJK_RUN.lastIndex = 0;
  let last = 0;
  let match: RegExpExecArray | null;
  while ((match = CJK_RUN.exec(text))) {
    pushLatinTokens(text.slice(last, match.index), tokens);
    pushCjkTokens(match[0], tokens);
    last = match.index + match[0].length;
  }
  pushLatinTokens(text.slice(last), tokens);
  return tokens.join(' ');
}

function pushLatinTokens(value: string, tokens: string[]): void {
  const parts = value.toLowerCase().match(/[a-z0-9_]+/g);
  if (parts) tokens.push(...parts);
}

function pushCjkTokens(run: string, tokens: string[]): void {
  for (let index = 0; index < run.length; index += 1) {
    tokens.push(run[index]);
  }
  for (let index = 0; index < run.length - 1; index += 1) {
    tokens.push(run.slice(index, index + 2));
  }
}

export interface RawRecord {
  id: string;
  name: string | null;
  contentLength: number | null;
  userID: string | null;
  userName: string | null;
  editorID: string | null;
  editorName: string | null;
  year: number | null;
  summary: string | null;
  primaryDiscipline: string | null;
  secondaryDiscipline: string | null;
  keyWords: string | null;
  readability: number | null;
  taggingModel: string | null;
  source: string | null;
}

export function buildStatements(
  header: string,
  rows: RawRecord[],
  renderRow: (row: RawRecord) => string,
): string[] {
  const statements: string[] = [];
  let batch: string[] = [];
  let batchBytes = Buffer.byteLength(header, 'utf8');

  const flush = (): void => {
    if (batch.length === 0) return;
    statements.push(`${header}\n${batch.join(',\n')};`);
    batch = [];
    batchBytes = Buffer.byteLength(header, 'utf8');
  };

  for (const row of rows) {
    const value = renderRow(row);
    // 每行预算包含 ",\n" 连接符，与最终语句的字节数精确一致
    const valueBytes = Buffer.byteLength(value, 'utf8') + 2;
    if (batch.length >= INSERT_BATCH_SIZE || batchBytes + valueBytes > INSERT_MAX_BYTES) {
      flush();
      if (valueBytes > INSERT_MAX_BYTES) {
        console.warn(
          `[D1] id=${row.id} 序列化后 ${valueBytes} 字节，超过单条语句 ${INSERT_MAX_BYTES} 字节上限，将以单独语句导入`,
        );
      }
    }
    batch.push(value);
    batchBytes += valueBytes;
  }
  flush();

  return statements;
}

export function dataInsertStatements(rows: RawRecord[]): string[] {
  const header = `INSERT OR REPLACE INTO data (${DATA_COLUMNS.join(', ')}) VALUES`;
  return buildStatements(
    header,
    rows,
    row => `(${DATA_COLUMNS.map(column => sqlValue(row[column])).join(', ')})`,
  );
}

function ftsValues(row: RawRecord): string[] {
  return FTS_COLUMNS.map(column => column === 'id' ? row.id : toFtsText(row[column]));
}

export function ftsInsertStatements(rows: RawRecord[]): string[] {
  const header = `INSERT INTO data_fts (${FTS_COLUMNS.join(', ')}) VALUES`;
  return buildStatements(
    header,
    rows,
    row => `(${ftsValues(row).map(sqlValue).join(', ')})`,
  );
}

export function sqlValue(value: unknown): string {
  if (value === null || value === undefined) return 'NULL';
  if (typeof value === 'number') return Number.isFinite(value) ? String(value) : 'NULL';
  const text = String(value)
    .replace(/\0/g, '')
    .replace(/'/g, "''");
  return `'${text}'`;
}

export type Manifest = { data: Map<string, string>; fts: Map<string, string> };

export function digest(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

// Include the actual FTS documents, not just the source fields or row count.
export function revision({ data, fts }: Manifest): string {
  return digest([[...data].sort(), [...fts].sort()]);
}

export const PAGE_SIZE = 200; // Same as SEO_CONSTANTS.WORKS_PAGE_SIZE; size is part of the metadata key.
export function snapshot(rows: RawRecord[]) {
  if (!rows.length) throw new Error('Refusing to publish an empty snapshot');
  const manifest: Manifest = { data: new Map(), fts: new Map() };
  const pages = new Map<string, string>();
  for (const row of rows) {
    if (!row.id || manifest.data.has(row.id)) throw new Error('Invalid or duplicate data.id');
    // Legacy snapshots declared editorName with numeric affinity. D1 stores TEXT.
    if (row.editorName != null) row.editorName = String(row.editorName);
    const values = DATA_COLUMNS.map(column => row[column]);
    if (values.some(v => v === undefined || (typeof v === 'string' && v.includes('\0')))) {
      throw new Error(`Invalid field in data.id=${row.id}`);
    }
    manifest.data.set(row.id, digest(values));
    manifest.fts.set(row.id, digest(ftsValues(row)));
  }
  // The input is already sorted by SQLite (including NULL years and BINARY id order).
  for (let i = 0; i < rows.length; i += PAGE_SIZE) {
    pages.set(`worksPage:${PAGE_SIZE}:${i / PAGE_SIZE + 1}`, JSON.stringify(rows.slice(i, i + PAGE_SIZE).map(row => row.id)));
  }
  return { rows, manifest, pages, revision: revision(manifest) };
}

export type Snapshot = ReturnType<typeof snapshot>;
export async function loadSnapshot(): Promise<Snapshot> {
  await initDatabase();
  const rows = await all<RawRecord>('SELECT * FROM data ORDER BY year DESC, id ASC');
  if (rows.some(row => !/^[0-9a-f]{24}$/.test(row.id))) throw new Error('Invalid or noncanonical snapshot ID; review before publishing');
  return snapshot(rows);
}

export function publishMetadata(target: Snapshot, previous: Map<string, string>, generatedAt: string): string[] {
  const statements: string[] = [];
  for (const key of previous.keys()) {
    if (key.startsWith('worksPage:') && !target.pages.has(key)) {
      statements.push(`DELETE FROM meta WHERE key = ${sqlValue(key)};`);
    }
  }
  const entries = new Map(target.pages);
  entries.set('rowCount', String(target.rows.length));
  entries.set('generatedAt', generatedAt);
  entries.set('contentRevision', target.revision);
  for (const [key, value] of entries) {
    if (previous.get(key) !== value) {
      statements.push(`INSERT OR REPLACE INTO meta (key, value) VALUES (${sqlValue(key)}, ${sqlValue(value)});`);
    }
  }
  if (statements.length || previous.has('syncPending')) statements.push("DELETE FROM meta WHERE key = 'syncPending';");
  return statements;
}

export function fullStatements(target: Snapshot): string[] {
  const { rows } = target;
  const statements: string[] = [
    `CREATE TABLE IF NOT EXISTS data (
  id TEXT PRIMARY KEY,
  name TEXT,
  contentLength INTEGER,
  userID TEXT,
  userName TEXT,
  editorID TEXT,
  editorName TEXT,
  year INTEGER,
  summary TEXT,
  primaryDiscipline TEXT,
  secondaryDiscipline TEXT,
  keyWords TEXT,
  readability REAL,
  taggingModel TEXT,
  source TEXT
);`,
    'CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT);',
    `INSERT OR REPLACE INTO meta (key, value) VALUES ('syncPending', ${sqlValue(target.revision)});`,
    'DROP TABLE IF EXISTS data_fts;',
    "DELETE FROM meta WHERE key GLOB 'worksPage:*';",
    'DELETE FROM data;',
  ];

  statements.push(...dataInsertStatements(rows));

  statements.push(
    'CREATE INDEX IF NOT EXISTS idx_data_year_id ON data(year, id);',
    `CREATE VIRTUAL TABLE data_fts USING fts5(
  id UNINDEXED,
  name,
  keyWords,
  primaryDiscipline,
  secondaryDiscipline,
  userName,
  editorName,
  source,
  summary,
  tokenize = 'unicode61'
);`,
  );

  statements.push(...ftsInsertStatements(rows), ...publishMetadata(target, new Map(), new Date().toISOString()));
  return statements;
}

export function writeStatements(statements: string[]): string {
  if (statements.some(sql => Buffer.byteLength(sql) > INSERT_MAX_BYTES)) {
    throw new Error('SQL statement exceeds the D1 safety margin; no file written');
  }
  const outputPath = path.resolve(config.d1ExportFile);
  if (outputPath === path.resolve(config.databasePath)) throw new Error('SQL output must not overwrite the snapshot');
  fs.mkdirSync(path.dirname(outputPath), { recursive: true });
  fs.writeFileSync(outputPath, `${statements.join('\n\n')}\n`, 'utf8');
  return outputPath;
}

async function main(): Promise<void> {
  const target = await loadSnapshot();
  const outputPath = writeStatements(fullStatements(target));
  console.log(`[D1] exported ${target.rows.length} record(s) to ${outputPath}`);
}

const isExportCli = /exportD1Sql\.(ts|js)$/.test(String(process.argv[1] || '').replace(/\\/g, '/'));
if (isExportCli) {
  main().catch((error) => {
    console.error(error);
    process.exit(1);
  });
}
