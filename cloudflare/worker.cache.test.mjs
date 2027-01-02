import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
import test from "node:test";
import worker, { WORKS_PAGE_SQL } from "./worker.mjs";
import { SEO_CONSTANTS } from "./seo.mjs";
import exporter from "../dist/scripts/exportD1Sql.js";

function fixture(t) {
  const db = new DatabaseSync(":memory:");
  const rows = Array.from({ length: 401 }, (_, i) => ({
    id: String(i).padStart(24, "0"), name: `静力学${i}`, contentLength: i, userID: null, userName: "作者",
    editorID: null, editorName: null, year: 2025, summary: "摘要", primaryDiscipline: null,
    secondaryDiscipline: null, keyWords: null, readability: 1, taggingModel: null, source: null,
  }));
  const snapshot = exporter.snapshot(rows);
  db.exec(exporter.fullStatements(snapshot).join("\n"));
  const queries = [], writes = [], assets = [], cache = new Map();
  const previous = globalThis.caches;
  globalThis.caches = { default: {
    async match(key) { return cache.get(key.url)?.clone(); },
    async put(key, value) { cache.set(key.url, value); },
  } };
  t.after(() => { globalThis.caches = previous; db.close(); });
  const env = {
    DB: { prepare(sql) {
      queries.push(sql);
      const statement = db.prepare(sql);
      let args = [];
      return {
        bind(...params) { args = params; return this; },
        first() { return statement.get(...args); },
        all() { return { results: statement.all(...args) }; },
      };
    } },
    ASSETS: { async fetch(request) {
      assets.push(request);
      return new Response(readFileSync(new URL("./public/index.html", import.meta.url)), { headers: { "content-type": "text/html" } });
    } },
  };
  async function get(path, headers = {}) {
    const request = new Request(`https://s.pltown.online${path}`, { headers });
    const result = await worker.fetch(request, env, { waitUntil(promise) { writes.push(promise); } });
    await Promise.all(writes);
    return result;
  }
  return { env, cache, db, queries, get, assets };
}

test("topic GET uses real HTML cache path before D1; irrelevant query and client headers do not fragment it", async t => {
  const { get, queries, assets } = fixture(t);
  const first = await get("/q/力学?from=ad", { cookie: "private", range: "bytes=0-1", "if-none-match": "client" });
  assert.equal(first.headers.get("x-pl-cache"), "MISS");
  assert.match(first.headers.get("cache-control"), /s-maxage=600/);
  const body = await first.text();
  assert.match(body, /关于力学的作品/);
  assert.match(body, /静力学0/);
  assert.equal(assets[0].headers.get("cookie"), null);
  assert.equal(assets[0].headers.get("range"), null);
  assert.equal(assets[0].headers.get("if-none-match"), null);
  const hit = await get("/q/力学?utm_source=other");
  assert.equal(hit.headers.get("x-pl-cache"), "HIT");
  assert.equal(await hit.text(), body);
  assert.equal(queries.length, 1);
  assert.equal(assets.length, 1);
  const other = await get("/q/黑洞");
  assert.match(await other.text(), /noindex,follow/);
  assert.equal(queries.length, 2);
});

test("catalog accepts existing URLs, checks bounds, uses indexed page IDs and skips D1 on hits", async t => {
  const { get, queries, db } = fixture(t);
  assert.equal(exporter.PAGE_SIZE, SEO_CONSTANTS.WORKS_PAGE_SIZE);
  for (const page of ["-1", "1.5", "1", "Infinity", "1e9", "9999999999999999999999"]) {
    assert.equal((await get(`/works?page=${page}`)).status, 301);
  }
  assert.equal(queries.length, 0);
  assert.equal((await get("/works?page=999999")).status, 404);
  assert.equal(queries.length, 1);
  const last = await get("/works?page=3");
  assert.match(await last.text(), /静力学400/);
  const count = queries.length;
  assert.equal((await get("/works?ref=x&page=3")).headers.get("x-pl-cache"), "HIT");
  assert.equal(queries.length, count);
  assert.match(await (await get("/works?page=2")).text(), /静力学200/);
  assert.ok(queries.includes(WORKS_PAGE_SQL));
  assert.ok(!queries.some(sql => sql.includes("OFFSET")));
  const plan = db.prepare(`EXPLAIN QUERY PLAN ${WORKS_PAGE_SQL}`).all();
  assert.ok(plan.some(row => /SEARCH d USING INDEX .*\(id=\?\)/.test(row.detail)));
});

test("publication between metadata and row reads does not cache a mixed catalog", async t => {
  const { get, db, cache, env } = fixture(t);
  const prepare = env.DB.prepare;
  env.DB.prepare = sql => {
    if (sql === WORKS_PAGE_SQL) db.exec("UPDATE meta SET value = value || 'x' WHERE key='contentRevision'");
    return prepare(sql);
  };
  assert.equal((await get("/works?page=3")).status, 503);
  assert.equal(cache.size, 0);
});

test("broken page list fails closed, only legacy valid pages use OFFSET, errors are not cached", async t => {
  const { get, db, queries, cache, env } = fixture(t);
  db.exec("DELETE FROM meta WHERE key GLOB 'worksPage:*'");
  assert.equal((await get("/works?page=3")).status, 503);
  assert.ok(!queries.some(sql => sql.includes("OFFSET")));
  env.ASSETS.fetch = async () => new Response("error", { status: 500 });
  assert.equal((await get("/q/热")).status, 503);
  assert.equal(cache.size, 0);
  db.exec("DELETE FROM meta WHERE key='contentRevision'");
  assert.equal((await get("/works?page=3")).status, 200);
  assert.ok(queries.some(sql => sql.includes("OFFSET")));
  const before = await (await get("/api/meta")).json();
  db.exec("UPDATE meta SET value='400' WHERE key='rowCount'");
  const after = await (await get("/api/meta")).json();
  assert.equal(before.totalRecords, 401);
  assert.equal(after.totalRecords, 400);
  assert.equal(cache.size, 1);
});
