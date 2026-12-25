# pixiv-node-downloader

[![Node.js >= 18](https://img.shields.io/badge/Node.js-%3E%3D18-339933?logo=node.js&logoColor=white)](https://nodejs.org/)
[![ESM](https://img.shields.io/badge/Module-ESM-f7df1e?logo=javascript&logoColor=black)](https://nodejs.org/api/esm.html)
[![Dependencies](https://img.shields.io/badge/Dependencies-undici%20only-0096fa)](./package.json)
[![Platform](https://img.shields.io/badge/Platform-Windows%20%7C%20Linux%20%7C%20Android%20Termux-4b5563)](#android-termux-专项指南)

轻量、极简依赖的 **Pixiv 画师作品批量下载工具**（Node.js）。支持 **Refresh Token（Pixiv App API）优先 + Cookie（网页版接口）自动降级** 双凭证架构，开箱即用，针对 **Windows / Linux / Android Termux** 以及 **iOS 快捷指令远程调用** 进行了深度适配。

> Lightweight, minimal-dependency **Pixiv artist batch downloader** for Node.js (`undici` only). Supports **Refresh Token (App API) + Cookie (Web API) automatic fallback**, one-time-PIN WebUI setup for Android Termux, and remote calls via iOS Shortcuts.

---

## 核心特性

- **双凭证优先与自动降级**：优先使用长期有效的 `PIXIV_REFRESH_TOKEN` 调用 Pixiv App API（自动刷新短期 `access_token`、分页直接返回原图链接、大幅减少请求数与 429 限流）；若 Token 未配置或发生真实鉴权失效，自动无缝降级到 `PIXIV_COOKIE` 网页版接口；网络/代理异常与 429 限流绝不误判为凭证失效。
- **专为 Android Termux 优化**：内置手机/局域网友好的**临时网页配置页**（一次性 8 位随机 PIN），支持在手机浏览器或同 Wi-Fi 电脑浏览器直接粘贴超长凭证；命令行同步支持只填约 40 位的裸 `PHPSESSID`、`@clip` 读取系统剪贴板与 `@file:<路径>` 导入，彻底解决 Termux 长文本粘贴截断与脏字符问题。
- **保存即热更新**：通过命令行向导或网页保存 `.env.local` 后，新凭证、代理（支持 `http://` / `https://` / `socks5://`）与直连切换立即在当前进程内存生效，无需退出重启。
- **全作品类型与流式下载**：支持单图插画、多图插画、漫画与动图（ugoira 优先下载 `1920x1080` 原尺寸 zip，404 自动回退 `medium` 并保存帧延迟 JSON）；采用原生 `Readable` stream 边下边写盘，内置并发限制与 429/网络退避重试。
- **内置异步 Web API 服务**：零框架依赖，提供 `POST /download`（立即返回 `taskId`）与 `GET /status/:taskId` 轮询接口，方便配合 iOS 快捷指令、Webhook 或轻量前端使用。
- **极简依赖与完整离线测试**：除 `undici`（用于代理支持）外零第三方依赖，内置基于 Node 原生 `node:test` 的离线单元测试套件。

---

## 快速开始

### 环境要求

- **Node.js >= 18**（使用内置 `fetch`、`node:crypto`、`node:http` 与 `node:test`）
- 能够访问 `www.pixiv.net` / `app-api.pixiv.net` / `i.pximg.net` 的网络环境（中国大陆通常需开启系统 TUN 代理或配置 `PIXIV_PROXY`）

### 安装与启动

```bash
git clone https://github.com/r-y-ren/pixiv-node-downloader.git
cd pixiv-node-downloader
npm install     # 仅安装唯一依赖 undici
npm start       # 一行命令启动：首次自动引导配置，随后进入主菜单
```

> Android Termux 用户在 `npm start` 前建议先执行一次 `termux-setup-storage` 授予公共存储权限（详情见下方 [Android Termux 专项指南](#android-termux-专项指南)）。

### 首次启动与交互菜单

首次运行 `npm start` 检测到未配置有效凭证时，会先提供二选一引导：

1. **命令行向导配置**：支持 `Refresh Token`（含 `@login`）、`Cookie` / 短 `PHPSESSID`、`@clip`、`@file:<路径>`。
2. **网页快速配置（Termux 强推）**：启动带一次性 8 位随机 PIN 的临时网页，用手机浏览器或同局域网电脑打开粘贴并保存。

配置写入本地 `.env.local`（已在 `.gitignore` 中排除，不会被提交到 Git）并立即热生效后，进入 7 项主菜单：

```text
1. 下载画师作品（自动优先 Refresh Token，不可用时降级 Cookie）
2. 快速更新凭证（命令行粘贴 / @clip / @file / @login）
3. 网页配置凭证（手机浏览器或局域网电脑打开，避免 Termux 粘贴失败）
4. 检测当前登录状态（检查 Refresh Token 与 Cookie 可用性）
5. 启动 Web API 服务（供快捷指令/远程调用）
6. 完整重新配置参数（代理、目录、并发数等全部选项）
7. 退出
```

---

## 双凭证机制与获取指南

### 自动降级流程

```mermaid
flowchart TD
    A[发起下载任务 init] --> B{是否配置 PIXIV_REFRESH_TOKEN?}
    B -- 否 --> F{是否配置 PIXIV_COOKIE?}
    B -- 是 --> C[获取/刷新 access_token]
    C -- 成功 --> D[走 Pixiv App API 通道<br/>分页直取原图 + 自动 401/400 续期]
    C -- 网络异常 / 429 --> E[直接提示网络/代理或限流错误<br/>不误判为 Token 失效]
    C -- 鉴权失效 authError --> G{是否配置 PIXIV_COOKIE?}
    D -- 列表阶段仍鉴权失败 --> G
    D -- 网络异常 / 429 --> E
    G -- 是 --> H[打印降级提示并自动切换<br/>Cookie 网页版 ajax 通道]
    G -- 否 --> I[报错并提示更新凭证]
    F -- 是 --> H
    F -- 否 --> I
```

- **单配其一即可运行**，**同时配置两者最稳妥**（平时走高效且长期有效的 App API，万一 Token 失效自动无缝退回 Cookie）。
- 当 Pixiv 刷新接口返回轮换后的新 `refresh_token` 时：若凭证由 `.env.local` 管理则自动写回磁盘；若由外部环境变量（如 Docker / systemd）注入则仅在内存更新并打印提醒，不意外落盘明文凭证。

### 1. 获取 `PIXIV_REFRESH_TOKEN`（推荐，拿一次长期有效）

Pixiv 官方 App API 使用 OAuth2 PKCE 授权，获取一次约 40 位的 `refresh_token` 后几乎长期有效：

- **方式一：电脑浏览器一次性获取（最稳妥）**
  1. 在电脑端运行 `npm run login`（或在向导 Refresh Token 步骤输入 `@login`），终端会输出官方登录链接。
  2. 在电脑 Chrome / Edge 按 `F12` 打开开发者工具 → 切到 **Network（网络）** 面板并勾选 **Preserve log（保留日志）**。
  3. 打开登录链接完成 Pixiv 登录，随后在 Network 过滤框搜索 `callback` 或 `code=`，复制回调地址里的 `code` 值（或整条回调 URL）。
  4. 将其粘贴回终端，脚本会自动换取并保存 `refresh_token`。手机 Termux 用户可直接通过 `npm run web-setup` 的局域网链接从电脑一键推送到手机。
- **方式二：纯手机端导出（无需电脑）**
  - 使用内置 WebView 拦截 `pixiv://` 回调的开源第三方客户端（如 **PixEz**）登录一次，在设置/账户信息中点击 **导出 Token（Token export）** 即可直接复制 `refresh_token`。
  - *为什么不推荐在 Android Chrome 直接走 `npm run login`？* 登录成功后 Pixiv 会跳转到自定义协议 `pixiv://account/login?code=...`，Android 会直接拉起官方 Pixiv App 或导致 Chrome 卡在空白页而无法复制地址栏中的 `code`。

### 2. 获取 `PIXIV_COOKIE`（备用 / 降级通道）

- **完整 Cookie**：电脑浏览器登录 `https://www.pixiv.net` → `F12` → Network 面板 → 刷新后任选一个发往 `www.pixiv.net` 的请求 → 复制 Request Headers 中的 `Cookie` 值。
- **精简写法（推荐给手机端）**：无需粘贴整串几千字节的 Cookie，只需复制其中的 **`PHPSESSID` 值**（形如 `12345678_xxxxxxxxxxxxxxxx`），脚本会自动规范化为 `PHPSESSID=...`。
- **自动容错清洗**：输入时会自动剔除误粘的 `Cookie:` 请求头前缀、首尾引号、换行符以及微信/QQ/手机剪贴板常见的不可见零宽字符（`\u200B` / `\uFEFF`）。

---

## Android Termux 专项指南

### 1. 首次准备

```bash
pkg update && pkg install nodejs git
termux-setup-storage            # 弹窗点允许，之后可把下载目录设为 /sdcard/Download/Pixiv
git clone https://github.com/r-y-ren/pixiv-node-downloader.git
cd pixiv-node-downloader
npm install
npm start
```

### 2. 避免 Termux 粘贴长文本失败的 4 种办法

Android Termux 终端直接粘贴数千字节的长 Cookie 容易触发终端缓冲区截断，推荐按以下顺序任选：

1. **网页快速配置（最推荐）**：首次引导选 `2`，或在菜单选 `3`，或直接执行 `npm run web-setup`。
   - 手机本机浏览器打开 `http://127.0.0.1:<端口>/setup?pin=<PIN>`；
   - **同 Wi-Fi 下也可以用电脑浏览器直接打开终端打印的 `http://<手机IP>:<端口>/setup?pin=<PIN>`**，在电脑上复制粘贴并点击「保存配置并立即生效」与「测试当前凭证状态」。
2. **只粘贴短 `PHPSESSID`**：仅约 40 位，命令行直接粘贴不会截断。
3. **剪贴板直读 `@clip`**：安装 Termux:API App 并在 Termux 执行 `pkg install termux-api`，在命令行凭证提示处输入 `@clip`，直接读取 Android 系统剪贴板绕过终端缓冲区。
4. **文件导入 `@file:<路径>`**：先将凭证保存为文本文件，在提示处输入 `@file:/sdcard/Download/cookie.txt`。

### 3. Termux 代理与并发建议

- 手机开启 **VPN / TUN 全局模式**（手机浏览器可直接打开 pixiv.net）时，代理留空（直连）即可。
- 若使用本地代理端口（如 Clash / v2rayNG），请填写完整协议地址，例如 `http://127.0.0.1:7890` 或 `socks5://127.0.0.1:10808`。
- 移动网络环境下建议将 `PIXIV_CONCURRENCY` 保持在 `2~3`，更稳且不易触发 429。

---

## 使用方式与命令速查

### 命令速查表

| 命令 | 说明 |
|---|---|
| `npm start` | 启动引导式主菜单（最常用） |
| `node app.js <画师UID>` | 直接下载指定画师的全部插画/漫画/动图（未配置会自动引导） |
| `npm run web-setup` | 直接启动带一次性随机 PIN 的临时网页配置页 |
| `npm run check` | 一键检测当前 `Refresh Token` 与 `Cookie` 的可用状态 |
| `npm run login` | OAuth2 PKCE 引导获取长期 `Refresh Token` |
| `npm run setup` | 进入完整命令行配置向导（凭证、代理、目录、并发数、重试、服务端口等） |
| `npm run server` | 以非交互方式启动 Web API 服务（适合服务器 / `pm2` / `systemd`） |
| `node app.js server` | 交互式启动 Web API 服务（未配置会先引导配置） |
| `node main.js <画师UID>` | 直接调用底层下载脚本 |
| `npm test` | 运行全量离线单元测试（`node --test`） |
| `node app.js -h` | 查看命令行帮助 |

### 下载文件结构

所有下载产物保存在 `OUTPUT_DIR/<画师UID>/` 目录下，App API 与 Cookie 网页通道输出格式完全一致：

```text
downloads/
└── 123456/
    ├── 90000001_p0.png            # 单图插画原图
    ├── 90000002_p0.jpg            # 多图插画/漫画第 1 页
    ├── 90000002_p1.jpg            # 多图插画/漫画第 2 页
    ├── 90000003_ugoira.zip        # 动图逐帧图片原始 zip 包
    └── 90000003_ugoira_frames.json # 动图帧延迟数据（mimeType + frames）
```

### 作为 Node 模块复用

[main.js](./main.js) 导出的 4 个核心函数均已兼容双凭证自动降级，可在自定义脚本中直接 `import`：

- `init(artistId, { onProgress, fetchImpl }?)` → `Promise<{ success, failed, failedIds, authMode }>`
- `fetchArtworkList(artistId, { fetchImpl }?)` → `Promise<string[]>`
- `getOriginalUrls(artworkId, { fetchImpl }?)` → `Promise<{ type, urls, fallbackUrls?, frames?, mimeType? }>`
- `downloadImage(url, savePath, attempt?, { fetchImpl, fallbackUrl }?)` → `Promise<void>`

---

## Web API 与网页配置页

通过 `npm run server`（或菜单选 `5`）启动常驻 HTTP 服务，适合 iOS 快捷指令、远程触发或服务器部署。

### 接口列表

| 方法与路径 | 作用 | 鉴权要求 |
|---|---|---|
| `POST /download` | 触发后台异步下载，立即返回 `202` 与 `taskId` | 若设置了 `API_TOKEN`，需带 `Authorization: Bearer <API_TOKEN>` |
| `GET /status/:taskId` | 查询任务进度（`queued`/`running`/`done`/`error`、`total`/`done`、`success`/`failed`/`failedIds`、`authMode`） | 无（`taskId` 为随机 UUIDv4） |
| `GET /setup` | 手机/桌面自适应凭证配置网页 | 设置 `API_TOKEN` 时仅返回不含状态的静态表单壳；未设置时仅限本机回环访问 |
| `GET /setup/status` | 获取脱敏后的当前凭证与代理配置状态 | 设置 `API_TOKEN` 时需 Bearer Token；未设置时仅限本机回环访问 |
| `POST /setup` | 热更新凭证/代理并写入 `.env.local` | 同上 |
| `POST /auth/test` | 在线探测当前 Refresh Token 与 Cookie 可用性 | 同上 |

### 调用示例

```bash
# 1. 触发下载（如设置了 API_TOKEN，额外加上 -H "Authorization: Bearer <你的Token>"）
curl -X POST http://localhost:3000/download \
  -H "Content-Type: application/json" \
  -d '{"artistId":"123456"}'

# 2. 查询任务进度与本次使用的鉴权通道（authMode: "app" | "cookie"）
curl http://localhost:3000/status/<返回的taskId>
```

### 安全边界设计

- **严格字段白名单**：无论临时 `web-setup` 还是常驻 `server.js`，`POST /setup` 仅允许读写 **`PIXIV_REFRESH_TOKEN`、`PIXIV_COOKIE`、`PIXIV_PROXY`** 三项（支持显式清空复选框）；其他字段（如 `PIXIV_OUTPUT_DIR`、`API_TOKEN`、`PORT`）一律忽略，防止通过 HTTP 重定向写盘目录或篡改鉴权配置。
- **常量时间校验**：所有 PIN 与 `API_TOKEN` 比对均使用 `crypto.timingSafeEqual`。
- **局域网访问保护**：
  - 临时网页配置模式（`npm run web-setup`）：每次启动随机生成 8 位十六进制 `pin`，所有请求均强制校验。
  - 常驻服务模式（`npm run server`）：未配置 `API_TOKEN` 时，`/setup`、`/setup/status`、`/auth/test` 严格拒绝一切非本机回环地址（仅允许 `127.0.0.1` / `::1` / `::ffff:127.0.0.1`）。

---

## 配置参数说明

所有参数均可通过 `.env.local`（推荐，由向导或网页自动维护）或系统环境变量设置，参考模板见 [.env.example](./.env.example)：

| 环境变量 | 是否必填 | 默认值 | 说明 |
|---|---|---|---|
| `PIXIV_REFRESH_TOKEN` | 推荐（与 Cookie 二选一） | 空 | Pixiv OAuth2 Refresh Token，优先走 App API |
| `PIXIV_COOKIE` | 备用（与 Token 二选一） | 空 | 完整 Cookie 或裸 `PHPSESSID` 值，自动降级备用 |
| `PIXIV_PROXY` | 视网络环境而定 | 未定义时回退系统 `HTTPS_PROXY`/`HTTP_PROXY` | 支持 `http://`、`https://`、`socks5://`；在 `.env.local` 中显式留空 `PIXIV_PROXY=` 表示**强制直连**，不回退系统代理 |
| `PIXIV_OUTPUT_DIR` | 可选 | `./downloads` | 下载根目录，支持绝对路径（如 `/sdcard/Download/Pixiv`、`D:/PixivDownloads`） |
| `PIXIV_CONCURRENCY` | 可选 | `2` | 最大并发处理作品数，建议 `2~6` |
| `PIXIV_MAX_RETRY` | 可选 | `3` | 网络错误或 429 时的最大重试次数（不含首次） |
| `PIXIV_RETRY_DELAY` | 可选 | `15000` | 触发 429 限流后的重试等待时间（毫秒） |
| `PIXIV_USER_AGENT` | 可选 | Chrome UA | 网页版接口与图片下载使用的 User-Agent |
| `PORT` | 可选 | `3000` | `server.js` 与 `web-setup` 监听端口（临时网页端口被占用会自动分配空闲端口） |
| `API_TOKEN` | 可选 | 空 | `server.js` 接口鉴权 Bearer Token |

### 优先级与热更新规则

- **启动加载优先级**：外部系统/shell 环境变量 > `.env.local` > 代码默认值。
- **进程内热更新**：通过 CLI 向导或网页 `/setup` 保存后，立即写入 `.env.local` 并同步刷新当前进程内存中的 `config` 与 `undici` 全局代理（若覆盖了启动前存在的外部环境变量，终端会打印醒目提醒告知下次重启会被外部变量再次覆盖）。

---

## 项目结构与开发测试

```text
pixiv-node-downloader/
├── app.js           # 一体化引导入口（首次二选一、7 项主菜单、CLI 子命令）
├── auth.js          # Pixiv OAuth2 PKCE、access_token 缓存/并发去重/轮换与双模式决策
├── config.js        # 环境配置加载、Cookie/Token/代理清洗校验、.env.local 持久化与热更新
├── main.js          # 双通道核心抓取器（App API 主通道 + Cookie 网页降级 + 流式下载）
├── setup.js         # 命令行配置向导（完整向导、精简凭证向导、@clip/@file/@login）
├── web-setup.js     # 零依赖手机/局域网网页配置页与安全路由处理器
├── server.js        # 异步下载 HTTP 服务（/download、/status/:taskId、挂载 /setup）
├── .env.example     # 环境变量模板（复制为 .env.local 即可使用）
├── test/            # 离线单元测试套件（全部 mock 网络请求，不访问外网）
│   ├── config.test.js
│   ├── auth.test.js
│   ├── main.test.js
│   ├── setup.test.js
│   ├── web-setup-server.test.js
│   └── app.test.js
└── docs/            # 设计文档与实施计划
```

运行全部离线单元测试：

```bash
npm test
```

---

## 常见报错排查与快速自检

| 现象 / 报错 | 常见原因 | 解决方式 |
|---|---|---|
| `fetch failed` / 连接 Pixiv OAuth 接口失败 | 无法直连 Pixiv 或代理地址不可用 | 开启系统 TUN 代理，或配置正确的 `PIXIV_PROXY`（需含 `http://` / `socks5://` 协议前缀） |
| `未配置有效的登录凭证` | 尚未配置 `Refresh Token` 或 `Cookie` | 运行 `npm start`、`npm run setup` 或 `npm run web-setup` 配置任一凭证 |
| `Refresh Token 鉴权失败` 但未降级 | Token 失效且未配置备用 Cookie | 运行 `npm run login` 更新 Token，或补充备用 `PIXIV_COOKIE` / `PHPSESSID` |
| `Cookie 内容包含非 ASCII 或不可见控制字符` | 复制时混入了中文提示或非法字符 | 重新复制 Cookie 或仅复制 40 位 `PHPSESSID`，或改用 `npm run web-setup` 粘贴 |
| `无法获取原图地址` / 抓不到 R18 作品 | 账号未在官网开启 R18 显示、Cookie 过期或作品受限 | 运行 `npm run check` 验证凭证；到 Pixiv 官网账号设置确认开启 R18 显示 |
| `请求被限流（429），已达最大重试次数` | 并发过高或短时间抓取过多 | 优先使用 `Refresh Token`（请求数更少），并将 `PIXIV_CONCURRENCY` 调低至 `2`、调大 `PIXIV_RETRY_DELAY` |
| `代理地址格式不合法` | 漏写了 `http://` 或 `socks5://` 协议前缀 | 按 `http://127.0.0.1:7890` 格式填写；若手动改坏了 `.env.local`，脚本启动会自动回退直连并警告 |
| Termux 报 `EACCES: permission denied` | 未授予 Termux 存储权限 | 执行 `termux-setup-storage` 授权后将保存目录设为 `/sdcard/Download/Pixiv` |
| 动图只下载了 `.zip` 和 `.json` | 脚本仅下载原始帧包与延迟表，不含转码 | 如需合成 GIF/MP4，可自行配合 `ffmpeg` 与 `*_ugoira_frames.json` 转换 |
| 修改 `.env.local` 后下次重启又变回旧值 | 终端或系统里残留了同名环境变量 | 清除 shell 里的 `PIXIV_COOKIE` / `PIXIV_REFRESH_TOKEN` / `PIXIV_PROXY` 后重开终端 |

### 快速自检清单

1. 是否已在项目根目录执行 `npm install`（确认 `node_modules/undici` 存在）？
2. 运行 `npm run check`，确认 `Refresh Token` 或 `Cookie` 至少有一项显示 **✅ 可用**。
3. 浏览器不开代理能否直接打开 `https://www.pixiv.net`？不能则检查 `PIXIV_PROXY` 协议与端口是否与本地代理软件一致。
4. 目标作品若含 R18 内容，对应 Pixiv 账号是否已在官网设置中开启 R18 显示？
5. 若频繁出现 429，是否已切到 `Refresh Token` 并将 `PIXIV_CONCURRENCY` 调至 `2`？
6. Termux 写入 `/sdcard/...` 前是否已执行 `termux-setup-storage`？

---

## 免责声明

本项目仅供个人学习、研究与合法备份收藏使用。请尊重画师版权并遵守 Pixiv 服务条款，合理控制下载并发频率，切勿用于恶意爬取或任何违规用途。
