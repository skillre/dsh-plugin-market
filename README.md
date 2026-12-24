# skillre DSH 插件市场

这个仓库是 `@skillre/dsh-plugin-*` 的**托管索引**（DSH 插件市场索引格式 1），并附带一个可直接浏览的静态市场页。

- 市场页面：https://skillre.github.io/dsh-plugin-market/
- 索引地址：https://skillre.github.io/dsh-plugin-market/index.json
- 在 DSH → Plugins → More（Experimental plugins）→ Custom plugin markets → Discover → Index sources 中添加上面的索引地址。

## 索引怎么来的

**索引是 npm 的投影，不是任何仓库的产物。** `.github/workflows/rebuild-index.yml` 定时（cron 每小时尝试一次；GitHub 的 schedule 可能延迟数小时）扫描 npm 上的 `@skillre/dsh-plugin-` 包，重建以下产物，有变化才提交：

- `index.json`：DSH 插件市场格式 1，供 DSH 客户端读取，地址始终不变。
- `icons/`：插件图标。
- `stats.json`：npm 下载量与 GitHub Star 的构建时快照，独立于格式 1。

因此：

- 插件发版后**不需要**任何额外操作，下一次扫描成功时自动出现。
- 不需要跨仓库 token，也不需要知道舰队仓库在哪。
- 如果发版后超过约一天还没出现，去 Actions 标签页看扫描是否失败。

## 指标与排序

构建脚本在每次扫描时读取公开接口：

- npm 下载量：npm downloads API 的滚动近 7 天（`last-week`）与近 30 天（`last-month`）。
- GitHub Star：从包的 `repository` 解析 `skillre/<repo>`，读取 GitHub REST 的 `stargazers_count`。本地有 `gh` 时可用 `GITHUB_TOKEN=$(gh auth token) node scripts/build-index.mjs` 避免匿名限额。

`stats.json` 记录每个包里 `npm.weeklyDownloads`、`npm.monthlyDownloads`、`github.stars`，以及各自的 `measuredAt` 与 `stale`。单个接口失败时会保留上一次成功的值并标记 `stale: true`；从未测到过则写 `null`，不会把未知当成 0。

为了让 DSH 原生市场也能用这两个热度排序，`index.json` 顶层 `metadata.sortKeys` 声明了 `npm-weekly-downloads`（周下载量）和 `github-stars`（GitHub Stars），每个插件的 `metadata.sortKeys` 带对应数值。这两个排序键本身只负责排序，原生市场不会把它们的数值渲染成文字。

为了让数字也出现在 DSH 原生市场的卡片上，构建时还会为每个插件生成一个 `metric:<package>` 动态标签，标题形如 `周下载 17,825 · GitHub Stars 0`（英文界面为 `17,825 weekly downloads · 0 GitHub stars`）。它随每次扫描更新，不是实时数据；单个指标复用旧快照时，标签末尾会带上 `缓存`。这些标签也会出现在原生市场的标签筛选菜单里（选中即只保留对应的那个插件）。

## 标签筛选

DSH 原生市场已经支持筛选：分类单选，标签多选；多个标签是 **AND**（必须全部命中）。可筛选的标签来自 `index.json` 的 `metadata.labels`，每个插件在 `metadata.labels` 引用，所有用到的标签都必须先在顶层声明。

- 形态标签：`host`、`client`、`composition`。
- 领域标签：`media`（媒体与素材）、`knowledge`（知识管理）、`dev`（开发与设计）、`search`（联网检索）、`ops`（运营看板）。
- 包的 `keywords` 只参与文本搜索，不参与标签筛选。
- `metric:` 前缀的标签是构建生成的指标标签，不是人工维护的领域标签；静态市场页会忽略它们，避免与卡片上的指标区重复。

标签的中英文标题在 `scripts/build-index.mjs` 的 `LABELS` 里声明，每个插件用哪些标签由 `PRESENTATION` 表维护。新增标签时要同时改这两处。

## 静态市场页

`index.html` + `market.css` + `market.js` 是 GitHub Pages 根路径的展示页，零依赖、纯静态：

- 卡片显示分类、标签、最新版本、发布时间、npm 周/月下载量与 GitHub Stars。
- 支持关键词搜索、分类、标签多选（AND）、按发布时间/周下载/月下载/Star 排序。
- 筛选状态写入 URL 查询参数（`q`、`category`、`label`、`sort`），可分享、刷新后保留。
- 数据直接读取同目录的 `index.json` 和 `stats.json`，是构建时快照，不实时刷新；`stats.json` 缺失时仍可显示索引，指标显示为 `—`。

## 本地重建

```sh
node scripts/build-index.mjs
```

环境变量：`PLUGIN_SCOPE`、`PACKAGE_PREFIX`、`INDEX_URL`、`OUTPUT_DIR`、`NPM_REGISTRY`，以及可选的 `GITHUB_TOKEN`（或 `GH_TOKEN`）。指标采集与合并逻辑的单元测试：

```sh
node --test scripts/lib/metrics.test.mjs
```

## 展示信息在哪配置

卡片标题和描述来自包内发布的 `locale/en.json` / `locale/zh.json`；分类和标签在 `scripts/build-index.mjs` 顶部的 `PRESENTATION` 表里。

**不要手改 `index.json`、`stats.json` 和 `icons/`** —— 下次扫描会覆盖。
