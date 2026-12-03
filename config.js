/**
 * config.js —— 环境适配与热更新配置模块
 * ------------------------------------------------------------------
 * 设计目标：
 * 1. 集中管理「登录凭证（Refresh Token 优先 / Cookie 降级）」「代理」「保存路径」「并发数」等环境参数。
 * 2. 支持 `.env.local` 与外部环境变量，保持「外部真实环境变量 > .env.local > 默认值」的启动优先级，
 *    并在通过向导或网页保存配置后立即同步更新内存中的 config 与代理调度器，无需重启进程。
 * 3. 对 Cookie / PHPSESSID 与 Refresh Token 做容错清洗，兼容移动端复制带来的前缀、换行、零宽字符，
 *    以及直接填写裸 PHPSESSID（自动补全为 PHPSESSID=...）。
 */

import path from 'node:path'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { Agent, ProxyAgent, setGlobalDispatcher } from 'undici'

const __dirname = path.dirname(fileURLToPath(import.meta.url))

/** 启动时外部环境已存在的键（用于判断来源与提醒覆盖） */
const externalEnvKeys = new Set(Object.keys(process.env))

/** 最近一次由 .env.local 加载或写入的键 */
const localEnvKeys = new Set()

/** 本进程内通过 saveEnvConfig 显式写入 .env.local 的键（即使启动时存在同名外部环境变量） */
const locallyOverriddenKeys = new Set()

/** 当前 PIXIV_REFRESH_TOKEN 的生效来源：'local' | 'external' | 'none' */
let refreshTokenSource = 'none'

/** 解析失败时保留详细报错，避免模块顶层 import 直接崩溃导致无法进入 setup */
let cookieValidationError = ''
let refreshTokenValidationError = ''

/** 当前全局 dispatcher 所绑定的代理地址（空字符串表示直连） */
let currentProxyUrl = ''

const ZERO_WIDTH_RE = /[\u200B-\u200D\uFEFF]/g
const BARE_PHPSESSID_RE = /^\d+_[A-Za-z0-9_-]{16,}$/
const LEGACY_PLACEHOLDER_FRAGMENT = '请在此处粘贴登录后的完整 Cookie 字符串'

/** 获取当前生效的 .env.local 路径（允许测试通过 PIXIV_ENV_FILE 隔离） */
export function getEnvFilePath(overridePath) {
  if (overridePath) return path.resolve(overridePath)
  if (process.env.PIXIV_ENV_FILE) {
    return path.resolve(process.env.PIXIV_ENV_FILE)
  }
  return path.resolve(__dirname, '.env.local')
}

/** 去除外层成对单/双引号（仅当首尾成对匹配时） */
function stripOuterQuotes(value) {
  if (
    value.length >= 2 &&
    ((value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'")))
  ) {
    return value.slice(1, -1)
  }
  return value
}

/**
 * 清洗并校验 Cookie / PHPSESSID 输入：
 * - 去除首尾空白、嵌入换行、零宽字符、外层引号与误粘贴的 `Cookie:` 前缀
 * - 若为裸 PHPSESSID（如 `12345678_xxxxx`），自动补全为 `PHPSESSID=...`
 * - 校验仅包含可打印 ASCII 字符（0x20-0x7E），否则抛出清晰中文错误
 */
export function normalizeCookie(raw) {
  if (raw === undefined || raw === null) return ''
  let value = String(raw)
    .replace(ZERO_WIDTH_RE, '')
    .replace(/[\r\n]+/g, '')
    .trim()

  if (!value || value.includes(LEGACY_PLACEHOLDER_FRAGMENT)) {
    return ''
  }

  value = stripOuterQuotes(value).trim()
  value = value.replace(/^cookie\s*:\s*/i, '').trim()
  value = stripOuterQuotes(value).trim()

  if (!value || value.includes(LEGACY_PLACEHOLDER_FRAGMENT)) {
    return ''
  }

  if (!value.includes('=') && !value.includes(';') && BARE_PHPSESSID_RE.test(value)) {
    value = `PHPSESSID=${value}`
  }

  if (/[^\x20-\x7E]/.test(value)) {
    throw new Error(
      'Cookie 内容包含非 ASCII 或不可见控制字符（可能是误粘贴了中文提示文字，或复制时混入了异常字符），请重新复制 Cookie 或 PHPSESSID。'
    )
  }

  return value
}

/**
 * 清洗并校验 Pixiv OAuth Refresh Token 输入
 */
export function normalizeRefreshToken(raw) {
  if (raw === undefined || raw === null) return ''
  let value = String(raw)
    .replace(ZERO_WIDTH_RE, '')
    .replace(/[\r\n]+/g, '')
    .trim()

  value = stripOuterQuotes(value).trim()
  if (!value) return ''

  if (/[^\x21-\x7E]/.test(value)) {
    throw new Error(
      'Refresh Token 包含非 ASCII 字符或空白字符，请检查是否复制完整且未夹带多余文字。'
    )
  }

  return value
}

const ALLOWED_PROXY_PROTOCOLS = new Set(['http:', 'https:', 'socks5:', 'socks:'])

/**
 * 清洗并校验代理地址（空字符串表示直连；非空必须为带协议前缀的合法 URL）
 */
export function normalizeProxyUrl(raw) {
  if (raw === undefined || raw === null) return ''
  let value = String(raw)
    .replace(ZERO_WIDTH_RE, '')
    .replace(/[\r\n]+/g, '')
    .trim()

  value = stripOuterQuotes(value).trim()
  if (!value) return ''

  let parsed
  try {
    parsed = new URL(value)
  } catch {
    throw new Error(
      '代理地址格式不合法，请包含完整协议前缀（例如 http://127.0.0.1:7890 或 socks5://127.0.0.1:1080）'
    )
  }

  if (!ALLOWED_PROXY_PROTOCOLS.has(parsed.protocol)) {
    throw new Error(
      '代理地址仅支持 http://、https:// 或 socks5:// 协议（例如 http://127.0.0.1:7890）'
    )
  }

  return value
}

/** 解析 .env.local 文件内容为有序键值对 Map */
function parseEnvFile(envPath) {
  const entries = new Map()
  if (!existsSync(envPath)) return entries

  const content = readFileSync(envPath, 'utf-8')
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line || line.startsWith('#')) continue

    const idx = line.indexOf('=')
    if (idx === -1) continue

    const key = line.slice(0, idx).trim()
    if (!key) continue

    let value = line.slice(idx + 1).trim()
    value = stripOuterQuotes(value)
    entries.set(key, value)
  }
  return entries
}

/**
 * 把用户传入的路径统一转换成绝对路径
 */
function resolveOutputDir(inputPath) {
  if (path.isAbsolute(inputPath)) {
    return inputPath
  }
  return path.resolve(__dirname, inputPath)
}

/**
 * 加载本地 .env.local 到 process.env
 * 优先级：外部真实环境变量 > .env.local > 默认值
 */
function loadLocalEnvFile(envFilePath) {
  const envPath = getEnvFilePath(envFilePath)
  const entries = parseEnvFile(envPath)

  localEnvKeys.clear()
  for (const [key, value] of entries.entries()) {
    localEnvKeys.add(key)
    if (process.env[key] === undefined) {
      process.env[key] = value
    }
  }
  return entries
}

/**
 * 应用或清除全局 undici 代理调度器
 */
export function applyProxyDispatcher(proxyUrl = '') {
  const trimmed = String(proxyUrl || '').trim()
  if (trimmed) {
    setGlobalDispatcher(new ProxyAgent(trimmed))
    if (trimmed !== currentProxyUrl) {
      console.log(`[代理] 已启用代理：${trimmed}`)
    }
    currentProxyUrl = trimmed
    return
  }

  setGlobalDispatcher(new Agent())
  if (currentProxyUrl) {
    console.log('[代理] 已关闭代理，切换为直连模式')
  }
  currentProxyUrl = ''
}

function parseNumberEnv(raw, fallback) {
  if (raw === undefined || raw === null || String(raw).trim() === '') {
    return fallback
  }
  const num = Number(raw)
  return Number.isFinite(num) && num > 0 ? num : fallback
}

/** 导出的单例配置对象（reloadConfig 会原地更新所有属性，确保全模块即时可见） */
export const config = {
  REFRESH_TOKEN: '',
  COOKIE: '',
  OUTPUT_DIR: resolveOutputDir('./downloads'),
  CONCURRENCY: 2,
  MAX_RETRY: 3,
  RETRY_DELAY: 15000,
  USER_AGENT:
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
  REFERER: 'https://www.pixiv.net/',
  PROXY: '',
}

/**
 * 从当前环境与 .env.local 重新计算并原地刷新 config 及全局代理调度器
 */
export function reloadConfig({ envFilePath } = {}) {
  const fileEntries = loadLocalEnvFile(envFilePath)

  // Refresh Token 清洗与来源判断
  refreshTokenValidationError = ''
  const rawRefreshToken = process.env.PIXIV_REFRESH_TOKEN
  try {
    config.REFRESH_TOKEN = normalizeRefreshToken(rawRefreshToken)
  } catch (err) {
    config.REFRESH_TOKEN = String(rawRefreshToken || '')
    refreshTokenValidationError = err.message
  }

  if (!config.REFRESH_TOKEN) {
    refreshTokenSource = 'none'
  } else if (
    locallyOverriddenKeys.has('PIXIV_REFRESH_TOKEN') ||
    (fileEntries.has('PIXIV_REFRESH_TOKEN') &&
      !externalEnvKeys.has('PIXIV_REFRESH_TOKEN'))
  ) {
    refreshTokenSource = 'local'
  } else if (externalEnvKeys.has('PIXIV_REFRESH_TOKEN')) {
    refreshTokenSource = 'external'
  } else if (fileEntries.has('PIXIV_REFRESH_TOKEN')) {
    refreshTokenSource = 'local'
  } else {
    refreshTokenSource = 'external'
  }

  // Cookie 清洗
  cookieValidationError = ''
  const rawCookie = process.env.PIXIV_COOKIE
  try {
    config.COOKIE = normalizeCookie(rawCookie)
  } catch (err) {
    config.COOKIE = String(rawCookie || '')
    cookieValidationError = err.message
  }

  config.OUTPUT_DIR = resolveOutputDir(process.env.PIXIV_OUTPUT_DIR || './downloads')
  config.CONCURRENCY = parseNumberEnv(process.env.PIXIV_CONCURRENCY, 2)
  config.MAX_RETRY = parseNumberEnv(process.env.PIXIV_MAX_RETRY, 3)
  config.RETRY_DELAY = parseNumberEnv(process.env.PIXIV_RETRY_DELAY, 15000)
  config.USER_AGENT =
    process.env.PIXIV_USER_AGENT ||
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36'
  config.REFERER = 'https://www.pixiv.net/'

  // 区分 PIXIV_PROXY 显式置空（强制直连）与未定义（回退 HTTPS_PROXY/HTTP_PROXY）
  const rawProxy =
    process.env.PIXIV_PROXY !== undefined
      ? String(process.env.PIXIV_PROXY)
      : process.env.HTTPS_PROXY ||
        process.env.https_proxy ||
        process.env.HTTP_PROXY ||
        process.env.http_proxy ||
        ''

  try {
    config.PROXY = normalizeProxyUrl(rawProxy)
    applyProxyDispatcher(config.PROXY)
  } catch (err) {
    console.warn(
      `[代理] 检测到无效代理地址，已暂切回直连模式以免阻塞启动（请重新配置 PROXY）：${err.message}`
    )
    config.PROXY = ''
    applyProxyDispatcher('')
  }
  return config
}

/** 写入 .env.local 的推荐键序（未列出的自定义键会追加在末尾保留） */
const ENV_KEY_ORDER = [
  'PIXIV_REFRESH_TOKEN',
  'PIXIV_COOKIE',
  'PIXIV_PROXY',
  'PIXIV_OUTPUT_DIR',
  'PIXIV_CONCURRENCY',
  'PIXIV_MAX_RETRY',
  'PIXIV_RETRY_DELAY',
  'PORT',
  'API_TOKEN',
]

/**
 * 合并写入 .env.local 并立即热更新当前进程内存配置（含代理调度器）
 * @param {Record<string, string | number | undefined>} partialUpdates
 * @param {{ envFilePath?: string }} [options]
 * @returns {{ overwrittenExternalKeys: string[], envPath: string }}
 */
export function saveEnvConfig(partialUpdates = {}, { envFilePath } = {}) {
  const envPath = getEnvFilePath(envFilePath)
  const existing = parseEnvFile(envPath)
  const overwrittenExternalKeys = []

  // 先全量清洗与校验，确保任何格式错误都在写入 .env.local 之前抛出（原子防损坏）
  const preparedEntries = []
  for (const [key, rawValue] of Object.entries(partialUpdates)) {
    if (rawValue === undefined) continue

    let normalized = String(rawValue)
      .replace(ZERO_WIDTH_RE, '')
      .replace(/[\r\n]+/g, '')
      .trim()

    if (key === 'PIXIV_COOKIE') {
      normalized = normalizeCookie(normalized)
    } else if (key === 'PIXIV_REFRESH_TOKEN') {
      normalized = normalizeRefreshToken(normalized)
    } else if (key === 'PIXIV_PROXY') {
      normalized = normalizeProxyUrl(normalized)
    }

    preparedEntries.push([key, normalized])
  }

  for (const [key, normalized] of preparedEntries) {
    existing.set(key, normalized)
    localEnvKeys.add(key)
    locallyOverriddenKeys.add(key)

    if (externalEnvKeys.has(key)) {
      overwrittenExternalKeys.push(key)
    }
    // 立即覆盖当前进程的 process.env，确保热更新即时生效
    process.env[key] = normalized
  }

  const lines = [
    '# 由配置向导/网页配置自动维护，不会被 git 追踪（见 .gitignore）',
    `# 最后更新时间：${new Date().toLocaleString('zh-CN')}`,
  ]

  const written = new Set()
  for (const key of ENV_KEY_ORDER) {
    if (existing.has(key)) {
      lines.push(`${key}=${existing.get(key)}`)
      written.add(key)
    }
  }
  for (const [key, value] of existing.entries()) {
    if (!written.has(key)) {
      lines.push(`${key}=${value}`)
    }
  }
  lines.push('')

  mkdirSync(path.dirname(envPath), { recursive: true })
  writeFileSync(envPath, lines.join('\n'), 'utf-8')

  reloadConfig({ envFilePath: envPath })

  return { overwrittenExternalKeys, envPath }
}

/** 是否已配置格式合法的 Refresh Token */
export function hasRefreshToken() {
  return Boolean(config.REFRESH_TOKEN) && !refreshTokenValidationError
}

/** 是否已配置格式合法的 Cookie */
export function hasCookie() {
  return Boolean(config.COOKIE) && !cookieValidationError
}

/** 当前生效的 PIXIV_REFRESH_TOKEN 是否由 .env.local 管理（用于控制 Token 轮换落盘） */
export function isRefreshTokenManagedByLocalEnv() {
  return refreshTokenSource === 'local' && hasRefreshToken()
}

/**
 * 校验当前至少配置了一种格式合法的登录凭证（Refresh Token 或 Cookie）
 */
export function assertConfigValid() {
  if (refreshTokenValidationError && !hasCookie()) {
    throw new Error(refreshTokenValidationError)
  }
  if (cookieValidationError && !hasRefreshToken()) {
    throw new Error(cookieValidationError)
  }
  if (!hasRefreshToken() && !hasCookie()) {
    throw new Error(
      '未配置有效的登录凭证：请至少配置 PIXIV_REFRESH_TOKEN（推荐）或 PIXIV_COOKIE。可运行 `npm run setup` 或 `npm run web-setup` 完成配置。'
    )
  }
}

/**
 * 生成网页版 API / 图片下载请求头
 * @param {'api' | 'image'} kind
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

// 模块初始化时加载一次配置
reloadConfig()
