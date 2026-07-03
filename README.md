# Pixiv Node.js 批量下载脚本 —— 使用说明与故障排查

本文档配合 `node-downloader/` 目录下的 `app.js`（一体化入口）、`config.js`、`main.js`、`server.js`、`setup.js` 使用，涵盖：
一行命令启动的引导式用法、运行前必须确认的网络环境、需要修改的参数、以及各种报错的原因和解决方式。

---

## 零、快速开始（只需一行命令）

**首次使用 / 日常使用都只需要这一行命令**，参数设置和功能使用已经整合在一起，跟着提示走即可：

```powershell
cd node-downloader
npm install     # 首次使用需要先安装依赖（undici，用于代理支持），只需执行一次
npm start       # 唯一需要记住的命令：配置向导 + 功能菜单 都在这里面
```

`npm start` 背后运行的是 `app.js`，它会自动完成下面这套流程，不需要你区分「配置」和「使用」两个步骤：

1. **自动检测配置**：如果还没配置过 Cookie（或 Cookie 已失效/格式不对），会自动引导你先完成「配置向导」（依次询问 Cookie、代理、下载目录等 8 项，见下表，都有默认值，直接回车即可保留）。
2. **展示功能菜单**：配置就绪后自动进入菜单，按数字选择：
   ```
   1. 下载画师作品（输入 UID，命令行直接下载）
   2. 启动 Web API 服务（供快捷指令/远程调用）
   3. 重新配置参数（Cookie、代理、并发数等）
   4. 退出
   ```
   选 `1` 后再输入一次画师 UID 就会立刻开始下载；选 `3` 可以随时回到配置向导修改参数（原有值会作为默认值展示，直接回车即保留，不用全部重填）；下载完成后会自动回到菜单，可以连续下载多个画师而不用重新启动程序。

配置内容会自动保存到本地的 `.env.local` 文件（**不会被 Git 追踪**，已写入 `.gitignore`），之后每次 `npm start` 都会自动读取，**不需要重复输入任何参数**。

| 向导步骤 | 对应参数 | 默认值 |
|---|---|---|
| 1 | Cookie | 必填，未配置前会一直追问直到输入有效值 |
| 2 | 代理 | 先问是否需要代理，需要则继续输入地址 |
| 3 | 下载保存目录 | `./downloads` |
| 4 | 最大并发数 | `5` |
| 5 | 失败重试次数 | `3` |
| 6 | 429 限流等待时间 | `15000` 毫秒 |
| 7 | Web 服务端口（仅菜单选 2 / `server.js` 需要） | `3000` |
| 8 | API 鉴权 Token（仅菜单选 2 / `server.js` 需要） | 留空不校验 |

### 不想进菜单，想一步到位？（给熟悉命令行的用户）

```powershell
node app.js 123456     # 未配置会先引导配置，配置完直接下载 UID 123456，不进菜单
node app.js server     # 未配置会先引导配置，配置完直接启动 Web 服务，不进菜单
node app.js setup      # 只进入配置向导，不做其他事
node app.js -h         # 查看命令行帮助
```

### 更底层的单独脚本（了解原理 / 自动化脚本调用时可用）

`app.js` 内部就是把下面几个脚本组合了起来，如果你只想单独使用某一个也完全可以：

```powershell
npm run setup       # 等价于 node app.js setup，只跑配置向导
npm run download    # 等价于 node main.js <UID>，命令行直接下载（不带 UID 会打印用法）
npm run server       # 等价于 node app.js server，直接启动 Web 服务
```

不想用交互式向导，想手动管理配置文件？也可以直接复制 `.env.example` 为 `.env.local` 手动填写，或直接设置环境变量（见第二节）。

---

## 一、运行前必须确认：网络环境

**这是最容易踩坑、也是最先要排查的一项。** Node.js 内置的 `fetch` 不会像浏览器那样自动使用系统代理，脱离浏览器后你需要自己保证 Node 进程能够访问 Pixiv。

### 1. 判断能否直连 Pixiv

- 在**不开代理**的浏览器里能否直接打开 `https://www.pixiv.net`？
  - **能**：说明当前网络可以直连，`config.js` 里的 `PROXY` 留空即可（适用于海外服务器，或本机已经开启了系统级代理/TUN 模式，此时所有流量默认已经走代理，无需在脚本里额外配置）。
  - **不能**（中国大陆网络环境下的常见情况）：必须在 `config.js` 里配置 `PROXY`，否则脚本几乎必定报错 `fetch failed`（见下方错误列表第 1 条）。

### 2. 配置代理

`config.js` 中的 `PROXY` 项支持两种配置方式（二选一）：

```powershell
# 方式一：运行时通过环境变量指定（推荐，不会把代理地址写死在代码里）# 换成你本地代理软件的地址和端口
$env:PIXIV_PROXY = "http://127.0.0.1:7892"   
node main.js 1878082
```

```js
// 方式二：直接修改 config.js 里的默认值
PROXY: process.env.PIXIV_PROXY || 'http://127.0.0.1:7890',
```

也可以直接设置系统通用的 `HTTPS_PROXY` / `HTTP_PROXY` 环境变量，脚本会自动读取（优先级低于 `PIXIV_PROXY`）。

### 3. `i.pximg.net`（图片服务器）是否需要代理

需要，和 `www.pixiv.net` 一样通常无法直连，共用同一个 `PROXY` 配置即可，脚本内部已经统一处理，无需分开配置。

---

## 二、运行前必须修改的参数

推荐通过「零、快速开始」里的 `npm run setup` 向导配置，下表列出向导背后对应的每个参数，方便手动配置或排查问题时查阅（对应环境变量 / `.env.local` 里的 key）：

| 环境变量 | 是否必填 | 说明 |
|---|---|---|
| `PIXIV_COOKIE` | **必填** | 登录后的完整 Cookie 字符串，用于获取原图授权和 R18 作品。获取方式：浏览器登录 pixiv.net → F12 → Network 面板 → 任选一个发往 `www.pixiv.net` 的请求 → 复制 Request Headers 里的 `Cookie` 字段完整内容。**切勿把真实 Cookie 写进 `config.js` 或提交到 Git，只应该出现在本地的 `.env.local` 里**。Cookie 有过期时间，过期后需要重新运行 `npm run setup` 或更新 `.env.local`。 |
| `PIXIV_PROXY` | 视网络环境而定 | 见「一、网络环境」。中国大陆网络环境下几乎必填。 |
| `PIXIV_OUTPUT_DIR` | 可选 | 下载文件的保存根目录，默认 `./downloads`。支持相对路径（相对于 `config.js` 所在目录）和绝对路径，Windows/Linux/Termux 写法见文件内注释。 |
| `PIXIV_CONCURRENCY` | 可选 | 最大并发下载数，默认 `5`。账号较新/无 Premium 建议调低到 2~3，避免被限流或封禁。 |
| `PIXIV_MAX_RETRY` | 可选 | 请求/下载失败后的最大重试次数，默认 `3`。 |
| `PIXIV_RETRY_DELAY` | 可选 | 触发 429 限流后的重试等待时间（毫秒），默认 `15000`。 |
| `PORT` | 可选 | `npm run server` 监听的端口，默认 `3000`。 |
| `API_TOKEN` | 可选 | `npm run server` 的接口鉴权 Token，留空则不校验，仅建议本地/内网使用。 |

### 三种配置方式（任选其一，优先级从高到低）

1. **真正的系统/shell 环境变量**（适合服务器部署，用容器编排/systemd 注入，无需落盘）：
   ```powershell
   $env:PIXIV_COOKIE = "你的完整Cookie"
   $env:PIXIV_PROXY  = "http://127.0.0.1:7890"
   node main.js 123456
   ```
2. **`.env.local` 文件**（适合本地长期使用，推荐用 `npm run setup` 向导生成，也可以手动复制 `.env.example` 改名填写）
3. **直接修改 `config.js` 里的默认值**（不推荐，容易误提交到 Git，仅适合临时调试）

以上三者同时存在时，系统环境变量优先级最高，其次是 `.env.local`，最后才是 `config.js` 里写死的默认值。

---

## 三、常见报错及解决方式

### 1. `请求网络错误：... - fetch failed`

**原因**：Node 进程无法直连 `www.pixiv.net` / `i.pximg.net`（网络层面连接失败，与 Cookie、参数无关）。中国大陆网络环境下最常见。

**解决**：按「一、运行前必须确认：网络环境」配置 `PROXY`。配置代理软件时注意：
- 确认代理软件本身正常工作（浏览器手动配置同一代理能否访问 pixiv.net）
- 确认端口号、协议（`http://` 还是 `socks5://`，需要代理软件支持对应协议）与代理软件设置一致

### 2. `未配置有效的 Cookie：请设置环境变量 PIXIV_COOKIE...`

**原因**：`COOKIE` 还是初始占位符文本，没有被替换成真实 Cookie。

**解决**：运行 `npm run setup` 按提示粘贴 Cookie 即可（推荐）；或按第二节说明手动通过环境变量 `PIXIV_COOKIE` / `.env.local` 填入。

### 3. `Cookie 内容包含非 ASCII 字符...`（底层报错通常是 `Cannot convert argument to a ByteString because the character at index N has a value of ... which is greater than 255`）

**原因**：Cookie 字符串里混入了中文或其他非 ASCII 字符（例如误粘贴了占位提示文字、复制时多复制/漏复制了内容）。HTTP 请求头只能是 ASCII/Latin1 字节，混入中文字符会导致 `fetch` 在发出请求前就直接抛错。

**解决**：重新从浏览器开发者工具里完整复制 Cookie 字段的值，确认没有夹带多余文字。

### 4. 接口返回错误：`Cookie 无效`/作品数据里 `original` 字段为空/取不到原图地址

**原因**：
- Cookie 已过期（Pixiv 的 Cookie 有效期有限，尤其是隐私模式/清理过 Cookie 后登录的）
- 该作品是 R18/R18-G，但账号未在 Pixiv 设置里开启"显示 R18 作品"
- 账号本身没有权限查看该作品（作品已被限制、仅关注者可见等）

**解决**：重新登录浏览器获取新 Cookie；到 Pixiv 官网「设置」里确认 R18 显示已开启；确认该作品在浏览器里能正常查看原图。

### 5. `请求被限流（429），已达最大重试次数` / 下载中大量出现 429

**原因**：请求过于频繁，触发 Pixiv 的限流机制。常见于 `CONCURRENCY` 设置过高，或短时间内抓取了大量作品。

**解决**：
- 调低 `CONCURRENCY`（例如改成 2~3）
- 调大 `RETRY_DELAY`（例如 30000 甚至更高）
- 大量抓取时适当分批执行，不要一次性抓取几千个作品

### 6. 下载图片报 `HTTP 403`

**原因**：请求 `i.pximg.net` 时没有正确携带 `Referer: https://www.pixiv.net/`（正常情况下 `config.js` 的 `buildHeaders('image')` 已经处理，如果你自己改动过下载逻辑，请检查是否遗漏了这一步）。

**解决**：确认 `downloadImage()` 使用的是 `buildHeaders('image')` 生成的请求头，且没有被自定义代码覆盖掉 `Referer`。

### 7. Windows 下路径相关报错（如 `ENOENT`、非法文件名字符）

**原因**：`OUTPUT_DIR` 配置的路径不存在盘符、或路径中包含 Windows 不允许的字符。

**解决**：脚本已经用 `mkdir(..., { recursive: true })` 自动创建目录，一般无需手动创建；如果仍报错，检查 `OUTPUT_DIR` 盘符是否存在、路径是否被其他程序占用/只读。

### 8. Termux（Android）下 `EACCES: permission denied` 或找不到 `/sdcard/...`

**原因**：Termux 默认没有访问手机公共存储（如 `/sdcard/Download`）的权限。

**解决**：
1. 先执行 `termux-setup-storage`，在弹出的系统权限弹窗里授权
2. 授权后可以用 `~/storage/downloads/Pixiv` 或直接用 `/sdcard/Download/Pixiv` 作为 `OUTPUT_DIR`
3. 建议同时调低 `CONCURRENCY`（移动网络/代理环境下并发过高容易更慢甚至更容易报错）

#### 把项目打包传到 Termux

在电脑上运行 `npm run pack:mobile`，会生成一个只包含运行必需文件的 `dist-mobile/` 目录
（Windows 下还会自动打包出 `pixiv-node-downloader-mobile.zip`），不含 `node_modules`、`downloads`、`.env.local` 等无用/敏感文件，方便通过网盘、微信、`adb push` 等方式整体传输到手机。传过去之后在 Termux 里：

```bash
cd ~/pixiv-downloader   # 解压后的目录
termux-setup-storage
npm install              # 重新安装依赖（undici 是纯 JS 包，无需编译，任何平台都能装）
npm start                # 跟随引导完成配置（因为 .env.local 没有被打包，需要重新配置一次）
```

### 9. `npm install undici` 失败或找不到模块 `undici`

**原因**：`config.js` 依赖 `undici` 包实现代理功能（Node 内置 `fetch` 不会自动读取 `HTTP_PROXY` 等环境变量，需要手动通过 `undici` 的 `ProxyAgent` 设置全局 dispatcher）。

**解决**：在 `node-downloader/` 目录下执行 `npm install`，确保 `node_modules/undici` 存在。

### 10. 动图（ugoira）只下载到了 `.zip`，没有生成 GIF/视频

**原因**：脚本只负责下载 Pixiv 提供的原始 zip 包（内含逐帧图片）和帧延迟数据 `*_ugoira_frames.json`，转码成 GIF/WebM/MP4 需要额外引入 `ffmpeg` 等工具，超出本脚本范围。

**解决**：如需自动转码，可自行安装 `ffmpeg` 并编写转换脚本，参考 `*_ugoira_frames.json` 里的 `frames`（文件名+延迟毫秒数）拼接命令。

### 11. 修改了 `.env.local` 或重新运行了 `npm run setup`，但参数似乎没生效

**原因**：当前 shell 里已经设置了同名的真实环境变量（比如之前用 `$env:PIXIV_COOKIE = ...` 设置过）。`config.js` 的优先级是真实环境变量 > `.env.local`，所以真实环境变量会覆盖 `.env.local` 里的新值。

**解决**：执行 `Remove-Item Env:\PIXIV_COOKIE`（或重新打开一个干净的终端窗口）清除残留的环境变量，再重新运行脚本。

---

## 四、功能使用方法

### 1. 引导式菜单（`app.js` / `npm start`）—— 推荐用法

```powershell
npm start
```

跟随菜单提示操作即可（详见「零、快速开始」），选 `1` 输入 UID 下载、选 `2` 启动 Web 服务、选 `3` 修改配置、选 `4` 退出。下载完成后自动回到菜单，可连续处理多个画师。

### 2. 命令行直达模式（`node app.js <UID>` 或 `main.js`）—— 一次性抓取并下载

```powershell
node app.js <画师UID>      # 推荐：未配置会先引导配置，配置完直接下载，不进菜单
node main.js <画师UID>     # 等价的底层脚本，要求已经配置好（否则会报错提示先配置）
node main.js               # 不带参数 / -h / --help，会打印用法说明
```

运行过程会打印进度日志（找到多少作品、每个作品成功/失败），下载完成后在终端汇总成功/失败数量。
文件保存在 `OUTPUT_DIR/画师UID/` 下，插画/漫画命名为 `{作品ID}_p{页码}.{扩展名}`，动图为 `{作品ID}_ugoira.zip` + `{作品ID}_ugoira_frames.json`（帧延迟数据）。

### 3. 服务模式（`node app.js server` 或 `server.js`）—— Web API，供快捷指令/远程调用

```powershell
node app.js server   # 推荐：未配置会先引导配置
npm run server        # 等价的底层脚本，要求已经配置好；默认监听 3000 端口，可通过 .env.local 里的 PORT 修改
```

**触发下载**（立即返回 `taskId`，不等待下载完成）：

```powershell
curl -X POST http://localhost:3000/download `
  -H "Content-Type: application/json" `
  -d '{\"artistId\":\"123456\"}'
```

如果配置了 `API_TOKEN`，需要额外带上鉴权头：`-H "Authorization: Bearer <你的Token>"`。

**查询进度**：

```powershell
curl http://localhost:3000/status/<返回的taskId>
```

返回内容包含 `status`（`queued`/`running`/`done`/`error`）、`total`/`done`（已处理/总数）、完成后的 `success`/`failed`/`failedIds`。

---

## 五、快速自检清单

遇到问题时按顺序检查：

1. 是否已运行过 `npm run setup`？没有则先运行，按提示填写 Cookie 等参数
2. 浏览器不开代理能否直接打开 `https://www.pixiv.net`？不能 → 配置 `PROXY`
3. `.env.local`（或当前环境变量）里的 Cookie 是否已经是真实值（不是占位符、不含中文字符）？
4. 该 Cookie 对应的账号，在浏览器里能否正常查看目标作品和原图？
5. `CONCURRENCY` 是否过高导致频繁 429？适当调低
6. `node-downloader/node_modules` 是否存在（是否执行过 `npm install`）？
