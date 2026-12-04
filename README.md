# nTools

本地优先的纯静态 AI 效率工作台，集 **待办、笔记、nChat、邮件维护、创意工坊（13 个内置小工具）** 于一体。无需安装、构建或后端服务，双击 `ntools.html` 即可离线运行，所有数据仅保存在本机浏览器（使用 AI 对话或生成时仅向你配置的模型端点发起请求）。

![nTools](img/main.png)

## 模块简介

- **待办事项**：多视图清单（今天 / 本周 / 逾期 / 无截止时间）、优先级、置顶、循环任务、全景时间线、AI 文本识别填表、回收站，备注支持 Markdown 与 `[[笔记]]` / `[[todo:…]]` 双向引用。
- **笔记本**：Obsidian 风格本地 Markdown 笔记库，支持编辑 / 分屏 / 阅读模式、文件夹、`[[双向链接]]`、大纲与关系图、全文检索、图片附件、斜杠指令、回收站与 JSON / ZIP 导入导出。
- **nChat**：多会话 AI 对话（按端点隔离）、流式输出与思考过程计时、消息编辑/分支版本、图片与文本附件、KaTeX 公式、Token 统计，支持导出 Markdown 或一键存入笔记本。
- **邮件维护**：本地邮箱与分组管理、多条件筛选、批量选择与多格式收件人生成、JSON 迁移与备份。
- **创意工坊**：支持一句话生成单页 HTML 应用（多轮迭代 + 10 个历史版本回退），内置 **13 个工具**——科学计算器、番茄钟、计时器、实时薪资、世界时钟、JSON 助手、倒数日、随机抽签、单位换算、颜色与对比度、二维码生成、图片处理、Web 助手。

## 使用说明

1. **直接打开**：下载仓库并保持目录结构不变，用浏览器双击打开 `ntools.html`（推荐 Chromium 102+、Chrome、Edge 或 Safari 16+）。
2. **配置 AI（可选）**：点击左下角 **设置 → 模型端点**，添加 OpenAI 兼容接口（Base URL、Model ID，内网免鉴权网关可不填 API Key），即可使用 nChat、待办 AI 识别与创意工坊生成功能。
3. **外观与性能**：支持深色 / 浅色模式及 **Lite 性能模式**（关闭毛玻璃、阴影与位移动效，低配设备自动启用，也支持 URL 参数 `?fx=lite` / `?fx=full`）。桌面端为左侧导航，移动端（≤768px）自动切换为底部悬浮导航。
4. **数据备份**：可在 **设置 → 数据** 一键打包导出全量 ZIP（含笔记 Markdown、图片、自定义小工具与校验清单，默认不含 API Key），或开启定时自动备份至本机 IndexedDB。换机或清理浏览器前请先手动导出备份。

## 技术说明

- **零构建纯静态**：经典 `<script defer>` + `window.NC` 命名空间 + IIFE 作用域隔离，无 ES Module 与外网依赖，原生兼容 `file://` 协议与离线断网环境。
- **按需加载与分层架构**：`core` / `storage` / `durability` / `schema-*` / `*-store` / `*-view` 清晰分层；重模块（笔记、聊天、创意工坊、时间线、设置、ZIP）在首次访问时动态加载。
- **存储可靠性**：IndexedDB（笔记、聊天、创意工坊、自动备份）+ localStorage（待办、邮箱、端点、偏好），内置单写者租约、写后 `revision` 校验、破坏性操作前自动快照与回收站。
- **安全与沙箱**：Markdown 经 `marked` + `DOMPurify` 净化；创意工坊 AI 生成物通过独立 `blob:` iframe + CSP 沙箱运行（无 `same-origin`），与主应用数据完全隔离。
- **统一视觉与兼容基线**：全局 CSS 设计令牌（`css/tokens.css`）同时驱动主应用、邮件模块与全部内置工具（主题/Lite 通过 `postMessage` 热同步）；面向 Chromium 102+ 编写，避免不兼容的新特性，并提供 `checks/compat-check.html` 与 `checks/tests.html` 用于环境自检与回归测试。

## 部署方法

### 1. 本地 / 内网分发（含信创 ARM / 麒麟 / Chromium 102）

- 完整拷贝 `ntools.html`、`css/`、`js/`、`img/`、`checks/` 至目标目录，保持相对路径不变即可双击使用。
- 建议首次在目标终端打开 `checks/compat-check.html` 验证环境。
- 如在 `file://` 下直连内网 AI 网关，网关需放行跨域请求头：
  - `Access-Control-Allow-Origin: *`
  - `Access-Control-Allow-Headers: authorization, content-type`
  - `Access-Control-Allow-Methods: POST, OPTIONS`
- 版本升级直接覆盖文件即可，旧版数据结构会自动迁移。

### 2. 静态网站与 PWA 部署

可直接托管至任意静态服务器（Nginx、Cloudflare Pages、GCS、GitHub Pages 等），保留根目录的 `ntools.html`、`manifest.webmanifest`、`sw.js` 与 `css/`、`js/`、`img/`：

- `ntools.html`、`sw.js`、`manifest.webmanifest` 需配置 `Cache-Control: no-cache, max-age=0, must-revalidate`（并在 CDN 侧绕过缓存），确保版本更新即时生效。
- `css/`、`js/`、`img/` 可配置长缓存；更新资源时同步递增 `sw.js` 中的 `CACHE_VERSION`。
- GCS + Cloudflare（含 Access 鉴权与缓存规则）的完整操作步骤见 [DEPLOYMENT.md](DEPLOYMENT.md)。

## 许可

[MIT License](LICENSE)
