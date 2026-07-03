/**
 * main.js —— 核心业务逻辑主入口
 * ------------------------------------------------------------------
 * 本文件把 PixivBatchDownloader 浏览器插件里最核心的三段逻辑移植到了 Node.js：
 *
 * 1. 抓取画师作品列表     —— 对应原插件 src/ts/API.ts 的 `getUserWorksByType()`
 *    GET https://www.pixiv.net/ajax/user/{UID}/profile/all
 *
 * 2. 解析单图/多图原图地址 —— 对应原插件 src/ts/store/SaveArtworkData.ts 里对
 *    `body.urls.original` 的处理，多图作品通过把 URL 里的 `_p0` 替换成 `_p1`、`_p2`...
 *    得到其余每一页的地址（原插件在 ImageViewer.ts / CopyWorkInfo.ts 等多处使用了同样的技巧）
 *    GET https://www.pixiv.net/ajax/illust/{ID}
 *
 * 3. 解析动图（ugoira）地址 —— 对应原插件 API.ts 的 `getUgoiraMeta()`
 *    GET https://www.pixiv.net/ajax/illust/{ID}/ugoira_meta
 *    返回原尺寸 zip 包地址 + 每一帧的文件名和延迟时间
 *
 * 下载部分则是全新实现（原插件下载逻辑依赖浏览器的 chrome.downloads API，无法直接复用），
 * 改用 Node 原生 fetch + stream 实现，并附带并发限制和失败重试。
 */

import path from 'node:path'
import { createWriteStream } from 'node:fs'
import { mkdir, writeFile } from 'node:fs/promises'
import { pipeline } from 'node:stream/promises'
import { Readable } from 'node:stream'
import { pathToFileURL } from 'node:url'

import { config, buildHeaders, assertConfigValid } from './config.js'

/** 简单的 sleep 工具函数 */
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

/**
 * 请求 Pixiv 的 ajax 接口并解析为 JSON，内置 429/网络错误重试。
 * 对应原插件 API.ts 里 `fetch()` 的重试逻辑（429 无限重试，502 最多重试 3 次）。
 * 这里为了避免脚本长时间卡死，429 也改成了有限次重试，可通过 config.MAX_RETRY 调整。
 */
async function requestJson(url, attempt = 0) {
  let response
  try {
    response = await fetch(url, { headers: buildHeaders('api') })
  } catch (err) {
    // 网络层面的错误（DNS、超时、断网等），fetch 会直接 reject
    if (attempt < config.MAX_RETRY) {
      await sleep(2000 * (attempt + 1))
      return requestJson(url, attempt + 1)
    }
    throw new Error(`请求网络错误：${url} - ${err.message}`)
  }

  if (response.status === 429) {
    if (attempt < config.MAX_RETRY) {
      console.warn(
        `[限流] 触发 429，等待 ${config.RETRY_DELAY / 1000}s 后重试 (${attempt + 1}/${config.MAX_RETRY})：${url}`
      )
      await sleep(config.RETRY_DELAY)
      return requestJson(url, attempt + 1)
    }
    throw new Error(`请求被限流（429），已达最大重试次数：${url}`)
  }

  if (!response.ok) {
    throw new Error(`请求失败 HTTP ${response.status}：${url}`)
  }

  const data = await response.json()
  // Pixiv 的 ajax 接口即使 HTTP 状态是 200，业务上也可能失败（比如 Cookie 无效、作品不存在/已删除）
  if (data.error) {
    throw new Error(`接口返回错误：${data.message || '未知错误'}（${url}）`)
  }
  return data
}

/**
 * 1. 抓取画师所有作品的 ID 列表
 * 对应接口：GET /ajax/user/{id}/profile/all
 * 返回的 body 里包含 illusts / manga / novels 三个对象，key 是作品 id
 * 本脚本聚焦图片类作品（插画 + 漫画 + 动图），暂不处理小说
 */
export async function fetchArtworkList(artistId) {
  const url = `https://www.pixiv.net/ajax/user/${artistId}/profile/all`
  const data = await requestJson(url)
  const body = data.body

  const ids = []
  for (const type of ['illusts', 'manga']) {
    if (body[type]) {
      ids.push(...Object.keys(body[type]))
    }
  }
  return ids
}

/** 获取单个作品的详情数据（标题、页数、类型、第一张图的 original url 等） */
async function getArtworkMeta(artworkId) {
  const url = `https://www.pixiv.net/ajax/illust/${artworkId}`
  const data = await requestJson(url)
  return data.body
}

/** 获取动图的元数据：原尺寸 zip 包地址 + 每一帧的文件名/延迟时间 */
async function getUgoiraMeta(artworkId) {
  const url = `https://www.pixiv.net/ajax/illust/${artworkId}/ugoira_meta`
  const data = await requestJson(url)
  return data.body
}

/**
 * 2. 解析出某个作品对应的所有原图真实链接
 * @param {string} artworkId 作品 ID
 * @returns {Promise<{type: 'image'|'ugoira', urls: string[], frames?: object[], mimeType?: string}>}
 */
export async function getOriginalUrls(artworkId) {
  const body = await getArtworkMeta(artworkId)

  // illustType: 0 = 插画，1 = 漫画，2 = 动图（ugoira）
  if (body.illustType === 0 || body.illustType === 1) {
    const firstPageUrl = body.urls.original
    if (!firstPageUrl) {
      // 常见原因：Cookie 无效/未登录、该作品是 R18 但账号未设置可见 R18、或没有原图查看权限
      throw new Error(
        `作品 ${artworkId} 无法获取原图地址，请检查 Cookie 是否有效、账号是否有权限查看该作品`
      )
    }

    const pageCount = body.pageCount || 1
    const urls = []
    for (let i = 0; i < pageCount; i++) {
      // 多图作品的地址规律：.../12345678_p0.png -> .../12345678_p1.png -> ...
      // 只替换紧跟在扩展名前面的 "_p0"，避免误伤 URL 中其他部分
      urls.push(firstPageUrl.replace(/_p0(\.[a-zA-Z0-9]+)$/, `_p${i}$1`))
    }

    return { type: 'image', urls }
  }

  if (body.illustType === 2) {
    const meta = await getUgoiraMeta(artworkId)
    return {
      type: 'ugoira',
      // originalSrc 是原尺寸 zip 包（包含所有帧图片），src 是缩小到 600x600 的版本
      urls: [meta.originalSrc],
      frames: meta.frames,
      mimeType: meta.mime_type,
    }
  }

  throw new Error(
    `作品 ${artworkId} 类型未知（illustType=${body.illustType}），暂不支持`
  )
}

/**
 * 3. 下载单个文件（图片 / zip）到本地，使用 stream 边下载边写入磁盘，避免大文件占用过多内存
 * 失败时按 config.MAX_RETRY 自动重试
 * @param {string} url 真实文件地址（i.pximg.net）
 * @param {string} savePath 本地保存的完整路径
 */
export async function downloadImage(url, savePath, attempt = 0) {
  try {
    await mkdir(path.dirname(savePath), { recursive: true })

    // 关键点：请求图片资源时必须带上 Referer，否则 i.pximg.net 会返回 403 Forbidden
    // 这里不需要携带 Cookie（图片服务器不检查登录态，只检查 Referer）
    const response = await fetch(url, { headers: buildHeaders('image') })

    if (!response.ok) {
      throw new Error(`HTTP ${response.status}`)
    }

    // 把 Web 标准的 ReadableStream 转换成 Node 的 Readable，再用 pipeline 写入文件
    // pipeline 会自动处理背压（backpressure）和错误传播，比手动 on('data') 更安全
    await pipeline(Readable.fromWeb(response.body), createWriteStream(savePath))
  } catch (err) {
    if (attempt < config.MAX_RETRY) {
      const wait = 1000 * (attempt + 1)
      console.warn(
        `[重试] 下载失败（${err.message}），${wait / 1000}s 后重试 (${attempt + 1}/${config.MAX_RETRY})：${url}`
      )
      await sleep(wait)
      return downloadImage(url, savePath, attempt + 1)
    }
    throw new Error(`下载最终失败：${url} - ${err.message}`)
  }
}

/**
 * 简易并发限制器（无需引入 p-limit 依赖）
 * 用法：const limit = createLimiter(5); await Promise.all(list.map(item => limit(() => doSomething(item))))
 * 保证任意时刻正在执行的任务数不超过 concurrency
 */
function createLimiter(concurrency) {
  let active = 0
  const queue = []

  const runNext = () => {
    if (active >= concurrency || queue.length === 0) return
    active++
    const { fn, resolve, reject } = queue.shift()
    Promise.resolve()
      .then(fn)
      .then(resolve, reject)
      .finally(() => {
        active--
        runNext()
      })
  }

  return (fn) =>
    new Promise((resolve, reject) => {
      queue.push({ fn, resolve, reject })
      runNext()
    })
}

/**
 * 4. 主调度函数：抓取某个画师的所有作品并下载
 * @param {string} artistId 画师 UID
 * @param {object} [options]
 * @param {(progress: {total: number, done: number, id: string, error?: Error}) => void} [options.onProgress]
 *   每完成一个作品（成功或失败）时触发一次，供 CLI 打印进度、或 Web API 场景下查询任务状态使用
 */
export async function init(artistId, options = {}) {
  const { onProgress } = options

  // 提前校验 Cookie 是否已配置，避免发出请求后才抛出难以理解的底层错误
  assertConfigValid()

  console.log(`[开始] 抓取画师 ${artistId} 的作品列表...`)
  const artworkIds = await fetchArtworkList(artistId)
  console.log(`[完成] 共找到 ${artworkIds.length} 个作品（插画 + 漫画 + 动图）`)

  const limit = createLimiter(config.CONCURRENCY)
  const artistDir = path.join(config.OUTPUT_DIR, String(artistId))

  let doneCount = 0
  const results = { success: 0, failed: 0, failedIds: [] }

  const tasks = artworkIds.map((artworkId) =>
    limit(async () => {
      try {
        const parsed = await getOriginalUrls(artworkId)

        if (parsed.type === 'image') {
          // 逐页下载，文件名格式与原插件保持一致：{作品ID}_p{页码}.{扩展名}
          for (let i = 0; i < parsed.urls.length; i++) {
            const url = parsed.urls[i]
            const ext = url.split('.').pop()
            const savePath = path.join(artistDir, `${artworkId}_p${i}.${ext}`)
            await downloadImage(url, savePath)
          }
        } else if (parsed.type === 'ugoira') {
          // 动图：下载原尺寸 zip 包，并把帧延迟数据保存成同名 json，方便后续自行转码为 GIF/WebM/MP4
          // （转码需要引入 ffmpeg 等额外工具，超出本脚本范围，故只保留原始素材）
          const zipPath = path.join(artistDir, `${artworkId}_ugoira.zip`)
          await downloadImage(parsed.urls[0], zipPath)

          const framesPath = path.join(
            artistDir,
            `${artworkId}_ugoira_frames.json`
          )
          await mkdir(path.dirname(framesPath), { recursive: true })
          await writeFile(
            framesPath,
            JSON.stringify(
              { mimeType: parsed.mimeType, frames: parsed.frames },
              null,
              2
            )
          )
        }

        results.success++
        doneCount++
        onProgress?.({
          total: artworkIds.length,
          done: doneCount,
          id: artworkId,
        })
      } catch (err) {
        results.failed++
        results.failedIds.push(artworkId)
        doneCount++
        console.error(`[失败] 作品 ${artworkId}：${err.message}`)
        onProgress?.({
          total: artworkIds.length,
          done: doneCount,
          id: artworkId,
          error: err,
        })
      }
    })
  )

  await Promise.all(tasks)

  console.log(
    `[结束] 画师 ${artistId} 处理完成，成功 ${results.success} 个，失败 ${results.failed} 个${
      results.failedIds.length
        ? `（失败ID：${results.failedIds.join(', ')}）`
        : ''
    }`
  )

  return results
}

/** 打印命令行使用说明，供不带参数运行或 -h/--help 时展示 */
function printUsage() {
  console.log(`
Pixiv 画师作品批量下载脚本
==================================================
用法：
  node main.js <画师UID>   抓取并下载该画师的所有插画/漫画/动图
  npm run setup            交互式配置向导（Cookie、代理、下载目录、并发数等，仅需配置一次）
  npm run server            以 Web API 形式启动（POST /download、GET /status/:taskId）

示例：
  node main.js 123456

首次使用建议先运行 npm run setup 配置好 Cookie（以及网络代理，如果需要），
配置会保存到本地的 .env.local 文件，之后每次运行都会自动读取，不用每次都重新输入参数。

更多说明（网络环境判断、各参数含义、常见报错原因及解决方式）请查看 USAGE.md。
==================================================
`)
}

/**
 * CLI 入口：仅当本文件被直接运行时才执行（`node main.js 123456`），
 * 被其他模块 import 时（例如 server.js）不会自动触发，避免副作用。
 */
const isDirectRun =
  process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href
if (isDirectRun) {
  const artistId = process.argv[2]
  if (!artistId || artistId === '-h' || artistId === '--help') {
    printUsage()
    process.exit(artistId ? 0 : 1)
  }

  init(artistId).catch((err) => {
    console.error('[致命错误]', err.message || err)
    console.error(
      '提示：可以运行 `npm run setup` 重新检查/修改配置，或查看 USAGE.md 里的常见报错排查表。'
    )
    process.exit(1)
  })
}
