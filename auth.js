/**
 * auth.js —— Pixiv OAuth2 PKCE 鉴权、Token 缓存/轮换与双模式决策模块
 * ------------------------------------------------------------------
 * 零外部依赖（仅使用 Node 内置 node:crypto 与全局 fetch）：
 * 1. 支持 Pixiv Android App OAuth2 PKCE 流程换取长期 refresh_token
 * 2. 自动缓存与刷新短期 access_token（提前 60 秒续期、并发刷新去重）
 * 3. Token 轮换时仅在 .env.local 托管场景下写回磁盘，无状态容器部署仅更新内存
 * 4. 严格区分「鉴权失效（authError）」与「网络/代理/限流错误（networkError / 429）」，
 *    确保只有真正的凭证失效才触发自动降级到 Cookie 网页通道
 */

import { createHash, randomBytes } from 'node:crypto'
import {
  config,
  hasRefreshToken,
  hasCookie,
  isRefreshTokenManagedByLocalEnv,
  saveEnvConfig,
  buildHeaders,
} from './config.js'

export const CLIENT_ID = 'MOBrBDS8blbauoSck0ZfDbtuzpyT'
export const CLIENT_SECRET = 'lsACyCD94FhDUtGTXi3QzcFE2uU1hqtDaKeqrdwj'
export const HASH_SECRET =
  '28c1fdd170a5204386cb1313c7077b34f83e4aaf4aa829ce78c231e05b0bae2c'
export const APP_USER_AGENT = 'PixivAndroidApp/5.0.234 (Android 11; Pixel 5)'
export const AUTH_TOKEN_URL = 'https://oauth.secure.pixiv.net/auth/token'
export const LOGIN_URL = 'https://app-api.pixiv.net/web/v1/login'
export const REDIRECT_URI =
  'https://app-api.pixiv.net/web/v1/users/auth/pixiv/callback'

const TOKEN_REFRESH_LEAD_MS = 60 * 1000

/** 内存中的 access_token 缓存 */
let tokenCache = null

/** 正在进行的刷新 Promise（防止并发请求重复刷 OAuth） */
let inFlightRefresh = null

/** 创建标记为鉴权失败的错误（允许触发降级到 Cookie） */
export function createAuthError(message, cause) {
  const err = new Error(message, cause ? { cause } : undefined)
  err.authError = true
  return err
}

/** 创建标记为网络/服务异常的错误（不得误判为 Token 失效） */
export function createNetworkError(message, cause) {
  const err = new Error(message, cause ? { cause } : undefined)
  err.networkError = true
  return err
}

/** 判断错误是否属于鉴权/凭证失效 */
export function isAuthError(err) {
  return Boolean(err && err.authError === true)
}

/** 重置内存中的 Token 缓存（用于测试或手动重置） */
export function resetTokenCache() {
  tokenCache = null
  inFlightRefresh = null
}

/** 生成 Pixiv OAuth 请求所需的签名头（X-Client-Time / X-Client-Hash） */
export function buildAuthHeaders(now = new Date()) {
  const clientTime = now.toISOString().replace(/\.\d{3}Z$/, '+00:00')
  const clientHash = createHash('md5')
    .update(`${clientTime}${HASH_SECRET}`)
    .digest('hex')

  return {
    'User-Agent': APP_USER_AGENT,
    'App-OS': 'android',
    'App-OS-Version': '11',
    'X-Client-Time': clientTime,
    'X-Client-Hash': clientHash,
    'Content-Type': 'application/x-www-form-urlencoded',
  }
}

/** 生成 Pixiv App API 请求头 */
export function buildAppApiHeaders(accessToken) {
  return {
    'User-Agent': APP_USER_AGENT,
    'App-OS': 'android',
    'App-OS-Version': '11',
    'Accept-Language': 'zh-CN',
    Authorization: `Bearer ${accessToken}`,
  }
}

/**
 * 生成一次 PKCE 登录会话参数与官方登录地址
 */
export function createPkceLoginSession() {
  const codeVerifier = randomBytes(32).toString('base64url')
  const codeChallenge = createHash('sha256')
    .update(codeVerifier)
    .digest('base64url')

  const params = new URLSearchParams({
    code_challenge: codeChallenge,
    code_challenge_method: 'S256',
    client: 'pixiv-android',
  })

  return {
    codeVerifier,
    codeChallenge,
    loginUrl: `${LOGIN_URL}?${params.toString()}`,
  }
}

/**
 * 从用户粘贴的回调 URL（pixiv:// 或 https://...callback）或纯 code 中提取授权码
 */
export function extractAuthCode(input) {
  const trimmed = String(input || '').trim()
  if (!trimmed) {
    throw new Error('授权码（code）不能为空，请粘贴完整回调链接或 code 值')
  }

  if (trimmed.includes('://') || trimmed.includes('code=')) {
    try {
      const parsed = new URL(trimmed)
      const code = parsed.searchParams.get('code')
      if (code && code.trim()) {
        return code.trim()
      }
    } catch {
      // 某些截断的片段不是合法 URL，回退用正则提取
    }
    const match = trimmed.match(/(?:^|[?&#])code=([^&#\s]+)/)
    if (match && match[1]) {
      return decodeURIComponent(match[1]).trim()
    }
    throw new Error('未能从输入链接中解析出 code 参数，请确认复制了包含 code= 的完整地址')
  }

  if (/\s/.test(trimmed)) {
    throw new Error('授权码（code）包含空白字符，请检查是否复制有误')
  }

  return trimmed
}

/** 从 OAuth 失败响应中提取可读错误信息 */
function extractOAuthErrorMessage(data, status) {
  return (
    data?.errors?.system?.message ||
    data?.error_description ||
    data?.error ||
    data?.message ||
    `HTTP ${status}`
  )
}

/**
 * 底层执行 OAuth token 请求并分类错误
 */
async function postOAuthToken(params, fetchImpl = fetch) {
  const body = new URLSearchParams({
    client_id: CLIENT_ID,
    client_secret: CLIENT_SECRET,
    include_policy: 'true',
    ...params,
  }).toString()

  let response
  try {
    response = await fetchImpl(AUTH_TOKEN_URL, {
      method: 'POST',
      headers: buildAuthHeaders(),
      body,
    })
  } catch (err) {
    throw createNetworkError(
      `连接 Pixiv OAuth 接口失败（请检查网络或代理配置）：${err.message || err}`,
      err
    )
  }

  if (response.status === 429) {
    const err = new Error('Pixiv OAuth 请求被限流（HTTP 429），请稍后重试')
    err.status = 429
    throw err
  }

  if (response.status >= 500) {
    throw createNetworkError(`Pixiv OAuth 服务暂时异常（HTTP ${response.status}）`)
  }

  let data = null
  try {
    data = await response.json()
  } catch {
    data = null
  }

  if (
    response.status === 400 ||
    response.status === 401 ||
    response.status === 403 ||
    data?.has_error ||
    data?.error
  ) {
    const detail = extractOAuthErrorMessage(data, response.status)
    throw createAuthError(`Pixiv Refresh Token 鉴权失败：${detail}`)
  }

  if (!response.ok || !data?.access_token) {
    throw createNetworkError(
      `Pixiv OAuth 返回异常（HTTP ${response.status}，缺少 access_token）`
    )
  }

  return {
    accessToken: data.access_token,
    refreshToken: data.refresh_token || '',
    expiresIn: Number(data.expires_in || 3600),
    user: data.user,
  }
}

/**
 * 用授权码（code）和 PKCE codeVerifier 换取 access_token 与 refresh_token
 */
export async function exchangeCodeForToken(
  codeOrUrl,
  codeVerifier,
  { fetchImpl = fetch } = {}
) {
  const code = extractAuthCode(codeOrUrl)
  if (!codeVerifier) {
    throw new Error('缺少 PKCE code_verifier，请重新发起登录流程')
  }

  return postOAuthToken(
    {
      grant_type: 'authorization_code',
      code,
      code_verifier: codeVerifier,
      redirect_uri: REDIRECT_URI,
    },
    fetchImpl
  )
}

/**
 * 处理 Pixiv 刷新返回的轮换 refresh_token：
 * - 仅当由 .env.local 托管时持久化到磁盘（且磁盘只读时不中断运行）
 * - 来自外部环境变量部署时仅更新内存并打印提醒
 */
function persistRotatedRefreshToken(newRefreshToken) {
  const managedLocally = isRefreshTokenManagedByLocalEnv()
  if (managedLocally) {
    try {
      saveEnvConfig({ PIXIV_REFRESH_TOKEN: newRefreshToken })
      return
    } catch (err) {
      config.REFRESH_TOKEN = newRefreshToken
      process.env.PIXIV_REFRESH_TOKEN = newRefreshToken
      console.warn(
        `[鉴权] Pixiv 返回了新的 Refresh Token，但写回 .env.local 失败（已在内存中生效）：${err.message}`
      )
      return
    }
  }

  config.REFRESH_TOKEN = newRefreshToken
  process.env.PIXIV_REFRESH_TOKEN = newRefreshToken
  console.warn(
    '[鉴权] Pixiv 返回了新的 Refresh Token；当前由外部环境变量提供，已仅在内存中更新，未创建 .env.local，请按需同步更新外部环境变量。'
  )
}

/**
 * 获取有效的 App API access_token（自动缓存、60 秒提前续期、并发刷新去重）
 */
export async function getAccessToken({
  forceRefresh = false,
  fetchImpl = fetch,
} = {}) {
  if (!hasRefreshToken()) {
    throw createAuthError('未配置有效的 PIXIV_REFRESH_TOKEN')
  }

  const currentRefreshToken = config.REFRESH_TOKEN

  if (
    !forceRefresh &&
    tokenCache &&
    tokenCache.sourceRefreshToken === currentRefreshToken &&
    Date.now() < tokenCache.expiresAt - TOKEN_REFRESH_LEAD_MS
  ) {
    return tokenCache.accessToken
  }

  if (
    inFlightRefresh &&
    inFlightRefresh.sourceRefreshToken === currentRefreshToken &&
    (!forceRefresh || inFlightRefresh.forceRefresh)
  ) {
    return inFlightRefresh.promise
  }

  const refreshPromise = (async () => {
    const result = await postOAuthToken(
      {
        grant_type: 'refresh_token',
        refresh_token: currentRefreshToken,
      },
      fetchImpl
    )

    let effectiveRefreshToken = currentRefreshToken
    if (result.refreshToken && result.refreshToken !== currentRefreshToken) {
      persistRotatedRefreshToken(result.refreshToken)
      effectiveRefreshToken = result.refreshToken
    }

    tokenCache = {
      accessToken: result.accessToken,
      expiresAt: Date.now() + result.expiresIn * 1000,
      sourceRefreshToken: effectiveRefreshToken,
      user: result.user,
    }

    return result.accessToken
  })()

  inFlightRefresh = {
    sourceRefreshToken: currentRefreshToken,
    forceRefresh,
    promise: refreshPromise,
  }

  try {
    return await refreshPromise
  } finally {
    if (inFlightRefresh && inFlightRefresh.promise === refreshPromise) {
      inFlightRefresh = null
    }
  }
}

/**
 * 解析当前可用的鉴权模式：
 * 1. 优先尝试 PIXIV_REFRESH_TOKEN（App API）
 * 2. 若仅因鉴权失败（authError）且已配置有效 Cookie，自动降级为 Cookie 网页通道
 * 3. 网络/代理异常或 429 限流直接抛出，避免掩盖真实网络故障
 */
export async function resolveAuthMode({ fetchImpl = fetch } = {}) {
  if (hasRefreshToken()) {
    try {
      const accessToken = await getAccessToken({ fetchImpl })
      return { mode: 'app', accessToken }
    } catch (err) {
      if (isAuthError(err)) {
        if (hasCookie()) {
          console.warn(
            `[鉴权降级] ${err.message}，将自动降级为 Cookie 网页接口继续执行。`
          )
          return { mode: 'cookie', fallbackReason: err.message }
        }
        throw new Error(
          `${err.message}；且未配置备用的 PIXIV_COOKIE。请运行 \`npm run login\` 重新获取 Refresh Token，或运行 \`npm run setup\` / \`npm run web-setup\` 配置凭证。`
        )
      }
      throw err
    }
  }

  if (hasCookie()) {
    return { mode: 'cookie' }
  }

  throw new Error(
    '未配置有效的登录凭证：请至少配置 PIXIV_REFRESH_TOKEN（推荐）或 PIXIV_COOKIE。'
  )
}

/**
 * 独立检测 Refresh Token 与 Cookie 的可用状态（供 CLI check 与网页测试按钮使用）
 */
export async function checkAuthStatus({ fetchImpl = fetch } = {}) {
  const status = {
    refreshToken: { configured: hasRefreshToken(), ok: false },
    cookie: { configured: hasCookie(), ok: false },
  }

  if (status.refreshToken.configured) {
    try {
      await getAccessToken({ forceRefresh: true, fetchImpl })
      status.refreshToken.ok = true
      if (tokenCache?.user?.name || tokenCache?.user?.id) {
        const name = tokenCache.user.name || tokenCache.user.account || ''
        const id = tokenCache.user.id ? `ID: ${tokenCache.user.id}` : ''
        status.refreshToken.user = [name, id].filter(Boolean).join(' ')
      }
    } catch (err) {
      status.refreshToken.ok = false
      status.refreshToken.error = err.message || String(err)
    }
  }

  if (status.cookie.configured) {
    try {
      const response = await fetchImpl('https://www.pixiv.net/ajax/user/extra', {
        headers: buildHeaders('api'),
      })
      if (response.status === 401 || response.status === 403) {
        status.cookie.ok = false
        status.cookie.error = `Cookie 无效或已过期（HTTP ${response.status}）`
      } else if (!response.ok) {
        status.cookie.ok = false
        status.cookie.error = `请求失败（HTTP ${response.status}）`
      } else {
        const data = await response.json()
        if (data && data.error === false && data.body) {
          status.cookie.ok = true
        } else {
          status.cookie.ok = false
          status.cookie.error = data?.message || 'Cookie 无效或未登录'
        }
      }
    } catch (err) {
      status.cookie.ok = false
      status.cookie.error = `网络或代理异常：${err.message || err}`
    }
  }

  return status
}
