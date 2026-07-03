/**
 * server.js —— 服务化/API化示例（对应 Task 4 的第二小问）
 * ------------------------------------------------------------------
 * 目标：把 main.js 的 init() 包装成一个 Web 接口，实现「立即返回响应 + 后台异步下载」，
 * 这样手机通过快捷指令（Shortcuts）调用时不需要一直等待下载完成，
 * 而是拿到一个 taskId，之后随时可以轮询下载进度。
 *
 * 这里用 Node 内置的 http 模块实现，零依赖，直接 `node server.js` 即可运行。
 * 如果你更喜欢 Express / Hono，思路完全一样：
 *   - POST /download 里不要 `await init(...)`，而是「触发但不等待」，立刻 return
 *   - 用一个 Map（内存）或 Redis/SQLite（生产环境，进程重启不丢数据）记录任务状态
 *   - 单独提供一个 GET /status/:taskId 给客户端轮询
 *
 * 生产环境建议的进一步改造：
 *   - 用 SQLite/Redis 替换内存 Map，避免进程重启后任务状态丢失
 *   - 加一个简单的鉴权（如固定 Token），避免公网上的接口被任意触发下载
 *   - 用 pm2 / systemd 守护进程，保证服务长期在线
 */

import { createServer } from 'node:http'
import { randomUUID } from 'node:crypto'
import { pathToFileURL } from 'node:url'
import { init } from './main.js'

/** 内存中的任务状态表：taskId -> { status, artistId, total, done, failed, error } */
const tasks = new Map()

const PORT = Number(process.env.PORT || 3000)
/** 简单鉴权 Token，通过环境变量 API_TOKEN 设置；留空则不校验（仅建议在纯本地/内网使用） */
const API_TOKEN = process.env.API_TOKEN || ''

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

function isAuthorized(req) {
  if (!API_TOKEN) return true
  return req.headers['authorization'] === `Bearer ${API_TOKEN}`
}

/** POST /download { artistId } —— 触发下载任务，立即返回 taskId，不等待下载完成 */
async function handleDownload(req, res) {
  if (!isAuthorized(req)) {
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

  // 关键点：这里不加 await！让 init() 在后台异步执行，
  // 当前请求在下面立刻 sendJson 返回，不会被下载耗时阻塞。
  runTaskInBackground(taskId, artistId)

  sendJson(res, 202, {
    taskId,
    status: 'queued',
    message: '任务已创建，正在后台下载',
  })
}

/** 实际执行下载并持续更新任务状态，供 /status/:taskId 查询 */
async function runTaskInBackground(taskId, artistId) {
  const task = tasks.get(taskId)
  task.status = 'running'

  try {
    const result = await init(artistId, {
      onProgress: ({ total, done }) => {
        task.total = total
        task.done = done
      },
    })
    task.status = 'done'
    task.success = result.success
    task.failed = result.failed
    task.failedIds = result.failedIds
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
 * 提取成函数是为了让 app.js 的统一菜单可以直接调用它，而不是像原来那样在模块顶层
 * 无条件执行 `server.listen(...)`（那样只要 import 这个文件就会自动启动监听，
 * 不适合被其他入口按需复用）。
 */
export function startServer(port = PORT) {
  const server = createServer(async (req, res) => {
    try {
      const url = new URL(req.url, `http://${req.headers.host}`)

      if (req.method === 'POST' && url.pathname === '/download') {
        return await handleDownload(req, res)
      }

      const statusMatch = url.pathname.match(/^\/status\/([^/]+)$/)
      if (req.method === 'GET' && statusMatch) {
        return handleStatus(req, res, statusMatch[1])
      }

      sendJson(res, 404, {
        error: '接口不存在，请使用 POST /download 或 GET /status/:taskId',
      })
    } catch (err) {
      console.error('[服务异常]', err)
      sendJson(res, 500, { error: '服务器内部错误' })
    }
  })

  server.listen(port, () => {
    console.log(`[启动] Pixiv 下载 API 服务已监听 http://localhost:${port}`)
    console.log(
      `示例：curl -X POST http://localhost:${port}/download -H "Content-Type: application/json" -d "{\\"artistId\\":\\"123456\\"}"`
    )
  })

  return server
}

/**
 * CLI 入口：仅当本文件被直接运行时才自动启动服务（`node server.js` / `npm run server`），
 * 被 app.js 等其他模块 import 时不会自动触发，避免重复监听端口。
 */
const isDirectRun =
  process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href
if (isDirectRun) {
  startServer()
}
