# skillre DSH 插件市场索引

这个仓库是 `@skillre/dsh-plugin-*` 的**托管索引**，格式为 DSH 插件市场索引格式 1。

- 索引地址：https://skillre.github.io/dsh-plugin-market/index.json
- 在 DSH → Plugins → More（Experimental plugins）→ Custom plugin markets → Discover → Index sources 中添加上面的 URL。

## 索引怎么来的

**索引是 npm 的投影，不是任何仓库的产物。** `.github/workflows/rebuild-index.yml` 定时（cron 每小时尝试一次；GitHub 的 schedule 可能延迟数小时）扫描 npm 上的 `@skillre/dsh-plugin-` 包，重建 `index.json` 和 `icons/`，有变化才提交。

因此：

- 插件发版后**不需要**任何额外操作，下一次扫描成功时自动出现。
- 不需要跨仓库 token，也不需要知道舰队仓库在哪。
- 如果发版后超过约一天还没出现，去 Actions 标签页看扫描是否失败。

## 本地重建

```sh
node scripts/build-index.mjs
```

环境变量：`PLUGIN_SCOPE`、`PACKAGE_PREFIX`、`INDEX_URL`、`OUTPUT_DIR`、`NPM_REGISTRY`。

## 展示信息在哪配置

卡片标题和描述来自包内发布的 `locale/en.json` / `locale/zh.json`；分类和标签在 `scripts/build-index.mjs` 顶部的 `PRESENTATION` 表里。

**不要手改 `index.json` 和 `icons/`** —— 下次扫描会覆盖。
