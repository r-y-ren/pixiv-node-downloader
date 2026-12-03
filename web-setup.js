/**
 * web-setup.js —— 手机/局域网网页配置页与鉴权接口（零外部依赖）
 * ------------------------------------------------------------------
 * 解决 Termux 终端粘贴超长 Cookie 被截断或夹带脏字符的问题：
 * - 在手机浏览器或同 Wi-Fi 电脑浏览器打开配置页直接粘贴并保存，实时热更新内存配置。
 * - 严格字段白名单：仅允许读写 PIXIV_REFRESH_TOKEN、PIXIV_COOKIE、PIXIV_PROXY，
 *   不通过 HTTP 暴露 OUTPUT_DIR / API_TOKEN / PORT 等高危字段。
 * - 严格访问保护：
 *   - 临时配置模式（mode: 'pin'）：强制校验一次性 8 位随机 PIN。
 *   - 常驻服务模式（mode: 'server'）：
 *     - 配置了 API_TOKEN 时，GET /setup 仅返回不含状态的静态表单壳，
 *       GET /setup/status、POST /setup、POST /auth/test 均强制校验 Bearer Token。
 *     - 未配置 API_TOKEN 时，上述路由严格限制仅本机回环地址（127.0.0.1 / ::1）可访问。
 */

import { createServer } from 'node:http'
import { randomBytes, timingSafeEqual } from 'node:crypto'
import os from 'node:os'

import {
  config,
  hasRefreshToken,
  hasCookie,
  normalizeCookie,
  normalizeRefreshToken,
  saveEnvConfig,
} from './config.js'
import { checkAuthStatus } from './auth.js'

export const ALLOWED_WEB_SETUP_KEYS = [
  'PIXIV_REFRESH_TOKEN',
  'PIXIV_COOKIE',
  'PIXIV_PROXY',
]

const MAX_BODY_BYTES = 128 * 1024

function maskValue(value) {
  if (!value) return ''
  if (value.length <= 16) return '******'
  return `${value.slice(0, 8)}...${value.slice(-6)}`
}

/** 常量时间字符串比对，避免时序侧信道 */
export function safeEqualString(a, b) {
  const bufA = Buffer.from(String(a || ''), 'utf-8')
  const bufB = Buffer.from(String(b || ''), 'utf-8')
  if (bufA.length === 0 || bufA.length !== bufB.length) {
    return false
  }
  return timingSafeEqual(bufA, bufB)
}

/** 判断请求远端地址是否为本机回环地址 */
export function isLoopbackAddress(remoteAddress) {
  const addr = String(remoteAddress || '').trim()
  return addr === '127.0.0.1' || addr === '::1' || addr === '::ffff:127.0.0.1'
}

/** 获取本机可用于局域网访问的 IPv4 地址列表（优先私网网段） */
export function getLanIpv4Addresses() {
  const nets = os.networkInterfaces()
  const privateIps = []
  const otherIps = []

  for (const entries of Object.values(nets)) {
    if (!Array.isArray(entries)) continue
    for (const info of entries) {
      if (!info || info.internal || info.family !== 'IPv4') continue
      const addr = info.address
      if (
        addr.startsWith('192.168.') ||
        addr.startsWith('10.') ||
        /^172\.(1[6-9]|2\d|3[0-1])\./.test(addr)
      ) {
        privateIps.push(addr)
      } else {
        otherIps.push(addr)
      }
    }
  }

  return [...privateIps, ...otherIps]
}

function sendJson(res, statusCode, payload) {
  const body = JSON.stringify(payload)
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store',
  })
  res.end(body)
}

function sendHtml(res, statusCode, html) {
  res.writeHead(statusCode, {
    'Content-Type': 'text/html; charset=utf-8',
    'Content-Length': Buffer.byteLength(html),
    'Cache-Control': 'no-store',
  })
  res.end(html)
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let total = 0
    const chunks = []
    req.on('data', (chunk) => {
      total += chunk.length
      if (total > MAX_BODY_BYTES) {
        const err = new Error('请求体过大')
        err.statusCode = 413
        reject(err)
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf-8').trim()
      if (!raw) return resolve({})
      try {
        const parsed = JSON.parse(raw)
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          const err = new Error('请求体必须是 JSON 对象')
          err.statusCode = 400
          return reject(err)
        }
        resolve(parsed)
      } catch {
        const err = new Error('请求体不是合法的 JSON')
        err.statusCode = 400
        reject(err)
      }
    })
    req.on('error', reject)
  })
}

function getMaskedSummary() {
  return {
    refreshTokenConfigured: hasRefreshToken(),
    refreshTokenMasked: maskValue(config.REFRESH_TOKEN),
    cookieConfigured: hasCookie(),
    cookieMasked: maskValue(config.COOKIE),
    proxy: config.PROXY || '',
  }
}

function validateProxyUrl(proxy) {
  if (!proxy) return ''
  let parsed
  try {
    parsed = new URL(proxy)
  } catch {
    throw new Error('代理地址格式不合法，示例：http://127.0.0.1:7890')
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('代理地址仅支持 http:// 或 https:// 协议')
  }
  return proxy
}

function escapeHtml(str) {
  return String(str || '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
}

/** 渲染零依赖、适配手机竖屏的配置 HTML 单页 */
function renderSetupHtml({ mode, requireApiToken, initialSummary }) {
  const stateJson = initialSummary
    ? JSON.stringify(initialSummary).replaceAll('<', '\\u003c')
    : 'null'

  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>Pixiv 下载器 · 凭证配置</title>
<style>
  :root { color-scheme: light dark; }
  body { font-family: system-ui, -apple-system, sans-serif; max-width: 640px; margin: 0 auto; padding: 16px; line-height: 1.5; }
  h1 { font-size: 1.35rem; margin-bottom: 4px; }
  .hint { font-size: 0.88rem; opacity: 0.8; margin-top: 0; }
  .card { border: 1px solid rgba(128,128,128,0.3); border-radius: 10px; padding: 14px; margin: 14px 0; }
  label { display: block; font-weight: 600; margin-bottom: 6px; }
  input[type="text"], input[type="password"], textarea {
    width: 100%; box-sizing: border-box; padding: 10px; border-radius: 8px;
    border: 1px solid rgba(128,128,128,0.45); font-family: ui-monospace, monospace; font-size: 0.9rem;
  }
  textarea { min-height: 84px; resize: vertical; }
  .row { display: flex; align-items: center; gap: 8px; margin-top: 8px; font-size: 0.88rem; }
  .status-badge { font-size: 0.85rem; opacity: 0.85; margin-bottom: 6px; }
  .actions { display: flex; gap: 10px; flex-wrap: wrap; margin-top: 16px; }
  button {
    flex: 1; min-width: 140px; padding: 11px 16px; border: none; border-radius: 8px;
    font-size: 0.95rem; font-weight: 600; cursor: pointer; background: #0096fa; color: #fff;
  }
  button.secondary { background: #4b5563; }
  pre { white-space: pre-wrap; word-break: break-word; padding: 12px; border-radius: 8px;
    background: rgba(128,128,128,0.12); font-size: 0.88rem; }
</style>
</head>
<body>
  <h1>Pixiv 下载器 · 凭证配置</h1>
  <p class="hint">优先使用 Refresh Token（App API），不可用时自动降级到 Cookie（网页接口）。留空提交表示保留现有值。</p>

  ${
    requireApiToken
      ? `<div class="card">
    <label for="apiToken">鉴权 Token（API_TOKEN）</label>
    <input id="apiToken" type="password" placeholder="请输入服务端设置的 API_TOKEN" autocomplete="off" />
    <div class="actions"><button type="button" class="secondary" id="loadBtn">加载当前配置状态</button></div>
  </div>`
      : ''
  }

  <form id="setupForm">
    <div class="card">
      <label for="refreshToken">Refresh Token（推荐，长期有效）</label>
      <div class="status-badge" id="rtStatus">${
        initialSummary
          ? escapeHtml(
              initialSummary.refreshTokenConfigured
                ? `当前已配置：${initialSummary.refreshTokenMasked}`
                : '当前未配置'
            )
          : '验证 API_TOKEN 后可加载状态'
      }</div>
      <input id="refreshToken" type="text" placeholder="粘贴 40 位左右 Refresh Token（留空保留）" autocomplete="off" />
      <label class="row"><input type="checkbox" id="clearRefreshToken" /> 清空现有 Refresh Token</label>
    </div>

    <div class="card">
      <label for="cookie">Cookie 或仅 PHPSESSID（自动降级备用）</label>
      <div class="status-badge" id="cookieStatus">${
        initialSummary
          ? escapeHtml(
              initialSummary.cookieConfigured
                ? `当前已配置：${initialSummary.cookieMasked}`
                : '当前未配置'
            )
          : '验证 API_TOKEN 后可加载状态'
      }</div>
      <textarea id="cookie" placeholder="粘贴完整 Cookie 或直接粘贴 PHPSESSID 值（留空保留）"></textarea>
      <label class="row"><input type="checkbox" id="clearCookie" /> 清空现有 Cookie</label>
    </div>

    <div class="card">
      <label for="proxy">HTTP/HTTPS 代理地址（可选）</label>
      <div class="status-badge" id="proxyStatus">${
        initialSummary
          ? escapeHtml(initialSummary.proxy ? `当前：${initialSummary.proxy}` : '当前：直连（不使用代理）')
          : '验证 API_TOKEN 后可加载状态'
      }</div>
      <input id="proxy" type="text" placeholder="例如 http://127.0.0.1:7890（留空保留）" value="" autocomplete="off" />
      <label class="row"><input type="checkbox" id="clearProxy" /> 清空代理（切换为直连）</label>
    </div>

    <div class="actions">
      <button type="submit">保存配置并立即生效</button>
      <button type="button" class="secondary" id="testBtn">测试当前凭证状态</button>
    </div>
  </form>

  <pre id="output">等待操作...</pre>

<script>
const MODE = ${JSON.stringify(mode)};
const REQUIRE_API_TOKEN = ${JSON.stringify(requireApiToken)};
const INITIAL_SUMMARY = ${stateJson};
const queryPin = new URLSearchParams(location.search).get('pin') || '';
const output = document.getElementById('output');

function buildHeaders() {
  const headers = { 'Content-Type': 'application/json' };
  if (MODE === 'pin' && queryPin) headers['X-Setup-Pin'] = queryPin;
  if (REQUIRE_API_TOKEN) {
    const token = (document.getElementById('apiToken')?.value || '').trim();
    if (token) headers['Authorization'] = 'Bearer ' + token;
  }
  return headers;
}

function withPin(path) {
  return MODE === 'pin' && queryPin ? path + '?pin=' + encodeURIComponent(queryPin) : path;
}

function renderSummary(s) {
  if (!s) return;
  document.getElementById('rtStatus').textContent = s.refreshTokenConfigured
    ? '当前已配置：' + s.refreshTokenMasked : '当前未配置';
  document.getElementById('cookieStatus').textContent = s.cookieConfigured
    ? '当前已配置：' + s.cookieMasked : '当前未配置';
  document.getElementById('proxyStatus').textContent = s.proxy
    ? '当前：' + s.proxy : '当前：直连（不使用代理）';
}
renderSummary(INITIAL_SUMMARY);

document.getElementById('loadBtn')?.addEventListener('click', async () => {
  output.textContent = '正在加载状态...';
  const res = await fetch('/setup/status', { headers: buildHeaders() });
  const data = await res.json();
  if (!res.ok) { output.textContent = '错误：' + (data.error || res.status); return; }
  renderSummary(data);
  output.textContent = '已加载最新配置状态。';
});

document.getElementById('setupForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  output.textContent = '正在保存...';
  const payload = {
    PIXIV_REFRESH_TOKEN: document.getElementById('refreshToken').value,
    PIXIV_COOKIE: document.getElementById('cookie').value,
    PIXIV_PROXY: document.getElementById('proxy').value,
    clearRefreshToken: document.getElementById('clearRefreshToken').checked,
    clearCookie: document.getElementById('clearCookie').checked,
    clearProxy: document.getElementById('clearProxy').checked,
  };
  const res = await fetch(withPin('/setup'), {
    method: 'POST',
    headers: buildHeaders(),
    body: JSON.stringify(payload),
  });
  const data = await res.json();
  if (!res.ok) { output.textContent = '保存失败：' + (data.error || res.status); return; }
  renderSummary(data.summary);
  document.getElementById('refreshToken').value = '';
  document.getElementById('cookie').value = '';
  document.getElementById('proxy').value = '';
  document.getElementById('clearRefreshToken').checked = false;
  document.getElementById('clearCookie').checked = false;
  document.getElementById('clearProxy').checked = false;
  output.textContent = '✅ 保存成功并已立即生效！\\n' + JSON.stringify(data.summary, null, 2);
});

document.getElementById('testBtn').addEventListener('click', async () => {
  output.textContent = '正在测试凭证可用性...';
  const res = await fetch(withPin('/auth/test'), { method: 'POST', headers: buildHeaders() });
  const data = await res.json();
  if (!res.ok) { output.textContent = '测试失败：' + (data.error || res.status); return; }
  output.textContent = JSON.stringify(data, null, 2);
});
</script>
</body>
</html>`
}

/**
 * 创建 /setup、/setup/status、/auth/test 路由处理器
 * 返回 Promise<boolean>（true 表示该路由已被处理）
 */
export function createWebSetupHandler({
  mode = 'server',
  pin = '',
  getApiToken = () => process.env.API_TOKEN || '',
  envFilePath,
  fetchImpl = fetch,
  onSaved,
} = {}) {
  function checkPin(req, url) {
    const provided =
      url.searchParams.get('pin') || req.headers['x-setup-pin'] || ''
    return safeEqualString(provided, pin)
  }

  function checkBearerToken(req, expectedToken) {
    const header = String(req.headers['authorization'] || '')
    if (!header.startsWith('Bearer ')) return false
    return safeEqualString(header.slice(7), expectedToken)
  }

  return async function handleWebSetup(req, res, url) {
    const pathname = url.pathname
    const isSetupRoute =
      pathname === '/setup' ||
      pathname === '/setup/status' ||
      pathname === '/auth/test' ||
      (mode === 'pin' && pathname === '/')

    if (!isSetupRoute) {
      return false
    }

    // 1. 鉴权门禁
    if (mode === 'pin') {
      if (!checkPin(req, url)) {
        sendJson(res, 403, {
          error: 'PIN 校验失败，请使用终端中打印的完整带 pin 链接访问',
        })
        return true
      }
    } else {
      const apiToken = String(getApiToken?.() || '').trim()
      if (apiToken) {
        // 有 API_TOKEN 时：仅 GET /setup 返回静态表单壳（不含任何配置状态），其余一律校验 Bearer Token
        if (!(req.method === 'GET' && pathname === '/setup')) {
          if (!checkBearerToken(req, apiToken)) {
            sendJson(res, 401, {
              error: '未授权，请携带正确的 Authorization: Bearer <API_TOKEN>',
            })
            return true
          }
        }
      } else {
        // 无 API_TOKEN 时：所有配置接口严格限制仅本机回环地址访问
        if (!isLoopbackAddress(req.socket?.remoteAddress)) {
          sendJson(res, 403, {
            error:
              '未设置 API_TOKEN 时，/setup 与 /auth/test 仅允许本机（127.0.0.1 / ::1）访问',
          })
          return true
        }
      }
    }

    // 2. GET / 或 GET /setup —— 返回 HTML 表单页
    if (req.method === 'GET' && (pathname === '/setup' || pathname === '/')) {
      const apiToken =
        mode === 'server' ? String(getApiToken?.() || '').trim() : ''
      const requireApiToken = Boolean(apiToken)
      const html = renderSetupHtml({
        mode,
        requireApiToken,
        initialSummary: requireApiToken ? null : getMaskedSummary(),
      })
      sendHtml(res, 200, html)
      return true
    }

    // 3. GET /setup/status —— 返回脱敏后的当前状态
    if (req.method === 'GET' && pathname === '/setup/status') {
      sendJson(res, 200, getMaskedSummary())
      return true
    }

    // 4. POST /setup —— 仅按白名单校验并保存 3 项字段
    if (req.method === 'POST' && pathname === '/setup') {
      let body
      try {
        body = await readJsonBody(req)
      } catch (err) {
        sendJson(res, err.statusCode || 400, { error: err.message })
        return true
      }

      const updates = {}
      try {
        if (body.clearRefreshToken === true) {
          updates.PIXIV_REFRESH_TOKEN = ''
        } else if (
          typeof body.PIXIV_REFRESH_TOKEN === 'string' &&
          body.PIXIV_REFRESH_TOKEN.trim() !== ''
        ) {
          updates.PIXIV_REFRESH_TOKEN = normalizeRefreshToken(
            body.PIXIV_REFRESH_TOKEN
          )
        }

        if (body.clearCookie === true) {
          updates.PIXIV_COOKIE = ''
        } else if (
          typeof body.PIXIV_COOKIE === 'string' &&
          body.PIXIV_COOKIE.trim() !== ''
        ) {
          updates.PIXIV_COOKIE = normalizeCookie(body.PIXIV_COOKIE)
        }

        if (body.clearProxy === true) {
          updates.PIXIV_PROXY = ''
        } else if (
          typeof body.PIXIV_PROXY === 'string' &&
          body.PIXIV_PROXY.trim() !== ''
        ) {
          updates.PIXIV_PROXY = validateProxyUrl(body.PIXIV_PROXY.trim())
        }
      } catch (err) {
        sendJson(res, 400, { error: err.message })
        return true
      }

      // 显式按白名单过滤，任何 PIXIV_OUTPUT_DIR / API_TOKEN / PORT 均被彻底忽略
      const sanitizedUpdates = {}
      for (const key of ALLOWED_WEB_SETUP_KEYS) {
        if (Object.prototype.hasOwnProperty.call(updates, key)) {
          sanitizedUpdates[key] = updates[key]
        }
      }

      const { overwrittenExternalKeys } = saveEnvConfig(sanitizedUpdates, {
        envFilePath,
      })
      onSaved?.(sanitizedUpdates)

      sendJson(res, 200, {
        ok: true,
        updatedKeys: Object.keys(sanitizedUpdates),
        overwrittenExternalKeys,
        summary: getMaskedSummary(),
      })
      return true
    }

    // 5. POST /auth/test —— 检测当前 Refresh Token 与 Cookie 状态
    if (req.method === 'POST' && pathname === '/auth/test') {
      const status = await checkAuthStatus({ fetchImpl })
      sendJson(res, 200, status)
      return true
    }

    sendJson(res, 405, { error: '不支持的请求方法' })
    return true
  }
}

/**
 * 启动独立临时网页配置服务（带一次性 8 位随机 PIN，供本机手机浏览器或局域网电脑推送凭证）
 */
export async function startWebSetupServer({
  port = Number(process.env.PORT || 3000),
  host = '0.0.0.0',
  envFilePath,
  fetchImpl = fetch,
  onSaved,
} = {}) {
  const pin = randomBytes(4).toString('hex')
  const handler = createWebSetupHandler({
    mode: 'pin',
    pin,
    envFilePath,
    fetchImpl,
    onSaved,
  })

  const server = createServer(async (req, res) => {
    try {
      const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`)
      const handled = await handler(req, res, url)
      if (!handled) {
        sendJson(res, 404, { error: '请使用带 pin 的 /setup 链接访问配置页' })
      }
    } catch (err) {
      console.error('[网页配置服务异常]', err)
      sendJson(res, 500, { error: '服务器内部错误' })
    }
  })

  const listenOn = (targetPort) =>
    new Promise((resolve, reject) => {
      const onError = (err) => {
        server.off('listening', onListening)
        reject(err)
      }
      const onListening = () => {
        server.off('error', onError)
        resolve(server.address().port)
      }
      server.once('error', onError)
      server.once('listening', onListening)
      server.listen(targetPort, host)
    })

  let actualPort
  try {
    actualPort = await listenOn(port)
  } catch (err) {
    if (err.code === 'EADDRINUSE' && port !== 0) {
      actualPort = await listenOn(0)
    } else {
      throw err
    }
  }

  const urls = [`http://127.0.0.1:${actualPort}/setup?pin=${pin}`]
  if (host === '0.0.0.0') {
    for (const ip of getLanIpv4Addresses()) {
      urls.push(`http://${ip}:${actualPort}/setup?pin=${pin}`)
    }
  }

  return {
    server,
    port: actualPort,
    pin,
    urls,
    close() {
      return new Promise((resolve) => server.close(() => resolve()))
    },
  }
}
