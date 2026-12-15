# YoutubeShortDownloader — 免费 YouTube Shorts 下载器

<div align="center">

![YoutubeShortDownloader 站点](/public/static/images/geekskai-blog.png)

[![GitHub stars](https://img.shields.io/github/stars/geekskai/youtubeshortdownloader?style=social&label=Stars)](https://github.com/geekskai/youtubeshortdownloader)
[![Deploy with Vercel](https://vercel.com/button)](https://vercel.com/new/git/external?repository-url=https://github.com/geekskai/youtubeshortdownloader)

[在线站点](https://youtubeshortdownloader.com/) · [English README](https://github.com/geekskai/youtubeshortdownloader/blob/main/README.md)

**本项目由开源博客模板 [geekskai/blog](https://github.com/geekskai/blog) 演进、改造而来，现专注于 YouTube Shorts 下载与配套内容。**

</div>

---

## 项目说明

**YoutubeShortDownloader**（[youtubeshortdownloader.com](https://youtubeshortdownloader.com/)）是一个基于 **Next.js** 的站点，提供 **免费的 YouTube Shorts 下载器**（粘贴链接、保存 MP4），并保留 **MDX 博客/教程** 能力，便于做 SEO 与长尾说明文。

- **上游来源**：代码与架构最初来自 **[geekskai/blog](https://github.com/geekskai/blog)**（Next.js App Router、Contentlayer2、Tailwind、MDX 内容管线等）。
- **当前方向**：从「通用博客模板」调整为 **YoutubeShortDownloader 产品** — 站点文案与工具围绕 YouTube Shorts 下载场景，而非泛博客主题。

若原博客模板对你有帮助，也欢迎给 **[geekskai/blog](https://github.com/geekskai/blog)** 点个 Star。

## 主要特性

- **下载器**：粘贴 YouTube Shorts 链接，保存为 MP4，支持移动端与桌面端。
- **内容**：`data/blog` 下的 **MDX** 文章（支持 KaTeX、front matter、FAQ 等）。
- **国际化**：`app/[locale]` + [next-intl](https://next-intl-docs.vercel.app/) 多语言路由。
- **性能与 SEO**：Next.js 14、静态生成策略以仓库配置为准；含站点地图、IndexNow 等脚本。

## 技术栈

| 领域 | 技术 |
|------|------|
| 框架 | **Next.js 14**（App Router）、**React 18**、**TypeScript** |
| 内容 | **contentlayer2**、**MDX** |
| 样式 | **Tailwind CSS 3** |
| 国际化 | **next-intl** |
| 可选集成 | **Pliny**（分析、评论等，按需开启） |

## 快速开始

```bash
git clone https://github.com/geekskai/youtubeshortdownloader.git
cd youtubeshortdownloader
yarn
yarn dev
```

**Windows（PowerShell）** 若需要：

```powershell
$env:PWD = (Get-Location).Path
yarn dev
```

浏览器访问 [http://localhost:3000](http://localhost:3000)（端口以终端输出为准）。

## 下载服务与数据库

[迭代总方案 V3.0](./ITERATION_PLAN_V3.0.md) 汇总了六入口下载需求、开发状态和待验收清单。

六个入口共用 Neon PostgreSQL。当前游客每天共用 3 次免费机会，按 UTC 自然日重置。登录账户的 5 次额度从 Phase 2 开始启用。

1. 使用 Node.js 22.9 或更高版本。在本地 `.env.local` 配置 Neon 连接池地址 `DATABASE_URL` 和同一分支的直连迁移地址 `DATABASE_URL_UNPOOLED`。应用和迁移使用独立权限，密钥只在服务端使用。
2. 切换前设置 `DOWNLOAD_CREATION_ENABLED=false`。检查 [Drizzle 迁移](./drizzle)，先在隔离分支执行 `yarn db:migrate`。若旧环境已有数据，先冻结创建并核对当日额度、任务、别名及未结算费用。建表命令不会导入历史账本。
3. 配置至少 32 个字符的 `MEDIA_COOKIE_SECRET`、`LUMOX_API_KEY`、`LUMOX_DAILY_CREDITS` 和 `CRON_SECRET`。单次预占上限 `LUMOX_MAX_CREATE_COST` 默认 10，实际费用按可信凭据独立结算。
4. [定时任务](./vercel.json) 每 5 分钟对账，每天清理临时数据。部署前应用 [0002 迁移](./drizzle/0002_delivery_recovery.sql)，用于保存交付失败和待复查的历史费用。每轮最多扫描 50 条，费用队列满时为临近过期的文件预留 10 个检查名额。确认文件无法交付时释放用户预占，保留上游实际支出。上线前核对 Vercel 套餐支持的频率。关闭新建不影响已有任务对账。用 `yarn db:review` 只读查看待核对记录，禁止用重新创建下载来恢复原任务。
5. 用 `yarn db:review --after <owner>:<taskId>` 翻页，或用 `--task <taskId>` 查询指定任务。独立核实归属和费用后，首次补账用 `--resolve`，已结算费用调整用 `--apply`。仅在确认上游拒绝且未收费、没有记录号时，才可用空记录号和零费用释放预占。证据字段和输入方式见下方链接。
6. 完整回归 `yarn test:media` 和 CI 必须运行 PostgreSQL 集成测试。传入本机测试库的 `MEDIA_TEST_PG_SOCKET` 和 `PGUSER`，缺少套接字时完整回归失败。测试创建独立临时数据库并拦截全部 Lumox 请求。只运行离线单元测试可用 `yarn test:media:unit`。

详见[环境变量、上线切换、人工对账与测试说明](./README.md#downloader-configuration)。

部署前按序执行至 [0003 迁移](./drizzle/0003_free_download_monitor.sql)。账户异常或余额为零时，新建暂停至少 5 分钟，原任务仍可查询和保存。可选服务端变量 `MEDIA_ALERT_WEBHOOK_URL` 指向 HTTPS 告警接收端，未配置时只写日志。

每天 02:15 UTC 清理后汇总前一日数据。`yarn db:review --summary YYYY-MM-DD` 只读重算指定日期，不发送通知。额度比对仅覆盖当日和前一日，疑似重复收费需核对凭据后再调整。

## 目录结构（摘要）

- `app/[locale]/` — 页面、布局与工具路由。
- `data/blog/` — MDX 文章与元数据。
- `contentlayer.config.ts` — 内容模型与 MDX 处理。
- `messages/` — `next-intl` 文案。
- `scripts/` — 构建与 IndexNow 等脚本。

## 部署

### Vercel

[![Deploy with Vercel](https://vercel.com/button)](https://vercel.com/new/git/external?repository-url=https://github.com/geekskai/youtubeshortdownloader)

在 Vercel 项目设置中配置所需环境变量（统计、Giscus、各类可选 API）。以仓库内 `.env.example` 为准（若有），只填你实际启用的项。

### 其他托管

部分环境可使用：

```bash
EXPORT=1 UNOPTIMIZED=1 yarn build
```

具体请结合 `next.config.js` 与托管方文档。

## 参与贡献

欢迎提交 Issue 与 PR：缺陷修复、文档、无障碍与符合站点定位的新工具。

## 开源协议

[MIT](https://github.com/geekskai/youtubeshortdownloader/blob/main/LICENSE) © [geeks kai](https://youtubeshortdownloader.com)

### 上游与致谢

- **博客基底**：[geekskai/blog](https://github.com/geekskai/blog)。
- **第三方**：个别工具可能基于其他 MIT 项目改编，详见各工具目录下的 `ATTRIBUTION.md` 或许可说明。

---

<div align="center">

由 [YoutubeShortDownloader](https://youtubeshortdownloader.com/) 维护

</div>
