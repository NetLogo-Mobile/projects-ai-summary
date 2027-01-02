# Cloudflare Search

`cloudflare/worker.mjs` 提供搜索 API，`cloudflare/public/index.html` 提供同源静态页面，查询数据来自 D1 binding `DB`。

## API

- `GET /api/meta`：数据总数、更新时间及功能状态
- `GET /api/search?keywords=力学&author=张三&yearStart=2020&yearEnd=2025&limit=20`（关键词走 FTS5 倒排，中文按字/二字切词）
- `GET /api/record?id=<作品ID>`
- `GET /w/<作品ID>`：可被搜索引擎抓取的作品详情页
- `GET /q/<关键词>`：可被搜索引擎抓取的「关于某某的作品」检索页
- `GET /works`：全部作品分页目录
- `GET /robots.txt`、`GET /sitemap.xml`：收录入口

## 数据同步

### 首次接管与回滚

1. 保留**最新 main** 的 `data.db`，不要用开发机较旧的快照覆盖它。暂停旧任务、等在途写入结束，记录 D1 Time Travel bookmark，备份 Git 快照。检查 Environment `pl-search` 中的账户、D1 Edit 令牌和数据库 ID 与 `wrangler.toml` 中的 `DB` 一致。先在独立测试库和隔离分支/仓库验证，勿让测试凭据指向生产；尤其要模拟失败导入并对比导入前后两表及 meta。流程只允许 main，两个工作流共用 `database-pipeline`，禁止其他程序同时写作品、FTS 或发布元数据。
2. 手动维护选 **audit**（只读），比较 `remote`（实测）、`stored`（旧库可能没有）、`target`（Git）以及变更/删除数量和示例 ID。CLI 等价命令是 `npm ci && npm run build && npm run sync-d1 -- audit`，需要上述凭据。只有 `remote == target` 才可 **adopt**：保留原始数据/FTS，仅补齐 revision、目录清单等元数据。未接管时常规任务在采集前停止。
3. 若旧流程已导入却没提交，**不要**用相同行数当作一致。先从 D1 按 ID 核对/取回仅远端存在的作品，审核并合并到最新 Git 快照，再 audit。若已确认要以 Git 覆盖小差异，手动 **repair**，填入刚审核的 `remote` 全值；会删除 Git 不含的记录。只有明确维护窗口且确认额度足够时才选 **full**，同样需填 `remote`（全新空库为 `empty`）。全量可能超过免费每日写额度，不是自动兜底；内容和元数据均一致时即使选 full 也不导入。缺表或列不兼容须人工检查，不自动初始化半套旧库。
4. 再 audit，确认三版本一致、差分为零、无 pending。手动选择 **deploy-worker** 单独发布，核对下方验收项后再恢复定时。出错先停用定时、audit，回退 Worker 版本不回退 D1。需要恢复数据时由管理员确认 Time Travel 的整库影响（含统计表），恢复匹配的 Git 快照并重新核验。不要把旧全量定时任务一起恢复。

### 常规流程与预算

- 唯一 cron 为 UTC `0 */8 * * *`。采集前 `preflight` 检查接管标记；如有 `syncPending`，先用已推送的精确目标重新核对、补齐或报错。采集后 `prepare` 用 [D1 REST 查询](https://developers.cloudflare.com/d1/best-practices/query-d1/) 按 `rowid` 每次最多 1,000 行读取实际 `data` 和 `data_fts`，按 ID 对固定列、所有分词字段和重复 FTS 文档做 SHA-256 核对，不依赖时间戳、行数或本地旧快照。旧标记与实测不符则阻断。核验覆盖 FTS 文档，不替代底层倒排结构完整性检查。
- 差分按 FTS `rowid` 删除旧文档、按 ID 更新数据，只写变化的 FTS/目录页和元数据。超过 500 个 ID、400 条语句、4 MiB 文件或单句 90 KiB 即停止，不拆分上线。超限先调小手动 `take`；若 Git 已领先过多，审核后按可验证的中间快照分阶段接管，或有充分预算时用 full。不要靠反复重跑消耗额度。
- 计划仅存 runner 临时目录。Git push 失败不发布 D1；push 后 `apply` 重查快照和 D1 元数据，只有非空计划才执行一次 [Wrangler 单文件导入](https://developers.cloudflare.com/d1/best-practices/import-export-data/)。`data`、FTS、分页清单和最终标记同一文件，不自行发送 BEGIN/COMMIT，也不把多次 REST 调用当事务。[官方 /import](https://developers.cloudflare.com/api/resources/d1/subresources/database/methods/import/) 在导入期间阻塞 D1；锁定的 Wrangler 4.162.0 对此路径提示失败将恢复原状态，需在测试库确认回滚和可用性影响。即使 CLI 异常，也只再读实库核对内容、发布标记、行数和所有页清单；不能核实则失败，下次从真实状态重新计划，不盲重放旧 SQL。Git 与 D1 不是同一事务，期间允许 Git 暂时领先。
- 本地 25,850 条样例每轮扫描返回约 51,700 行文档；导入后再查一轮，三次均变更时每天约 31 万返回行，另有 meta 和导入开销。SQLite EXPLAIN 为 `INTEGER PRIMARY KEY (rowid>?)` 和 `VIRTUAL TABLE INDEX 64:>`，不按 FTS 未索引 ID 排序。**返回行不等于计费行**：每阶段记录 REST `meta.rows_read`，累计超过 40 万后停止（触发查询已计费，不是全账户硬限额）；另检查 Wrangler 的读写报告和 [D1 额度](https://developers.cloudflare.com/d1/platform/pricing/)。FTS 和索引有写放大，不能保证固定日写量。25,570 → 25,850 的本地测试新增 280 条、130 个目录页变化，差分约 1.62 MB，重跑零条 SQL；这不是生产计量。

### 页面缓存、分页和限流验收

- `/q/<词>` 和 `/works?page=N` 仅缓存公开 200 HTML；保留 canonical/robots，忽略无关参数，不把用户头传给 HTML 模板。使用 [Cache API](https://developers.cloudflare.com/workers/runtime-apis/cache/) 按站点、规范路径及页码缓存，单机房 TTL 600 秒，浏览器 60 秒。发布后旧 HTML 可能短暂存在；需要强制切换时更新缓存键前缀。用真实自定义域同一机房重复 GET（非 HEAD），检查 `X-PL-Cache: MISS` 后 `HIT`、命中不查 D1；检查区域缓存绕过规则，不依赖 `CF-Cache-Status`。不同关键词和并发冷请求仍会查库。
- 目录 URL 和每页 200 条不变。按 `year DESC, id ASC` 预生成 `meta.worksPage:200:N`，每个变化页一项；深页查 `json_each` 和 `data` 主键，最多 200 个 ID。检查首尾页、跨年与翻页顺序，越界返回 404，不合法页码重定向。仅未接管旧库允许校验范围后的 OFFSET；已接管后缺页、版本切换或 pending 返回不缓存的 503。用 D1 查询统计对比切换前后深页 `rows_read`。
- **需管理员另行配置，仓库不启用限流。** 先确认区域代理、其他主机路径、现有规则和正常 IP 峰值。在 Security → Security rules → Rate limiting rules 按 [套餐限制](https://developers.cloudflare.com/waf/rate-limiting-rules/#availability) 选择 IP 计数，跨所有主题合计，起始阈值 20 请求 / 10 秒，超出 Block 10 秒。Pro 及以上用 `http.host eq "s.pltown.online" and starts_with(http.request.uri.path, "/q/") and not cf.bot_management.verified_bot`。Free 仅 1 条、不能限定 Host，可用 `starts_with(http.request.uri.path, "/q/") and not cf.bot_management.verified_bot`，**仅当全区其他主机不会误伤时**启用，否则先升级到可限定 Host 的套餐或暂缓。限流规则内 [Verified Bot 全套餐可用](https://developers.cloudflare.com/waf/troubleshooting/faq/#bots)，不要按 Chrome 或自报机器人 UA 豁免/封禁。上线前检查表达式校验和抓取类型，观察 Security Events、正规爬虫、共享出口、429 和 D1 读量；误伤即提高阈值或禁用该规则。低频分散来源、未验证爬虫及 `/api/search`、`/api/track` 不由此规则解决，后两者需独立评估。

## Cloudflare 配置

- Worker：`pl-search-cloudflare`
- D1 database：`plworks`
- D1 binding：`DB`
- Assets binding：`ASSETS`
- 站点源：`SITE_ORIGIN=https://s.pltown.online`
- Cron：每 6 小时主动提交 Google Search Console sitemap、IndexNow（Bing/Yandex/Naver/Seznam）、百度

部署凭据由 GitHub Environment `pl-search` 提供。`CLOUDFLARE_API_TOKEN` 使用 Secret，`CLOUDFLARE_ACCOUNT_ID` 使用 Variable。

部署后在 Cloudflare 控制台确认：

1. Workers & Pages → `pl-search-cloudflare` → Settings → Variables：`SITE_ORIGIN`、`INDEXNOW_KEY` 已在
2. 同一页 Secrets：
   - `BAIDU_ZHANZHANG_TOKEN`：百度搜索资源平台 → 普通收录 → 接口 token
   - `GOOGLE_SA_JSON`：Google Cloud 服务账号 JSON 全文（角色含 Search Console API）
   - `SEO_SUBMIT_KEY`：手动触发 `GET /api/seo/submit?key=` 的口令；不要复用公开的 IndexNow key
   - 可选 Variable `GOOGLE_SITE_URL`：默认 `https://s.pltown.online/`；若 GSC 用域名资源则填 `sc-domain:pltown.online`
3. Triggers：Cron `18 */6 * * *` 已启用（Cron 不依赖 `SEO_SUBMIT_KEY`）
4. 打开 `https://s.pltown.online/robots.txt` 与 `https://s.pltown.online/sitemap.xml`

搜索引擎控制台（各做一次）：

1. Google Search Console 添加 `https://s.pltown.online`，把上面的服务账号邮箱加为「所有者」，首次手动提交 `https://s.pltown.online/sitemap.xml`。之后 Worker 用 Search Console API 自动 PUT sitemap。
2. Bing Webmaster Tools 添加同一站点并提交同一 sitemap（IndexNow 之后自动推 Bing / Yandex / Naver / Seznam）
3. 百度搜索资源平台添加站点并开启「普通收录」主动推送
