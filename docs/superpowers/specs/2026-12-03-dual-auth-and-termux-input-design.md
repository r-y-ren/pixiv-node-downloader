# 双凭证鉴权（Refresh Token 优先 + Cookie 降级）与 Termux 输入修复设计文档

## 1. 意图与背景

本项目（`pixiv-node-downloader`）目前仅支持通过 Pixiv 网页版 ajax 接口配合完整 `Cookie` 抓取作品。在 Android Termux 环境下存在两个实际痛点：

1. **长期维护 Cookie 成本高**：手机端难以获取网页版完整 Cookie（`PHPSESSID` 为 `HttpOnly`，普通移动端浏览器无法通过 JS 或 F12 复制），且 Cookie 过期后需要重复提取。
2. **Termux 端直接输入 Cookie 会失败，必须手动写入 `.env.local` 才生效**，经排查存在两类根因：
   - **内存配置未热更新（代码 Bug）**：`setup.js` 将新配置写入 `.env.local` 后，未同步刷新内存中已加载的 `config` 对象和 `undici` 全局代理调度器，导致同一进程内刚完成配置就下载时，仍读取到旧占位符并报错。
   - **Termux `readline` 长文本粘贴不可靠**：完整 Cookie 常达 2000~4000+ 字节，直接粘贴到 Termux 的 Node `readline` 提示符容易触发终端缓冲区截断、换行符串行到后续提问，或夹带手机复制带来的 `Cookie:` 前缀、首尾引号、不可见零宽字符导致校验失败。

同时，用户在 Android 手机上直接走 Pixiv OAuth 浏览器登录时，容易被系统跳转至官方 Pixiv App 或卡在 `pixiv://` 回调页而无法复制 `code`；因此不能强制单一模式，需要**同时支持 `refresh_token` 和 `cookie`**，做到优先使用长期有效的 `refresh_token`，不可用时自动降级到 `cookie`，并彻底修好 Termux 上的输入体验。

---

## 2. 目标、非目标与反目标

### 目标
1. **双凭证优先与自动降级**：下载前优先检测并尝试使用 `PIXIV_REFRESH_TOKEN`（Pixiv App API）；若未配置或鉴权失败，自动降级到 `PIXIV_COOKIE`（现有网页版 ajax API）并清晰打印降级原因。
2. **彻底修复 Termux 输入失败问题**：
   - 配置保存后立即在当前进程内存生效（含凭证、代理、保存目录、并发数等全部参数）。
   - 支持多种绕过 Termux `readline` 长文本限制的输入方式：短 `PHPSESSID` 自动补全、剪贴板读取（`@clip`）、文件导入（`@file:<path>`）、以及本机/局域网简易网页配置页。
3. **提供完整的 `refresh_token` 获取与状态检测能力**：支持 OAuth2 PKCE 获取引导（供电脑或可用浏览器一次换取）以及直接粘贴已有 `refresh_token`（例如由 PixEz 等客户端导出）。
4. **保持零新增 npm 依赖与向后兼容**：继续只依赖 `undici`，不破坏现有 CLI 用法、下载目录与文件名格式、`server.js` 既有接口以及 `main.js` 导出函数签名。

### 非目标
- 不实现自动账号密码登录或内置无头浏览器（Pixiv 网页登录存在人机验证，且 Termux 难以稳定运行 Chromium）。
- 不实现 Android 原生 APK / Intent 拦截器来捕获 `pixiv://` 回调。
- 不改变动图（ugoira）输出形态（仍保存 `*_ugoira.zip` + `*_ugoira_frames.json`，不引入 `ffmpeg` 转码）。
- 不引入数据库或重型 Web 框架（保持 Node 内置 `node:http` 与 `.env.local`）。

### 反目标（出现以下情况即视为失败）
- 网络/代理不通（`fetch failed` / 超时）或 429 限流时，错误地把问题归咎于 `refresh_token` 失效并掩盖真实网络报错。
- 在局域网开启网页配置页时没有任何鉴权保护，导致同 Wi-Fi 其他设备可随意读写用户凭证。
- 通过 `setup` 修改完配置（或清除代理）后，仍需要重启进程才生效。
- 破坏只配置了 `PIXIV_COOKIE` 的老用户现有 `.env.local` 或工作流。

---

## 3. 约束条件

- **运行环境**：Node.js >= 18（ESM），兼容 Windows、Linux 服务器与 Android Termux。
- **依赖约束**：除已有 `undici` 外不新增第三方 npm 包；加密/哈希使用 `node:crypto`，HTTP 服务使用 `node:http`，子进程（调用 `termux-clipboard-get`）使用 `node:child_process`，单元测试使用 `node:test` + `node:assert`。
- **现有接口兼容**：
  - `main.js` 保留导出 `fetchArtworkList`、`getOriginalUrls`、`downloadImage`、`init`。
  - `server.js` 保留 `POST /download`、`GET /status/:taskId` 行为不变。
  - 保存结构不变：`{OUTPUT_DIR}/{artistId}/{artworkId}_p{i}.{ext}`、`{artworkId}_ugoira.zip`、`{artworkId}_ugoira_frames.json`。

---

## 4. 方案对比与选定结论

此前在讨论中对比了 3 个方案（已提前排除不稳定的账密自动登录和无法读取 `HttpOnly` Cookie 的前端书签）：

| 方案 | 做法 | 优点 | 缺点 |
|------|------|------|------|
| 方案 A：仅切 App API（`refresh_token`） | 放弃网页 Cookie，全切 OAuth2 `refresh_token` | Token 长期有效、接口直接返回原图 URL、请求数少且更抗 429 | Android 手机浏览器拿首次 `code` 容易跳官方 App 或卡在 `pixiv://` 页 |
| 方案 B：仅保留网页 Cookie + 优化输入 | 仅修配置 bug、支持短 `PHPSESSID` 与网页导入 | 改动最小 | Cookie 仍会定期过期，无法一劳永逸 |
| 方案 C：仅支持 `cookies.txt` 读取 | 读取浏览器扩展导出的 `cookies.txt` | 避免终端粘贴 | 依赖特定浏览器扩展且仍有过期问题 |

**用户选定方案**：**双模式结合（方案 A + 方案 B 融合）**——同时支持 `refresh_token`（App API）与 `cookie`（网页版 API），运行时优先检查并使用 `refresh_token`，不可用时自动降级到 `cookie`；同时彻底修复 Termux 下直接输入 Cookie 失败的问题（内存热更新 + 精简 `PHPSESSID` + 多通道导入与网页配置页）。

---

## 5. 核心设计

### 5.1 配置层与内存热更新（`config.js`）

1. **新增配置项**：
   - `config.REFRESH_TOKEN`：读取 `process.env.PIXIV_REFRESH_TOKEN || ''`。
   - `config.COOKIE`：读取经过 `normalizeCookie()` 清洗后的 `process.env.PIXIV_COOKIE`（未配置时为空字符串，彻底去掉过去用中文占位符导致的隐患）。
   - 保留其余所有配置项（`OUTPUT_DIR`、`CONCURRENCY`、`MAX_RETRY`、`RETRY_DELAY`、`USER_AGENT`、`REFERER`、`PROXY`）及 `PORT`、`API_TOKEN`。

2. **Cookie 清洗与 `PHPSESSID` 精简规则（`normalizeCookie(raw)`）**：
   - 去除首尾空白、嵌入的 `\r` / `\n`、零宽字符（`\u200B-\u200D`, `\uFEFF`）以及外层成对单/双引号。
   - 忽略大小写去除误粘贴的 `Cookie:` 请求头前缀。
   - 若清洗后不含 `=` 且匹配裸 `PHPSESSID` 形态（如 `^\d+_[A-Za-z0-9_-]{16,}$`），自动规范化为 `PHPSESSID=<值>`。
   - 校验：仅允许 ASCII 可见字符（`0x20-0x7E`）；仍含非法字符时给出明确中文提示（指出大致位置或原因）。

3. **凭证有效性校验**：
   - `hasRefreshToken()`：`config.REFRESH_TOKEN` 非空且仅含合法 ASCII 字符。
   - `hasCookie()`：`config.COOKIE` 非空且仅含合法 ASCII 字符。
   - `assertConfigValid()`：只要 `hasRefreshToken() || hasCookie()` 即通过；两者都缺失时抛出明确中文错误，引导运行 `npm run setup`。

4. **`.env.local` 持久化与内存热更新**：
   - **配置来源追踪与热更新优先级（设计决策）**：首次启动加载 `.env.local` 时维持「外部真实环境变量 > `.env.local` > 默认值」优先级，同时记录哪些 key 是启动前就存在于外部环境的（`externalEnvKeys`），哪些由 `.env.local` 提供（`localEnvKeys`）。当用户通过向导或网页表单显式保存配置时，`saveEnvConfig(partialUpdates)` 合并写回 `.env.local` 并调用 `reloadConfig()`，**立即同步更新内存 `config` 与当前进程内的 `process.env[key]`**，确保当前进程立刻生效无需重启；若被修改的 key 属于 `externalEnvKeys`，则打印醒目提醒告知用户“下次重启时外部环境变量会再次覆盖该项，如需永久生效请同步修改或清除外部环境变量”。
   - **代理显式清空 vs 未设置语义（设计决策）**：`config.PROXY` 区分「`PIXIV_PROXY` 已显式存在但为空字符串（`PIXIV_PROXY=`）」与「`PIXIV_PROXY` 未定义（`undefined`）」——只有 `PIXIV_PROXY` 为 `undefined` 时才回退读取 `HTTPS_PROXY` / `HTTP_PROXY`；当用户在配置中显式选择不用代理并写入 `PIXIV_PROXY=` 时，强制直连，不回退到 shell 的 `HTTP_PROXY`/`HTTPS_PROXY`。
   - `.env.local` 写入时清理任何换行符，解析时安全处理含 `=` 的值，不再误删值内部原有引号（仅在值首尾成对且是写入时包裹的情况下去引号）。
   - **代理热切换（`applyProxyDispatcher(proxyUrl)`）**：当 `config.PROXY` 变为非空时执行 `setGlobalDispatcher(new ProxyAgent(proxyUrl))`；当被清空时重置为 `setGlobalDispatcher(new Agent())`（使用 `undici` 的 `Agent`）。

### 5.2 OAuth2 鉴权与降级决策模块（新增 `auth.js`）

1. **OAuth2 PKCE 常量与签名**：
   - 使用 Pixiv Android App 公开 OAuth 参数（`client_id`、`client_secret`、`hash_secret`、`User-Agent`、`https://oauth.secure.pixiv.net/auth/token`、`https://app-api.pixiv.net/web/v1/login`、`redirect_uri: https://app-api.pixiv.net/web/v1/users/auth/pixiv/callback`）。
   - 每次请求 OAuth 接口计算 `X-Client-Time`（ISO 8601 UTC 字符串）与 `X-Client-Hash`（`md5(clientTime + hashSecret)`）。

2. **PKCE 登录辅助**：
   - `createPkceLoginSession()`：使用 `crypto.randomBytes(32)` 生成 base64url `code_verifier` 和 SHA-256 `code_challenge`，返回 `{ codeVerifier, codeChallenge, loginUrl }`。
   - `extractAuthCode(input)`：兼容用户粘贴完整回调 URL（`pixiv://account/login?code=...` 或 `https://app-api.pixiv.net/.../callback?code=...`）或纯 `code` 字符串。
   - `exchangeCodeForToken(codeOrUrl, codeVerifier)`：向 OAuth 接口提交 `grant_type=authorization_code`，返回 `{ accessToken, refreshToken, expiresIn, user }`。

3. **Token 刷新与缓存**：
   - `getAccessToken({ forceRefresh = false } = {})`：
     - 内存缓存 `{ accessToken, expiresAt, sourceRefreshToken }`；若 `sourceRefreshToken` 与当前 `config.REFRESH_TOKEN` 不同（例如用户热更新了配置），自动失效缓存。
     - 提前 60 秒视为临期并触发刷新；并发调用复用同一个进行中的刷新 Promise，避免重复刷新。
     - **Token 轮换持久化策略（设计决策）**：若 Pixiv 返回了新的 `refresh_token` 且与当前不同，立即更新内存中的 `config.REFRESH_TOKEN` 与缓存；仅当 `PIXIV_REFRESH_TOKEN` 由 `.env.local` 管理（非纯外部环境变量部署）时才写回 `.env.local`（写入包裹 `try/catch`，只读文件系统报错时仅记录警告不中断下载）；若来自外部环境变量，则只更新内存并打印警告提醒运维方更新环境变量，避免在容器/无状态部署中意外落盘明文凭证。
   - **错误分类（关键）**：定义清晰的错误类型或错误码属性（如 `err.authError = true` vs `err.networkError = true`）：
     - OAuth 返回 HTTP 400 / 401 / 403 或响应含 `invalid_grant` / `invalid_token` / `errors.system` 鉴权错误 → 标记为 `authError`（触发降级）。
     - `fetch` 网络层抛错（DNS、超时、代理未开等）或 HTTP 429 / 5xx → 标记为非鉴权错误（网络/限流问题），**不误判为 Token 失效**。

4. **双模式探测与解析（`resolveAuthMode()` 与 `checkAuthStatus()`）**：
   - `resolveAuthMode()` 供 `init()` 调用：
     1. 若 `hasRefreshToken()`：尝试 `getAccessToken()`。
        - 成功 → 返回 `{ mode: 'app', accessToken }`。
        - 失败且为 `authError` → 若 `hasCookie()`，打印中文日志说明 `refresh_token` 不可用及原因，自动返回 `{ mode: 'cookie', fallbackReason }`；若无 Cookie 则抛出带指引的鉴权错误。
        - 失败且为 `networkError` / 限流 → 直接抛出网络/代理错误（避免掩盖代理配置问题）。
     2. 否则若 `hasCookie()` → 返回 `{ mode: 'cookie' }`。
     3. 否则抛出未配置凭证错误。
   - `checkAuthStatus()` 供 CLI「测试登录状态」和网页配置页「测试凭证」调用：分别检测 `refresh_token` 是否可刷新（以及当前用户昵称/ID，若接口返回）与 `cookie` 是否有效（发一个轻量 Pixiv 接口探测），返回结构化结果。

### 5.3 双通道抓取与降级执行（`main.js`）

1. **App API 通道（当 `mode === 'app'`）**：
   - **拉取画师全部作品列表**：依次请求：
     - `GET https://app-api.pixiv.net/v1/user/illusts?user_id={artistId}&type=illust&filter=for_ios`（含插画与动图）
     - `GET https://app-api.pixiv.net/v1/user/illusts?user_id={artistId}&type=manga&filter=for_ios`（漫画）
     - 跟随返回的 `next_url` 持续翻页，按 `illust.id` 去重。
     - 请求头：`Authorization: Bearer <accessToken>`、`User-Agent`（Pixiv App UA）、`App-OS`、`App-OS-Version`、`Accept-Language`。
     - 若请求返回 401（Token 刚失效），自动强制刷新一次 `access_token` 重试；若重试仍 401/403，标记为 `authError`。
   - **解析原图地址**：
     - 插画/漫画（`type === 'illust' || type === 'manga'`）：
       - 单图取 `illust.meta_single_page?.original_image_url`；
       - 多图取 `illust.meta_pages.map(p => p.image_urls?.original).filter(Boolean)`；
       - 无需像网页版那样对每个作品再发一次 `/ajax/illust/{id}` 请求。
     - 动图（`type === 'ugoira'`）：
       - 请求 `GET https://app-api.pixiv.net/v1/ugoira/metadata?illust_id={id}` 获取 `ugoira_metadata.zip_urls.medium` 与 `ugoira_metadata.frames`。
       - 优先尝试将 `ugoira600x600.zip` 替换为 `ugoira1920x1080.zip` 下载原尺寸包；若原尺寸下载返回 HTTP 404，自动回退下载 `zip_urls.medium`。
       - 帧信息保存为 `{artworkId}_ugoira_frames.json`（保留 `mimeType: 'image/jpeg'` 与 `frames` 字段，与原格式一致）。
   - **运行时二次降级保护**：如果在 App API 拉取画师列表阶段（尚未开始下载文件）遇到 `authError` 且用户同时配置了 `PIXIV_COOKIE`，自动打印日志并无缝降级到 Cookie 网页通道执行完整下载，不中断本次任务。

2. **Cookie 网页通道（当 `mode === 'cookie'` 或降级触发）**：
   - 沿用现有 `fetchArtworkList`（`/ajax/user/{id}/profile/all`）、`getArtworkMeta`（`/ajax/illust/{id}`）、`getUgoiraMeta`（`/ajax/illust/{id}/ugoira_meta`）与 `getOriginalUrls`。
   - 两者共用同一个并发限制器 `createLimiter(config.CONCURRENCY)` 与 `downloadImage(url, savePath)`（下载 `i.pximg.net` 时只需 `Referer` + `User-Agent`）。

3. **对外导出兼容性（设计决策）**：
   - 保留 `init(artistId, options)`、`fetchArtworkList(artistId)`、`getOriginalUrls(artworkId)`、`downloadImage(url, savePath)` 导出签名不变。
   - **统一双模式语义**：不仅 `init()`，直接调用 `fetchArtworkList(artistId)` 和 `getOriginalUrls(artworkId)` 也支持双凭证自动决策（`refresh_token` 优先、鉴权失败降级到 Cookie）：
     - `fetchArtworkList(artistId)` 在 App API 模式下复用分页列表并返回去重后的作品 ID 数组；
     - `getOriginalUrls(artworkId)` 在 App API 模式下调用 `GET https://app-api.pixiv.net/v1/illust/detail?illust_id={artworkId}` 解析单图/多图/动图原图地址；
     - `init(artistId, options)` 在 App API 模式下则直接使用列表页返回的作品完整对象（避免逐个作品触发 N+1 次 `/v1/illust/detail` 请求，仅动图按需请求 `/v1/ugoira/metadata`）。
   - `init()` 返回结果在原有 `{ success, failed, failedIds }` 基础上附带 `authMode`（`'app'` 或 `'cookie'`）方便日志和 `server.js` 状态展示。

### 5.4 Termux 友好配置交互与本机/局域网网页配置（`setup.js`、`app.js`、`server.js`）

1. **特殊输入语法（解决 Termux `readline` 长文本粘贴截断）**：
   - 在输入 `refresh_token` 或 `cookie` 时统一支持 3 种来源：
     - **直接输入/粘贴**：适合 40 字符左右的 `refresh_token` 或裸 `PHPSESSID`。
     - **`@clip`**：自动调用 `termux-clipboard-get` 读取 Android 系统剪贴板（绕过终端粘贴缓冲区）；若未安装 `termux-api` 或非 Termux 环境，提示安装 `pkg install termux-api` 或改用网页配置/`@file`。
     - **`@file:<文件路径>`**：直接读取文本文件（如 `@file:/sdcard/Download/cookie.txt`）。
   - 在 `refresh_token` 提示处额外支持输入 `@login`：直接进入内置 PKCE 引导流程（生成登录链接，并在有 `termux-open-url` 时提示可尝试打开；粘贴回调 URL 或 `code` 即自动换取 `refresh_token`）。

2. **配置向导调整（`setup.js`）**：
   - `runSetupWizard(existingRl)`：
     - 将凭证配置拆分为「Refresh Token（推荐，留空跳过）」与「Cookie / PHPSESSID（降级备用，留空跳过）」，只要两者**至少配置其一**即可通过。
     - 保存 `.env.local` 后立即调用 `saveEnvConfig(...)` + `reloadConfig()`，确保同进程后续操作立刻生效。
   - 新增 `runCredentialWizard(existingRl)`：只修改 Refresh Token / Cookie（及可选代理），免去每次过完 8 个配置项。

3. **本机 / 局域网网页配置页（`server.js` + `app.js`）**：
   - 复用 Node 内置 `node:http`，提供一个纯 HTML 单页表单（零外部静态资源依赖，手机端竖屏友好）：
     - **可编辑字段白名单（设计决策）**：无论是临时 `web-setup` 还是常驻 `server.js`，`/setup` 与 `POST /setup` 严格仅允许读写 **3 项凭证/网络字段**：`PIXIV_REFRESH_TOKEN`、`PIXIV_COOKIE`（支持完整 Cookie 或只填 `PHPSESSID`）、`PIXIV_PROXY`（均支持留空保留原值或显式勾选清空）。不通过 HTTP 暴露 `PIXIV_OUTPUT_DIR`、`API_TOKEN`、`PORT` 等高危或需重绑端口的字段（这些项仍通过 CLI `setup` 或 `.env.local` 管理）。
     - 敏感字段默认打码展示，提供「保存配置」与「测试凭证状态」按钮，保存后立即写入 `.env.local` 并热更新内存。
   - **两种使用场景与安全机制**：
     - **独立临时配置模式（由 `app.js` 主菜单触发）**：监听 `0.0.0.0`（端口取 `PORT` 或自动回退可用端口），启动时生成一次性 8 位随机 `pin`，终端打印两个带 `pin` 的完整链接（本机 `http://127.0.0.1:<port>/setup?pin=...` 与本机局域网 IP `http://<lan-ip>:<port>/setup?pin=...`）。所有读写配置请求必须携带正确 `pin`；页面保存成功后可按提示关闭返回主菜单。
     - **常驻服务模式（`server.js` / `npm run server`）**：保留原有 `POST /download` 与 `GET /status/:taskId`；同时挂载 `/setup` 与 `/auth/test` 路由。若配置了 `API_TOKEN`，页面提交与测试接口均要求校验 `API_TOKEN`（页面提供 Token 输入框，并通过请求头传 `Authorization: Bearer ...`）；若未配置 `API_TOKEN`，则默认仅允许本机回环地址（`127.0.0.1` / `::1`）访问 `/setup` 与 `/auth/test`，防止无 Token 时被局域网任意读写凭证。

4. **主菜单与快捷命令（`app.js`）**：
   - **首次未配置启动行为（设计决策）**：
     - 当 `npm start` 或 `node app.js <画师UID>` 或 `node app.js server` 检测到 `!isConfigured()` 时，不再强制直接进入命令行输入，而是先让用户在 2 种方式里二选一：`1. 命令行向导配置（支持 Refresh Token / 短 PHPSESSID / @clip / @file）` 或 `2. 网页快速配置（在手机浏览器或局域网电脑粘贴，避免 Termux 粘贴截断）`，配置完成并热更新后自动继续后续流程。
     - 直接运行底层 `node server.js`（`npm run server`）时保持非交互直接启动（适配服务器/守护进程），允许启动后在回环地址或凭 `API_TOKEN` 访问 `/setup` 完成凭证注入。
   - 主菜单更新为：
     1. 下载画师作品（自动优先 Refresh Token，不可用时降级 Cookie）
     2. 快速更新凭证（命令行粘贴 / `@clip` / `@file` / `@login`）
     3. 网页配置凭证（手机浏览器或局域网电脑打开，避免 Termux 粘贴失败）
     4. 检测当前登录状态（检查 Refresh Token 与 Cookie 可用性）
     5. 启动 Web API 服务（供快捷指令/远程调用）
     6. 完整重新配置参数（代理、目录、并发数等全部选项）
     7. 退出
   - 新增快捷 CLI 入口：`node app.js login`（OAuth PKCE 获取 `refresh_token`）、`node app.js check`（检测凭证）、`node app.js web-setup`（直接启动临时网页配置页）。

### 5.5 文档与测试

- 更新 `.env.example` 与 `README.md`（补充 `PIXIV_REFRESH_TOKEN`、双模式降级说明、Termux 避坑指南、网页配置和 `@clip`/`@file` 用法）。
- 使用 Node 内置 `node:test` 新增单元测试（不依赖外网，通过 mock `fetch` 覆盖）：
  - `normalizeCookie`（含 `Cookie:` 前缀、换行、零宽字符、引号、裸 `PHPSESSID`、非法中文报错）。
  - `config.js` 写入 `.env.local` 后的内存热更新与代理切换/清除。
  - `auth.js` PKCE 生成、`code` 提取、Token 刷新、Token 轮换持久化、鉴权失败 vs 网络错误分类。
  - `main.js` 优先 App API 抓取（含 `illust` + `manga` 分页、单图/多图、动图原尺寸与 404 回退）、Token 401 自动续期、Token 失效自动降级到 Cookie 网页通道、以及网络错误不误降级。
  - `server.js` `/setup` 鉴权保护（PIN 校验、API_TOKEN 校验、无 Token 仅限本机回环）。

---

## 6. 留给实现者决定的细节

- `auth.js` 中具体的日志文案格式与 OAuth 响应体细粒度错误字段解析。
- 临时网页配置页的 HTML/CSS 视觉样式、以及端口被占用时的自动探测范围（如尝试 `PORT` 失败后改用系统分配随机端口 `0`）。
- 局域网 IP 枚举时对多网卡（过滤回环地址，优先私有 IPv4）的展示顺序。
- 单元测试文件的具体组织结构（如放在 `test/` 目录下并在 `package.json` 增加 `"test": "node --test"`）。
