# 双凭证鉴权（Refresh Token 优先 + Cookie 降级）与 Termux 输入修复实施计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 为 `pixiv-node-downloader` 增加「`PIXIV_REFRESH_TOKEN`（Pixiv App API）优先、`PIXIV_COOKIE`（网页版 ajax API）自动降级」的双凭证架构，并彻底修复 Termux 下直接输入 Cookie 失败（内存未热更新 + 终端粘贴截断/脏字符）的问题。

**Architecture:** 新增 `auth.js` 封装 Pixiv OAuth2 PKCE、Token 缓存/轮换与错误分类；升级 `config.js` 支持配置来源追踪、Cookie/PHPSESSID 清洗、`.env.local` 合并写回与内存/代理热更新；在 `main.js` 实现 App API 主通道与原有网页版降级通道并保持全部导出签名兼容；新增 `web-setup.js` 为 `server.js` 与 `app.js` 复用提供受 PIN / `API_TOKEN` / 回环地址保护的本地与局域网网页配置页；在 `setup.js` 和 `app.js` 提供 `@clip` / `@file:` / `@login` 与首次启动二选一引导。

**Tech Stack:** Node.js >= 18 (ESM), `undici` (已有唯一外部依赖), Node 内置 `node:crypto`, `node:http`, `node:os`, `node:child_process`, `node:test`, `node:assert/strict`。

**Spec:** [2026-12-03-dual-auth-and-termux-input-design.md](file:///mnt/data/Code/pixiv-node-downloader/docs/superpowers/specs/2026-12-03-dual-auth-and-termux-input-design.md)

## Global Constraints

- 运行环境：Node.js >= 18（ESM），兼容 Windows、Linux 服务器与 Android Termux。
- 零新增第三方 npm 依赖：保持 `package.json` 仅依赖已有 `undici`，其余全部使用 Node 内置模块。
- 向后兼容：`main.js` 保留导出 `fetchArtworkList(artistId)`、`getOriginalUrls(artworkId)`、`downloadImage(url, savePath)`、`init(artistId, options)`；`server.js` 保留 `POST /download` 与 `GET /status/:taskId`；下载产物目录与文件名保持 `{OUTPUT_DIR}/{artistId}/{artworkId}_p{i}.{ext}`、`{artworkId}_ugoira.zip`、`{artworkId}_ugoira_frames.json`。
- 网络/代理失败或 429 限流不得误判为 `refresh_token` 鉴权失效。
- HTTP `/setup` 严格只允许读写 `PIXIV_REFRESH_TOKEN`、`PIXIV_COOKIE`、`PIXIV_PROXY` 三项，且必须受 PIN / `API_TOKEN` / 回环地址保护。
- 通过 CLI 向导或网页保存配置（或清除代理）后，必须立即在当前进程内存生效，无需重启。

## Review Focus

1. **Shell 存在 `HTTP_PROXY` 时显式清空 `PIXIV_PROXY=`**：用户在配置中选择不用代理并保存 `PIXIV_PROXY=` 后，`config.PROXY` 必须为空字符串（强制直连且重置 `undici` dispatcher 为 `Agent`），不得回退读取 shell 的 `HTTP_PROXY`/`HTTPS_PROXY`。（Task 1 单元测试覆盖）
2. **移动端复制 Cookie 夹带脏字符与特殊符号**：含 `Cookie: ` 前缀、`\r\n` 换行、零宽字符（`\u200B`/`\uFEFF`）、外层引号或内部 `=`/分号的字符串，清洗、写入 `.env.local` 并重新加载后必须保持合法完整，且裸 `PHPSESSID` 自动补全为 `PHPSESSID=...`。（Task 1 单元测试覆盖）
3. **并发 Token 刷新、热更新失效缓存与无状态部署轮换保护**：并发调用 `getAccessToken()` 只能发出一次 OAuth 请求；热更新 `config.REFRESH_TOKEN` 后旧缓存必须失效；当 `PIXIV_REFRESH_TOKEN` 来自外部环境变量或磁盘只读时，Token 轮换不得崩溃或意外创建 `.env.local`。（Task 2 单元测试覆盖）
4. **网络错误/429 不误降级 + 动图 `1920x1080` 404 回退**：同时配置 `REFRESH_TOKEN` 和 `COOKIE` 时，若 OAuth 或 App API 遇到网络异常或 429，不得静默降级到 Cookie 掩盖网络问题；动图原尺寸 `ugoira1920x1080.zip` 返回 404 时必须自动回退下载 `zip_urls.medium`。（Task 3 单元测试覆盖）
5. **Web `/setup` 安全边界**：常驻 `server.js` 无 `API_TOKEN` 时拒绝非回环地址（如 `192.168.1.50`）访问 `/setup` 和 `/auth/test`；临时 `web-setup` 校验一次性随机 PIN 拒绝错误或缺失 PIN；`POST /setup` 忽略白名单之外的 `PIXIV_OUTPUT_DIR`/`API_TOKEN`/`PORT`。（Task 5 单元测试覆盖）

---

## File Structure

- Modify `package.json`: 新增 `test`、`login`、`check`、`web-setup` 脚本。
- Modify `config.js`: Cookie/PHPSESSID 清洗、双凭证校验、来源追踪、`.env.local` 合并持久化、内存与代理热更新。
- Create `auth.js`: Pixiv OAuth2 PKCE、Token 缓存/并发去重/轮换持久化、错误分类、双模式决策与凭证健康检测。
- Modify `main.js`: 新增 Pixiv App API 通道（`illust`+`manga` 分页、直取原图、动图原尺寸与 404 回退、`/v1/illust/detail`），保留 Cookie 网页通道并实现三处导出函数统一双模式降级。
- Modify `setup.js`: 支持 `@clip`、`@file:<path>`、`@login` 输入，更新完整向导并新增精简凭证向导 `runCredentialWizard`，保存后立即热更新内存。
- Create `web-setup.js`: 零依赖手机友好配置 HTML 与 `/setup`、`/auth/test` 处理器、安全鉴权（PIN / `API_TOKEN` / 回环地址）及临时局域网配置服务 `startWebSetupServer()`。
- Modify `server.js`: 挂载 `web-setup.js` 路由（server 模式），任务状态附带 `authMode`。
- Modify `app.js`: 首次未配置启动改为「命令行向导 vs 网页配置」二选一，更新 7 项主菜单，新增 `login` / `check` / `web-setup` 快捷子命令。
- Modify `.env.example`, `README.md`: 同步新环境变量、双模式降级、Termux 输入避坑与网页配置文档。
- Create `test/config.test.js`, `test/auth.test.js`, `test/main.test.js`, `test/setup.test.js`, `test/web-setup-server.test.js`, `test/app.test.js`: 全量离线单元测试。

---

### Task 1: 配置层改造、Cookie/PHPSESSID 清洗与内存/代理热更新

**Files:**
- Modify: `package.json`
- Modify: `config.js`
- Test: `test/config.test.js`

**Interfaces:**
- Consumes: `undici` (`Agent`, `ProxyAgent`, `setGlobalDispatcher`)
- Produces (`config.js`):
  - `config`: `{ COOKIE, REFRESH_TOKEN, OUTPUT_DIR, CONCURRENCY, MAX_RETRY, RETRY_DELAY, USER_AGENT, REFERER, PROXY }`（原地可变单例对象）
  - `normalizeCookie(raw: string) -> string`（非法 ASCII 字符时抛中文 `Error`）
  - `normalizeRefreshToken(raw: string) -> string`（清理空白/零宽字符/引号，非法 ASCII 抛中文 `Error`）
  - `hasRefreshToken() -> boolean`
  - `hasCookie() -> boolean`
  - `isRefreshTokenManagedByLocalEnv() -> boolean`
  - `getEnvFilePath() -> string`（默认支持 `process.env.PIXIV_ENV_FILE` 覆盖，方便测试隔离，默认指向同目录 `.env.local`）
  - `reloadConfig({ envFilePath }?) -> config`
  - `saveEnvConfig(partialUpdates: Record<string, string | number | undefined>, { envFilePath }?) -> { overwrittenExternalKeys: string[], envPath: string }`
  - `applyProxyDispatcher(proxyUrl: string) -> void`
  - `assertConfigValid() -> void`
  - `buildHeaders(kind?: 'api' | 'image') -> Record<string, string>`

- [ ] **Step 1: 在 `package.json` 添加测试与新子命令脚本，并确认依赖就绪**

在 `package.json` 的 `scripts` 中增加 `"test": "node --test"`、`"login": "node app.js login"`、`"check": "node app.js check"`、`"web-setup": "node app.js web-setup"`；若 `node_modules` 缺失则执行 `npm install`（仅安装已有 `undici`）。

- [ ] **Step 2: 编写 `test/config.test.js` 失败用例**

覆盖以下精确断言（使用 `os.tmpdir()` 下的隔离临时 env 文件，绝不触碰仓库真实 `.env.local`）：
```js
// 1. normalizeCookie:
//    - 去除首尾空白、\r\n、零宽字符 \u200B / \uFEFF、外层引号与 "Cookie: " 前缀
//    - 裸 PHPSESSID "12345678_abcdef0123456789xyz" -> "PHPSESSID=12345678_abcdef0123456789xyz"
//    - 保留多段 Cookie 内的 =、; 与内部引号，如 'first=a=b; PHPSESSID=1_abcdef0123456789; tag="v1"'
//    - 含中文字符时抛出含 "非 ASCII" 的错误
// 2. assertConfigValid / hasRefreshToken / hasCookie:
//    - 两者皆空抛错；仅设 REFRESH_TOKEN 通过；仅设 COOKIE 通过；两者皆设通过
// 3. saveEnvConfig + reloadConfig 内存热更新与代理清空语义:
//    - 写入 PIXIV_COOKIE 与 PIXIV_PROXY 后，无需重启，config.COOKIE 与 config.PROXY 立即更新
//    - 在外部存在 HTTP_PROXY='http://127.0.0.1:9999' 时，saveEnvConfig({ PIXIV_PROXY: '' })
//      必须使 config.PROXY === ''（强制直连，不回退到 HTTP_PROXY）
//    - 当外部存在 PIXIV_COOKIE='old=1' 时，saveEnvConfig({ PIXIV_COOKIE: 'PHPSESSID=1_abcdef0123456789' })
//      立即更新内存 config.COOKIE，且返回的 overwrittenExternalKeys 包含 'PIXIV_COOKIE'
// 4. isRefreshTokenManagedByLocalEnv:
//    - 仅由外部 env 提供时为 false；由 .env.local 写入后为 true
```

- [ ] **Step 3: 运行测试确认失败**

Run: `node --test test/config.test.js`
Expected: FAIL（`normalizeCookie` / `saveEnvConfig` 等导出不存在）。

- [ ] **Step 4: 在 `config.js` 实现全部配置管理、清洗与热更新逻辑**

按 Interfaces 签名实现 `config.js`：
- 去除 `COOKIE_PLACEHOLDER`，改为 `''`；解析 `.env.local` 时仅在值两端是被本项目成对引号包裹且非内部引号场景下安全反转义，写入时使用纯单行（剔除 `\r`/`\n`）并保留原文件未修改的其他键。
- 启动时快照 `externalEnvKeys`（加载 `.env.local` 前 `process.env` 已有的键）与 `localEnvKeys`（`.env.local` 中的键），区分 `PIXIV_PROXY === undefined`（回退 `HTTPS_PROXY`/`HTTP_PROXY`）与 `PIXIV_PROXY === ''`（显式直连）。
- `applyProxyDispatcher(proxyUrl)`：非空时 `setGlobalDispatcher(new ProxyAgent(proxyUrl))`，为空且之前启用过代理时 `setGlobalDispatcher(new Agent())`。
- `saveEnvConfig` 合并读写 `.env.local` 后立即将更新写入当前进程 `process.env`（显式更新 `localEnvKeys`）并调用 `reloadConfig()` 原地刷新 `config` 属性；返回被覆盖的 `overwrittenExternalKeys` 供调用方打印提醒。

- [ ] **Step 5: 运行测试确认通过**

Run: `node --test test/config.test.js`
Expected: PASS（全部断言通过）。

- [ ] **Step 6: 提交 Task 1**

```bash
git add package.json config.js test/config.test.js
git commit -m "feat(config): support refresh_token, cookie normalization, and hot reload"
```

---

### Task 2: OAuth2 PKCE、Token 缓存/轮换与双模式鉴权决策（`auth.js`）

**Files:**
- Create: `auth.js`
- Test: `test/auth.test.js`

**Interfaces:**
- Consumes (`config.js`): `config`, `hasRefreshToken`, `hasCookie`, `isRefreshTokenManagedByLocalEnv`, `saveEnvConfig`, `buildHeaders`
- Produces (`auth.js`):
  - `APP_USER_AGENT`: `'PixivAndroidApp/5.0.234 (Android 11; Pixel 5)'`
  - `buildAuthHeaders(now?: Date) -> Record<string, string>`（含 `User-Agent`, `X-Client-Time`, `X-Client-Hash`）
  - `createPkceLoginSession() -> { codeVerifier: string, codeChallenge: string, loginUrl: string }`
  - `extractAuthCode(input: string) -> string`（兼容 `pixiv://account/login?code=...`、`https://app-api.pixiv.net/.../callback?code=...` 与纯 `code`）
  - `exchangeCodeForToken(codeOrUrl: string, codeVerifier: string, { fetchImpl }?) -> Promise<{ accessToken: string, refreshToken: string, expiresIn: number, user?: object }>`
  - `getAccessToken({ forceRefresh?: boolean, fetchImpl?: typeof fetch }?) -> Promise<string>`
  - `resetTokenCache() -> void`
  - `buildAppApiHeaders(accessToken: string) -> Record<string, string>`
  - `isAuthError(err: unknown) -> boolean`
  - `createAuthError(message: string, cause?: unknown) -> Error`（设置 `err.authError = true`）
  - `createNetworkError(message: string, cause?: unknown) -> Error`（设置 `err.networkError = true`）
  - `resolveAuthMode({ fetchImpl }?) -> Promise<{ mode: 'app', accessToken: string } | { mode: 'cookie', fallbackReason?: string }>`
  - `checkAuthStatus({ fetchImpl }?) -> Promise<{ refreshToken: { configured: boolean, ok: boolean, user?: string, error?: string }, cookie: { configured: boolean, ok: boolean, error?: string } }>`

- [ ] **Step 1: 编写 `test/auth.test.js` 失败用例**

通过注入 mock `fetchImpl`（不发起外网请求）断言：
```js
// 1. createPkceLoginSession:
//    - codeChallenge === sha256_base64url(codeVerifier)
//    - loginUrl 以 "https://app-api.pixiv.net/web/v1/login?" 开头，包含 code_challenge、code_challenge_method=S256、client=pixiv-android
// 2. extractAuthCode:
//    - 提取 "pixiv://account/login?code=abc123&via=login" -> "abc123"
//    - 提取 "https://app-api.pixiv.net/web/v1/users/auth/pixiv/callback?state=s&code=xyz789" -> "xyz789"
//    - 原样返回 "raw_code_999"；空字符串抛错
// 3. buildAuthHeaders:
//    - X-Client-Hash === md5(X-Client-Time + '28c1fdd170a5204386cb1313c7077b34f83e4aaf4aa829ce78c231e05b0bae2c')
// 4. getAccessToken 缓存、并发去重与热更新失效:
//    - 并发调用 Promise.all([getAccessToken(), getAccessToken()]) 仅调用 fetchImpl 1 次
//    - 缓存未过期时再次调用不发请求；修改 config.REFRESH_TOKEN 后自动失效并重新请求
// 5. Token 轮换持久化策略:
//    - 当 .env.local 管理 PIXIV_REFRESH_TOKEN 时，返回新 refresh_token 后更新内存且写入 .env.local
//    - 当 PIXIV_REFRESH_TOKEN 仅来自外部环境变量（无 .env.local）时，只更新内存、不创建 .env.local
// 6. 错误分类与 resolveAuthMode 降级边界:
//    - OAuth 返回 HTTP 400 invalid_grant（authError）且已配置 Cookie -> resolveAuthMode 返回 { mode: 'cookie', fallbackReason: ... }
//    - OAuth 抛出 TypeError('fetch failed')（networkError）或 HTTP 429 -> 即使配置了 Cookie 也直接 reject，不降级
//    - 仅配置 Cookie 时直接返回 { mode: 'cookie' }
// 7. checkAuthStatus:
//    - 分别汇报 refreshToken 与 cookie 的 configured/ok/error 状态
```

- [ ] **Step 2: 运行测试确认失败**

Run: `node --test test/auth.test.js`
Expected: FAIL（`auth.js` 尚不存在）。

- [ ] **Step 3: 创建并实现 `auth.js`**

按 Interfaces 与 Spec §5.2 实现：
- 使用 Pixiv Android 公开常量：`CLIENT_ID = 'MOBrBDS8blbauoSck0ZfDbtuzpyT'`、`CLIENT_SECRET = 'lsACyCD94FhDUtGTXi3QzcFE2uU1hqtDaKeqrdwj'`、`HASH_SECRET = '28c1fdd170a5204386cb1313c7077b34f83e4aaf4aa829ce78c231e05b0bae2c'`、`AUTH_TOKEN_URL = 'https://oauth.secure.pixiv.net/auth/token'`、`LOGIN_URL = 'https://app-api.pixiv.net/web/v1/login'`、`REDIRECT_URI = 'https://app-api.pixiv.net/web/v1/users/auth/pixiv/callback'`。
- `getAccessToken` 缓存 60s 提前刷新；`inFlightRefresh` 去重并发刷新；轮换写盘前检查 `isRefreshTokenManagedByLocalEnv()` 并包裹 `try/catch`。
- `checkAuthStatus` 中检测 Cookie 使用轻量请求 `https://www.pixiv.net/ajax/user/extra` 或 `https://www.pixiv.net/ajax/top/illust?mode=all`（依据返回 `error` 字段和 HTTP 状态以及是否存在登录态判断有效性，且网络失败单独报网络错误）。

- [ ] **Step 4: 运行测试确认通过**

Run: `node --test test/auth.test.js`
Expected: PASS。

- [ ] **Step 5: 提交 Task 2**

```bash
git add auth.js test/auth.test.js
git commit -m "feat(auth): add Pixiv OAuth2 PKCE, token refresh/rotation, and fallback resolver"
```

---

### Task 3: 双通道 Pixiv 抓取器与自动降级（`main.js`）

**Files:**
- Modify: `main.js`
- Test: `test/main.test.js`

**Interfaces:**
- Consumes (`config.js`, `auth.js`): `config`, `buildHeaders`, `assertConfigValid`, `hasCookie`, `getAccessToken`, `buildAppApiHeaders`, `resolveAuthMode`, `isAuthError`, `createAuthError`, `createNetworkError`
- Produces (`main.js`):
  - `fetchArtworkList(artistId: string, options?: { fetchImpl?: typeof fetch }) -> Promise<string[]>`（双模式：优先 App API，鉴权失败降级 Cookie）
  - `getOriginalUrls(artworkId: string, options?: { fetchImpl?: typeof fetch }) -> Promise<{ type: 'image' | 'ugoira', urls: string[], fallbackUrls?: string[], frames?: object[], mimeType?: string }>`（双模式：优先 App API `/v1/illust/detail`，鉴权失败降级 Cookie）
  - `downloadImage(url: string, savePath: string, attempt?: number, options?: { fetchImpl?: typeof fetch, fallbackUrl?: string }) -> Promise<void>`
  - `init(artistId: string, options?: { onProgress?: Function, fetchImpl?: typeof fetch }) -> Promise<{ success: number, failed: number, failedIds: string[], authMode: 'app' | 'cookie' }>`

- [ ] **Step 1: 编写 `test/main.test.js` 失败用例**

通过 mock `fetchImpl` 与临时 `OUTPUT_DIR` 断言：
```js
// 1. App API 主通道 init():
//    - 抓取 type=illust（含 next_url 翻页，包含 1 个单图、1 个多图、1 个 ugoira）和 type=manga（含 1 个重复 ID 需去重 + 1 个新漫画）
//    - 不请求 /v1/illust/detail（验证避免 N+1），仅对 ugoira 请求 /v1/ugoira/metadata
//    - 动图优先请求 ugoira1920x1080.zip，模拟 1920x1080 返回 404 时自动回退下载 zip_urls.medium 并写出 *_ugoira_frames.json
//    - 返回 { success: 4, failed: 0, failedIds: [], authMode: 'app' }，且磁盘文件命名与原格式完全一致
// 2. App API 401 自动续期:
//    - 首次 /v1/user/illusts 返回 401 -> 强制刷新 token 一次 -> 重试 200 成功
// 3. 运行时二次降级到 Cookie:
//    - 刷新 token 成功，但 /v1/user/illusts 连续 401（authError），且配置了 PIXIV_COOKIE -> 自动降级到网页版 /ajax/user/... 完成下载并返回 authMode: 'cookie'
// 4. 网络错误 / 429 不误降级:
//    - OAuth 或 App API 遇到网络错误 / 429 重试耗尽 -> 即使有 PIXIV_COOKIE 也抛出网络/429 错误，不触发网页 ajax 请求
// 5. 导出函数 fetchArtworkList 与 getOriginalUrls 双模式:
//    - 仅配置 REFRESH_TOKEN 时，fetchArtworkList 走 App API 返回去重 ID 数组；getOriginalUrls 走 /v1/illust/detail 返回单图/多图/动图原图链接
//    - 仅配置 COOKIE 时，两者保持原网页版 ajax 行为
```

- [ ] **Step 2: 运行测试确认失败**

Run: `node --test test/main.test.js`
Expected: FAIL（`main.js` 尚未接入 App API 与 `authMode`）。

- [ ] **Step 3: 改造 `main.js` 支持 App API 主通道与 Cookie 降级**

按 Interfaces 与 Spec §5.3 实现：
- App API 请求函数 `requestAppJson(url, { fetchImpl, attempt, retriedAuth })`：401 时调用 `getAccessToken({ forceRefresh: true, fetchImpl })` 重试一次，再次 401/403 抛出 `createAuthError`；429/网络错误沿用 `config.MAX_RETRY` 与 `config.RETRY_DELAY`。
- `fetchUserIllustsApp(artistId, { fetchImpl })` 拉取 `type=illust` 与 `type=manga`（带 `filter=for_ios`）并沿 `next_url` 翻页去重，返回完整 `illust` 对象列表。
- `parseAppIllust(illust, { fetchImpl })` 从 `meta_single_page.original_image_url` / `meta_pages[].image_urls.original` 提取原图，动图调用 `/v1/ugoira/metadata?illust_id=...` 构造 `ugoira1920x1080.zip` 主链接与 `zip_urls.medium` 备选链接。
- `downloadImage` 支持 `fallbackUrl`：当主 URL 返回 HTTP 404 且提供了 `fallbackUrl` 时直接降级下载 `fallbackUrl`。
- `init`、`fetchArtworkList`、`getOriginalUrls` 均先走 `resolveAuthMode`，在 App API 列表/详情阶段遇 `isAuthError(err) && hasCookie()` 时打印中文降级日志并切换 Cookie 网页通道。

- [ ] **Step 4: 运行测试确认通过**

Run: `node --test test/main.test.js`
Expected: PASS。

- [ ] **Step 5: 提交 Task 3**

```bash
git add main.js test/main.test.js
git commit -m "feat(downloader): add Pixiv App API backend with automatic Cookie fallback"
```

---

### Task 4: Termux 友好命令行输入与向导改造（`setup.js`）

**Files:**
- Modify: `setup.js`
- Test: `test/setup.test.js`

**Interfaces:**
- Consumes (`config.js`, `auth.js`): `config`, `normalizeCookie`, `normalizeRefreshToken`, `hasRefreshToken`, `hasCookie`, `saveEnvConfig`, `createPkceLoginSession`, `exchangeCodeForToken`
- Produces (`setup.js`):
  - `resolveSpecialInput(rawInput: string, deps?: { readClipboard?: () => string, readFileSyncImpl?: Function }) -> string`（处理直输、`@clip`、`@file:<path>`）
  - `maskSecret(value: string) -> string`
  - `runPkceLoginWizard(existingRl?, deps?) -> Promise<string | null>`（引导 PKCE 登录、换取并保存 `PIXIV_REFRESH_TOKEN`）
  - `runCredentialWizard(existingRl?, deps?) -> Promise<{ refreshToken: string, cookie: string, proxy: string }>`（仅更新凭证与可选代理，立即热更新内存）
  - `runSetupWizard(existingRl?, deps?) -> Promise<object>`（完整向导：Refresh Token 与 Cookie 至少填其一，调用 `saveEnvConfig` 立即热更新内存，若覆盖外部环境变量则打印提醒）

- [ ] **Step 1: 编写 `test/setup.test.js` 失败用例**

通过注入 mock `rl`（预设回答队列）、mock `readClipboard`、`fetchImpl` 与隔离临时 env 文件断言：
```js
// 1. resolveSpecialInput:
//    - 普通文本原样去空白返回
//    - "@clip" 调用 readClipboard 并返回剪贴板内容；剪贴板报错时抛出含 "termux-api" 的中文提示
//    - "@file:<tmpPath>" 读取文件内容并去空白；文件不存在抛出清晰中文提示
// 2. runSetupWizard:
//    - 只填 Refresh Token（留空 Cookie）能够完成保存并立即刷新内存 config.REFRESH_TOKEN
//    - 只填裸 PHPSESSID（留空 Refresh Token）自动补全为 PHPSESSID=... 并立即刷新内存 config.COOKIE
//    - 两者都留空时重新追问直到至少提供一种有效凭证
//    - 输入 "@clip" 能通过剪贴板写入长 Cookie（3000+ 字节），且内存 config.COOKIE 与磁盘 .env.local 均完整无截断
// 3. runCredentialWizard:
//    - 仅更新凭证（支持 "@login" 走 PKCE 流程换取 refresh_token），不破坏 .env.local 里原有的 CONCURRENCY / OUTPUT_DIR
```

- [ ] **Step 2: 运行测试确认失败**

Run: `node --test test/setup.test.js`
Expected: FAIL（`resolveSpecialInput` / `runCredentialWizard` 不存在）。

- [ ] **Step 3: 改造 `setup.js`**

按 Interfaces 与 Spec §5.4.1–§5.4.2 实现：
- `resolveSpecialInput` 默认使用 `execFileSync('termux-clipboard-get', [], { encoding: 'utf-8', timeout: 5000 })` 读取剪贴板，使用 `readFileSync` 读取 `@file:` 路径（支持 `~` 展开为 `os.homedir()`）。
- `runPkceLoginWizard` 打印 PKCE 登录链接（检测到 `TERMUX_VERSION` 时提示可使用 `termux-open-url` 或浏览器打开，并说明手机端若被 Pixiv App 拦截可在电脑或第三方客户端导出 `refresh_token`），支持直接粘贴回调 URL 或 `code` 换取并保存。
- `runSetupWizard` 和 `runCredentialWizard` 统一通过 `saveEnvConfig(...)` 保存，保存后若 `overwrittenExternalKeys.length > 0` 打印醒目提醒；同时在输入 `clear` / `-` 时允许显式清空某个已有凭证。

- [ ] **Step 4: 运行测试确认通过**

Run: `node --test test/setup.test.js`
Expected: PASS。

- [ ] **Step 5: 提交 Task 4**

```bash
git add setup.js test/setup.test.js
git commit -m "feat(setup): add @clip/@file/@login inputs, credential wizard, and live reload"
```

---

### Task 5: 本机/局域网网页配置页与 `server.js` 集成（`web-setup.js`, `server.js`）

**Files:**
- Create: `web-setup.js`
- Modify: `server.js`
- Test: `test/web-setup-server.test.js`

**Interfaces:**
- Consumes (`config.js`, `auth.js`): `config`, `normalizeCookie`, `normalizeRefreshToken`, `saveEnvConfig`, `checkAuthStatus`
- Produces (`web-setup.js`):
  - `ALLOWED_WEB_SETUP_KEYS`: `['PIXIV_REFRESH_TOKEN', 'PIXIV_COOKIE', 'PIXIV_PROXY']`
  - `isLoopbackAddress(remoteAddress?: string) -> boolean`（识别 `127.0.0.1`、`::1`、`::ffff:127.0.0.1`）
  - `getLanIpv4Addresses() -> string[]`（过滤回环与内部地址，返回局域网 IPv4 列表）
  - `createWebSetupHandler({ mode: 'pin' | 'server', pin?: string, getApiToken?: () => string, fetchImpl?: typeof fetch, onSaved?: () => void }) -> (req, res, url) => Promise<boolean>`（返回 `true` 表示已处理该请求）
  - `startWebSetupServer({ port?: number, host?: string, fetchImpl?: typeof fetch }?) -> Promise<{ server, port: number, pin: string, urls: string[], close: () => Promise<void> }>`
- Produces (`server.js`):
  - `startServer(port?: number, options?: { apiToken?: string, fetchImpl?: typeof fetch }) -> http.Server`（挂载 `/download`、`/status/:taskId` 以及 `web-setup.js` 的 `GET /setup`、`POST /setup`、`POST /auth/test`）

- [ ] **Step 1: 编写 `test/web-setup-server.test.js` 失败用例**

启动绑定到端口 `0` 的真实本地 HTTP server（不访问外网），覆盖：
```js
// 1. 临时 PIN 模式 (startWebSetupServer):
//    - 缺少或错误 pin 访问 GET /setup、POST /setup、POST /auth/test 返回 403
//    - 携带正确 pin 访问 GET /setup 返回 200 HTML（不含明文 Cookie/Token）
//    - POST /setup 提交 3500 字节长 Cookie 与 PIXIV_PROXY，返回 200 且内存 config.COOKIE 完整热更新
//    - POST /setup 夹带非白名单字段 PIXIV_OUTPUT_DIR / API_TOKEN / PORT 时，这些字段被忽略/拒绝，不得修改 config.OUTPUT_DIR 或写入 .env.local
//    - POST /setup 支持显式 clearCookie / clearRefreshToken / clearProxy 清空对应项
// 2. 常驻 server.js 模式:
//    - 无 API_TOKEN 时，本机回环 GET/POST /setup 返回 200；模拟 req.socket.remoteAddress = '192.168.1.50' 调用 handler 返回 403
//    - 配置 API_TOKEN 时，GET /setup 返回不含配置状态的静态表单 HTML（含 Token 输入框）；未带 Bearer Token 请求 GET /setup/status、POST /setup 或 POST /auth/test 返回 401；携带正确 Authorization: Bearer <token> 返回 200
//    - POST /download 与 GET /status/:taskId 保持原有 202 / 200 行为，完成后包含 authMode
```

- [ ] **Step 2: 运行测试确认失败**

Run: `node --test test/web-setup-server.test.js`
Expected: FAIL（`web-setup.js` 尚不存在）。

- [ ] **Step 3: 创建 `web-setup.js` 并集成到 `server.js`**

按 Interfaces 与 Spec §5.4.3 实现：
- `web-setup.js`：
  - 使用 `crypto.randomBytes(4).toString('hex')` 生成 8 位随机 `pin`；使用 `crypto.timingSafeEqual` 校验 PIN 与 `API_TOKEN`。
  - 纯 HTML 响应式单页（适配手机竖屏，无任何外链 CSS/JS），展示脱敏后的当前状态、3 项输入框（`PIXIV_REFRESH_TOKEN`、`PIXIV_COOKIE`、`PIXIV_PROXY`）+ 显式清空复选框 + 「保存配置」与「测试凭证状态」按钮；server 模式下若设置了 `API_TOKEN`，`GET /setup` 只返回静态表单壳（不内嵌当前配置状态），页面提供 Token 输入框，通过 `Authorization: Bearer ...` 请求 `GET /setup/status`、`POST /setup` 与 `POST /auth/test`。
  - `POST /setup` 严格只接受白名单字段，校验格式（调用 `normalizeRefreshToken` / `normalizeCookie`），验证非空 URL 格式，调用 `saveEnvConfig(...)` 热更新内存并返回脱敏摘要；若传入非白名单字段则直接忽略（或返回 400）。
  - `startWebSetupServer` 先尝试监听指定 `port`（默认 `PORT || 3000`），遇到 `EADDRINUSE` 自动回退到端口 `0` 由系统分配。
- `server.js`：
  - 引入 `createWebSetupHandler`，在路由分发前优先交给 `/setup` 与 `/auth/test` 处理器；`runTaskInBackground` 保存 `task.authMode = result.authMode`。

- [ ] **Step 4: 运行测试确认通过**

Run: `node --test test/web-setup-server.test.js`
Expected: PASS。

- [ ] **Step 5: 提交 Task 5**

```bash
git add web-setup.js server.js test/web-setup-server.test.js
git commit -m "feat(web-setup): add PIN/token-guarded local and LAN web setup page"
```

---

### Task 6: 统一入口菜单、首次启动引导与文档更新（`app.js`, `.env.example`, `README.md`）

**Files:**
- Modify: `app.js`
- Modify: `.env.example`
- Modify: `README.md`
- Test: `test/app.test.js`

**Interfaces:**
- Consumes (`config.js`, `auth.js`, `setup.js`, `web-setup.js`, `main.js`, `server.js`): `assertConfigValid`, `checkAuthStatus`, `runSetupWizard`, `runCredentialWizard`, `runPkceLoginWizard`, `startWebSetupServer`, `init`, `startServer`
- Produces (`app.js`):
  - `ensureConfigured(rl, deps?) -> Promise<void>`（未配置时提供「1. 命令行向导 / 2. 网页快速配置」二选一）
  - `runWebSetupSession(rl, deps?) -> Promise<void>`（启动临时网页配置页、打印带 PIN 的本机与局域网链接、回车关闭返回）
  - `runAuthCheck(deps?) -> Promise<object>`（格式化打印 Refresh Token 与 Cookie 检测结果）
  - CLI 子命令：`npm start`、`node app.js <UID>`、`node app.js server`、`node app.js setup`、`node app.js login`、`node app.js check`、`node app.js web-setup`、`node app.js -h`

- [ ] **Step 1: 编写 `test/app.test.js` 失败用例**

测试 `ensureConfigured` 与命令行入口路由（注入 mock `rl` 与 deps，不阻塞终端）：
```js
// 1. ensureConfigured:
//    - 未配置时选 "1" 调用 runSetupWizard；选 "2" 调用 runWebSetupSession
//    - 已配置时直接返回不触发向导
// 2. runAuthCheck:
//    - 正确调用 checkAuthStatus 并返回结构化状态
// 3. CLI 子命令冒烟（execFileSync `node app.js -h`）:
//    - 退出码为 0，帮助输出包含 login / check / web-setup 说明
```

- [ ] **Step 2: 运行测试确认失败**

Run: `node --test test/app.test.js`
Expected: FAIL（`app.js` 尚未导出 `ensureConfigured` / `runAuthCheck` 且 `-h` 不含新命令）。

- [ ] **Step 3: 改造 `app.js` 并同步更新 `.env.example` 与 `README.md`**

- `app.js`：
  - 将菜单升级为 Spec §5.4.4 的 7 个选项；仅直接执行 `app.js` 时自动调用 `main()`（与 `main.js`/`server.js` 一致的 `isDirectRun` 保护，便于测试导入 `ensureConfigured`/`runAuthCheck`）。
  - 修正帮助文案里旧的 `USAGE.md` 引用为 `README.md`。
- `.env.example`：新增 `PIXIV_REFRESH_TOKEN=` 说明，并注明 `PIXIV_COOKIE=` 支持完整 Cookie 或仅填 `PHPSESSID`（作为自动降级备用）。
- `README.md`：更新快速开始、双凭证优先与自动降级机制、Termux 使用与避坑指南（解释 `@clip`、`@file:`、网页配置页、短 `PHPSESSID` 以及手机端获取 `refresh_token` 的实用建议）、新增 `login` / `check` / `web-setup` 与 `npm test` 说明。

- [ ] **Step 4: 运行全量测试套件验证无回归**

Run: `npm test`
Expected: 全部测试文件（`test/config.test.js`, `test/auth.test.js`, `test/main.test.js`, `test/setup.test.js`, `test/web-setup-server.test.js`, `test/app.test.js`）全部 PASS，0 failures。

- [ ] **Step 5: 提交 Task 6**

```bash
git add app.js .env.example README.md test/app.test.js
git commit -m "feat(app): add dual-auth menu, web-setup first-run flow, and update docs"
```
