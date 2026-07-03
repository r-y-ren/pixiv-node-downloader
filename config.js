/**
 * config.js —— 环境适配配置文件
 * ------------------------------------------------------------------
 * 设计目标：
 * 1. 把「登录凭证」「保存路径」「并发数」这几个最容易随环境变化的项集中到一处。
 * 2. 所有配置项都支持用环境变量覆盖，方便：
 *    - 本地开发时用 .env / 直接改本文件里的默认值
 *    - 部署到 Linux 服务器 / 封装成 Web API 后，通过 `PIXIV_COOKIE=xxx node server.js` 这种方式注入，
 *      避免把 Cookie 明文写进代码提交到 Git 仓库
 * 3. 路径统一处理成绝对路径，兼容 Windows（反斜杠 + 盘符）、Linux 服务器、Android Termux 三种环境。
 *
 * 对应原插件源码位置：
 * - Cookie/请求头：原插件运行在浏览器里，Cookie 由浏览器自动携带（credentials: 'same-origin'），
 *   见 src/ts/API.ts 的 `fetch()` 方法；脱离浏览器后必须由我们自己在 headers 里手动带上。
 * - Referer 防盗链：原插件通过 Manifest V3 的 declarativeNetRequest 规则（
 *   src/declarative_net_request_rules.json）自动给 i.pximg.net 的请求加 Referer，
 *   Node 环境没有浏览器帮我们做这件事，必须在 fetch 时手动设置。
 */

import path from 'node:path'
import { existsSync, readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { ProxyAgent, setGlobalDispatcher } from 'undici'

// ESM 模式下没有 CommonJS 的 __dirname，需要自己从 import.meta.url 推导出来
const __dirname = path.dirname(fileURLToPath(import.meta.url))

/**
 * 加载本地的 .env.local 文件（如果存在），并写入 process.env。
 * 这个文件由 `npm run setup` 交互式向导自动生成，不会被 git 追踪（见 .gitignore），
 * 这样 Cookie 、代理地址等敏感信息就不用硬编码在会被提交到版本库的 config.js 里，
 * 也不用每次启动都重新输入环境变量。
 * 优先级：真正的系统/shell 环境变量 > .env.local 里的值 > 代码里的默认值，
 * 方便在服务器/容器部署时用真正的环境变量覆盖本地调试用的 .env.local。
 */
function loadLocalEnvFile() {
  const envPath = path.resolve(__dirname, '.env.local')
  if (!existsSync(envPath)) return

  const content = readFileSync(envPath, 'utf-8')
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line || line.startsWith('#')) continue

    const idx = line.indexOf('=')
    if (idx === -1) continue

    const key = line.slice(0, idx).trim()
    let value = line.slice(idx + 1).trim()
    // 去掉值外层可能存在的引号
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1)
    }

    // 不覆盖已经存在的真实环境变量，保证服务器部署场景下环境变量优先级更高
    if (process.env[key] === undefined) {
      process.env[key] = value
    }
  }
}

loadLocalEnvFile()

/**
 * 把用户传入的路径统一转换成绝对路径
 * - 已经是绝对路径（Windows 的 `D:\xxx` / `D:/xxx`，或 Linux/Termux 的 `/xxx`）：原样返回
 * - 相对路径（如 './downloads'）：相对于本文件所在目录进行拼接
 * 这样不管脚本是从哪个目录被启动的（比如被 pm2、systemd、Termux 的 boot 脚本调用），
 * 下载目录都不会跑偏。
 */
function resolveOutputDir(inputPath) {
  if (path.isAbsolute(inputPath)) {
    return inputPath
  }
  return path.resolve(__dirname, inputPath)
}

/** COOKIE 未配置时的占位符文本，用于后面检测用户是否忘记修改（真实 Cookie 请通过 `npm run setup` 向导或环境变量注入，不要直接写在此处） */
const COOKIE_PLACEHOLDER =
  '请在此处粘贴登录后的完整 Cookie 字符串（或运行 npm run setup 进行配置）'

export const config = {
  /**
   * Pixiv 登录后的完整 Cookie 字符串（必填，否则无法获取 R18 作品和「原图」授权，大概率会被降级为受限访问）
   *
   * 获取方式：
   * 1. 浏览器登录 www.pixiv.net
   * 2. F12 打开开发者工具 -> Network 面板 -> 刷新页面
   * 3. 任选一个发往 www.pixiv.net 的请求，在 Request Headers 里找到 Cookie 字段，复制完整内容
   *
   * 强烈建议通过环境变量 PIXIV_COOKIE 注入，不要把 Cookie 硬编码后提交到版本库。
   * Cookie 有效期有限，过期后需要重新登录浏览器获取。
   */
  COOKIE: process.env.PIXIV_COOKIE || COOKIE_PLACEHOLDER,

  /**
   * 下载文件的保存根目录，最终会在其下按 `画师UID/` 分文件夹保存
   * - Windows 示例：'D:/PixivDownloads'
   * - Linux 服务器示例：'/data/pixiv-downloads'
   * - Android Termux 示例：'/sdcard/Download/Pixiv'（需先执行 `termux-setup-storage` 授予存储权限，见文末说明）
   * - 也可以直接写相对路径，如 './downloads'，会自动解析为相对于本文件所在目录的绝对路径
   */
  OUTPUT_DIR: resolveOutputDir(process.env.PIXIV_OUTPUT_DIR || './downloads'),

  /**
   * 最大并发下载数：同一时刻最多允许多少个「作品」同时处理/下载
   * 数值越大速度越快，但过大容易触发 Pixiv 的 429（请求过于频繁）甚至临时封禁 IP
   * 建议范围 3~6，账号权重较低（新账号/无 Premium）建议取更小的值
   */
  CONCURRENCY: Number(process.env.PIXIV_CONCURRENCY || 2),

  /** 请求/下载失败时的最大重试次数（不含首次请求） */
  MAX_RETRY: Number(process.env.PIXIV_MAX_RETRY || 3),

  /** 触发 429 限流之后，重试前的等待时间（毫秒）。Pixiv 对 429 通常需要等待较长时间才能恢复 */
  RETRY_DELAY: Number(process.env.PIXIV_RETRY_DELAY || 15000),

  /** 通用 User-Agent，模拟正常浏览器访问，降低被识别为脚本流量的概率 */
  USER_AGENT:
    process.env.PIXIV_USER_AGENT ||
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',

  /** Pixiv 站点 Referer。请求 ajax 接口和图片/zip 资源时都必须携带，否则 API 会返回异常数据、图片服务器会返回 403 */
  REFERER: 'https://www.pixiv.net/',

  /**
   * HTTP/HTTPS 代理地址，例如 'http://127.0.0.1:7890'
   *
   * 【非常重要】Pixiv 在中国大陆网络环境下通常无法直接访问，如果不配置代理，
   * 几乎所有请求都会报错 `fetch failed`（网络层面直接连接失败/超时），而不是 Cookie 或参数问题。
   * 判断方法：浏览器不开代理能否直接打开 https://www.pixiv.net —— 如果不能，就必须在这里配置代理。
   *
   * 留空则不使用代理，直接连接（适用于海外服务器，或本地已有系统级代理/TUN 模式的场景）。
   * 优先读取环境变量 PIXIV_PROXY，其次是常见的 HTTPS_PROXY / HTTP_PROXY。
   */
  PROXY:
    process.env.PIXIV_PROXY ||
    process.env.HTTPS_PROXY ||
    process.env.https_proxy ||
    process.env.HTTP_PROXY ||
    process.env.http_proxy ||
    '',
}

/**
 * Node.js 内置的 fetch 是基于 undici 实现的，但**不会**像浏览器/系统那样自动读取
 * HTTP_PROXY / HTTPS_PROXY 环境变量，必须手动设置一个全局的 ProxyAgent 才能生效。
 * 这里在 config.js 被导入时就立即执行一次，保证 main.js / server.js 里所有的 fetch
 * 调用（无论是请求 ajax 接口还是下载图片）都会自动经过代理。
 */
if (config.PROXY) {
  setGlobalDispatcher(new ProxyAgent(config.PROXY))
  console.log(`[代理] 已启用代理：${config.PROXY}`)
}

/**
 * 校验关键配置项是否已经正确填写，在发出任何网络请求之前尽早给出清晰的中文报错，
 * 避免直接暴露类似 `Cannot convert argument to a ByteString` 这种难以理解的底层错误
 * （根本原因通常是 COOKIE 还停留在占位符文本，其中包含中文字符，而 HTTP 请求头只能是 ASCII/Latin1 字节）
 */
export function assertConfigValid() {
  if (!config.COOKIE || config.COOKIE === COOKIE_PLACEHOLDER) {
    throw new Error(
      '未配置有效的 Cookie：请设置环境变量 PIXIV_COOKIE，或修改 config.js 里 COOKIE 的默认值。获取方式见 config.js 文件顶部注释。'
    )
  }
  if (/[^\x00-\xFF]/.test(config.COOKIE)) {
    throw new Error(
      'Cookie 内容包含非 ASCII 字符（可能是误粘贴了中文提示文字，或复制时遗漏/多出了字符），请重新从浏览器完整复制 Cookie 值。'
    )
  }
}

/**
 * 生成请求头
 * @param {'api' | 'image'} kind
 *   - 'api'：请求 www.pixiv.net 的 ajax 接口时使用，需要携带 Cookie 才能拿到登录态数据（R18、原图授权等）
 *   - 'image'：请求 i.pximg.net 的图片/动图 zip 资源时使用，只需要 Referer + User-Agent 即可绕过防盗链，
 *     不需要（也不建议）携带 Cookie
 */
export function buildHeaders(kind = 'api') {
  const headers = {
    'User-Agent': config.USER_AGENT,
    Referer: config.REFERER,
  }

  if (kind === 'api') {
    headers['Cookie'] = config.COOKIE
    headers['Accept'] = 'application/json'
  }

  return headers
}
