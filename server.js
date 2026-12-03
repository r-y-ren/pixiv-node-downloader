/**
 * server.js —— Web API 服务（支持异步下载任务 + 安全受保护的 /setup 网页配置页）
 * ------------------------------------------------------------------
 * 接口一览：
 * - POST /download { artistId }   触发后台下载任务，立即返回 taskId
 * - GET  /status/:taskId          查询任务进度与完成后的 authMode / 统计结果
 * - GET  /setup                   手机/局域网友好的凭证配置页（仅限 3 项安全字段）
 * - GET  /setup/status            读取当前脱敏配置状态
 * - POST /setup                   热更新 PIXIV_REFRESH_TOKEN / PIXIV_COOKIE / PIXIV_PROXY
 * - POST /auth/test               测试当前两种凭证的可用性
 */

import { createServer } from 'node:http'
import { randomUUID } from 'node:crypto'
import { pathToFileURL } from 'node:url'
import { init } from './main.js'
import { createWebSetupHandler, safeEqualString } from './web-setup.js'

/** 内存中的任务状态表：taskId -> { status, artistId, total, done, failed, authMode, error } */
const tasks = new Map()

const DEFAULT_PORT = Number(process.env.PORT || 3000)

function sendJson(res, statusCode, payload) {
  const body = JSON.stringify(payload)
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
  })
  res.end(body)
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let raw = ''
    req.on('data', (chunk) => (raw += chunk))
    req.on('end', () => resolve(raw))
    req.on('error', reject)
  })
}

function isAuthorized(req, apiToken) {
  if (!apiToken) return true
  const header = String(req.headers['authorization'] || '')
  if (!header.startsWith('Bearer ')) return false
  return safeEqualString(header.slice(7), apiToken)
}

/** POST /download { artistId } —— 触发下载任务，立即返回 taskId，不等待下载完成 */
async function handleDownload(req, res, { apiToken, fetchImpl }) {
  if (!isAuthorized(req, apiToken)) {
    return sendJson(res, 401, {
      error: '未授权，请携带正确的 Authorization: Bearer <API_TOKEN>',
    })
  }

  let body
  try {
    body = JSON.parse((await readBody(req)) || '{}')
  } catch {
    return sendJson(res, 400, { error: '请求体不是合法的 JSON' })
  }

  const artistId = body.artistId
  if (!artistId) {
    return sendJson(res, 400, { error: '缺少参数 artistId' })
  }

  const taskId = randomUUID()
  tasks.set(taskId, {
    status: 'queued',
    artistId,
    total: 0,
    done: 0,
    failed: 0,
  })

  runTaskInBackground(taskId, artistId, { fetchImpl })

  sendJson(res, 202, {
    taskId,
    status: 'queued',
    message: '任务已创建，正在后台下载',
  })
}

/** 实际执行下载并持续更新任务状态，供 /status/:taskId 查询 */
async function runTaskInBackground(taskId, artistId, { fetchImpl } = {}) {
  const task = tasks.get(taskId)
  task.status = 'running'

  try {
    const result = await init(artistId, {
      fetchImpl,
      onProgress: ({ total, done }) => {
        task.total = total
        task.done = done
      },
    })
    task.status = 'done'
    task.success = result.success
    task.failed = result.failed
    task.failedIds = result.failedIds
    task.authMode = result.authMode
  } catch (err) {
    task.status = 'error'
    task.error = err.message
  }
}

/** GET /status/:taskId —— 查询任务当前进度 */
function handleStatus(req, res, taskId) {
  const task = tasks.get(taskId)
  if (!task) {
    return sendJson(res, 404, { error: '任务不存在' })
  }
  sendJson(res, 200, { taskId, ...task })
}

/**
 * 创建并启动 HTTP 服务，返回 server 实例。
 * @param {number} [port]
 * @param {{ apiToken?: string, envFilePath?: string, fetchImpl?: typeof fetch }} [options]
 */
export function startServer(port = Number(process.env.PORT || DEFAULT_PORT), options = {}) {
  const resolvedApiToken =
    options.apiToken !== undefined
      ? String(options.apiToken)
      : String(process.env.API_TOKEN || '')
  const { envFilePath, fetchImpl } = options

  const webSetupHandler = createWebSetupHandler({
    mode: 'server',
    getApiToken: () => resolvedApiToken,
    envFilePath,
    fetchImpl,
  })

  const server = createServer(async (req, res) => {
    try {
      const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`)

      if (await webSetupHandler(req, res, url)) {
        return
      }

      if (req.method === 'POST' && url.pathname === '/download') {
        return await handleDownload(req, res, {
          apiToken: resolvedApiToken,
          fetchImpl,
        })
      }

      const statusMatch = url.pathname.match(/^\/status\/([^/]+)$/)
      if (req.method === 'GET' && statusMatch) {
        return handleStatus(req, res, statusMatch[1])
      }

      sendJson(res, 404, {
        error: '接口不存在，请使用 POST /download、GET /status/:taskId 或 GET /setup',
      })
    } catch (err) {
      console.error('[服务异常]', err)
      sendJson(res, 500, { error: '服务器内部错误' })
    }
  })

  server.listen(port, () => {
    const boundPort = server.address()?.port ?? port
    console.log(`[启动] Pixiv 下载 API 服务已监听 http://localhost:${boundPort}`)
    console.log(
      `网页凭证配置：http://127.0.0.1:${boundPort}/setup${
        resolvedApiToken ? '（需要输入 API_TOKEN）' : '（未设置 API_TOKEN，仅允许本机访问）'
      }`
    )
    console.log(
      `下载示例：curl -X POST http://localhost:${boundPort}/download -H "Content-Type: application/json" -d "{\\"artistId\\":\\"123456\\"}"`
    )
  })

  return server
}

const isDirectRun =
  process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href
if (isDirectRun) {
  startServer()
}
