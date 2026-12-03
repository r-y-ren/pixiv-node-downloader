/**
 * main.js —— 核心业务逻辑主入口（双通道：App API 优先 + Cookie 网页版自动降级）
 * ------------------------------------------------------------------
 * 1. App API 通道（PIXIV_REFRESH_TOKEN 优先）：
 *    - GET https://app-api.pixiv.net/v1/user/illusts（type=illust & manga，自动翻页去重）
 *      直接随列表返回单图/多图原图地址，避免逐作品请求详情页，大幅降低 429 概率
 *    - GET https://app-api.pixiv.net/v1/illust/detail（供外部直接调用 getOriginalUrls 时使用）
 *    - GET https://app-api.pixiv.net/v1/ugoira/metadata（动图 zip 地址 + 帧延迟数据，
 *      优先尝试 1920x1080 原尺寸 zip，404 自动回退 medium）
 *
 * 2. Cookie 网页通道（自动降级 / 兼容模式）：
 *    - GET https://www.pixiv.net/ajax/user/{UID}/profile/all
 *    - GET https://www.pixiv.net/ajax/illust/{ID}
 *    - GET https://www.pixiv.net/ajax/illust/{ID}/ugoira_meta
 *
 * 3. 下载图片/动图（i.pximg.net）：
 *    两条通道共用 stream 下载与并发限流（仅需 Referer + User-Agent，不携带 Cookie/Token）。
 */

import path from 'node:path'
import { createWriteStream } from 'node:fs'
import { mkdir, writeFile } from 'node:fs/promises'
import { pipeline } from 'node:stream/promises'
import { Readable } from 'node:stream'
import { pathToFileURL } from 'node:url'

import { config, buildHeaders, assertConfigValid, hasCookie } from './config.js'
import {
  getAccessToken,
  buildAppApiHeaders,
  resolveAuthMode,
  isAuthError,
  createAuthError,
  createNetworkError,
} from './auth.js'

const APP_API_BASE = 'https://app-api.pixiv.net'

/** 简单的 sleep 工具函数 */
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

/** 计算网络错误退避等待时长（生产环境 2s/4s/6s，测试将 RETRY_DELAY 设小时随之缩短） */
function getNetworkBackoffMs(attempt) {
  return Math.min(2000, config.RETRY_DELAY) * (attempt + 1)
}

/**
 * 请求 Pixiv 网页版 ajax 接口并解析为 JSON，内置 429/网络错误重试。
 */
async function requestWebJson(url, { fetchImpl = fetch, attempt = 0 } = {}) {
  let response
  try {
    response = await fetchImpl(url, { headers: buildHeaders('api') })
  } catch (err) {
    if (attempt < config.MAX_RETRY) {
      await sleep(getNetworkBackoffMs(attempt))
      return requestWebJson(url, { fetchImpl, attempt: attempt + 1 })
    }
    throw createNetworkError(`请求网络错误：${url} - ${err.message}`, err)
  }

  if (response.status === 429) {
    if (attempt < config.MAX_RETRY) {
      console.warn(
        `[限流] 触发 429，等待 ${config.RETRY_DELAY / 1000}s 后重试 (${attempt + 1}/${config.MAX_RETRY})：${url}`
      )
      await sleep(config.RETRY_DELAY)
      return requestWebJson(url, { fetchImpl, attempt: attempt + 1 })
    }
    throw new Error(`请求被限流（429），已达最大重试次数：${url}`)
  }

  if (!response.ok) {
    throw new Error(`请求失败 HTTP ${response.status}：${url}`)
  }

  const data = await response.json()
  if (data.error) {
    throw new Error(`接口返回错误：${data.message || '未知错误'}（${url}）`)
  }
  return data
}

/**
 * 请求 Pixiv App API 并解析为 JSON：
 * - 遇到 401 自动强制刷新 access_token 重试一次；再次 401/403 抛出 authError 供上层决定降级
 * - 遇到 429/网络错误走正常重试，不误标为 authError
 */
async function requestAppJson(
  url,
  { fetchImpl = fetch, attempt = 0, retriedAuth = false } = {}
) {
  const accessToken = await getAccessToken({ fetchImpl })

  let response
  try {
    response = await fetchImpl(url, {
      headers: buildAppApiHeaders(accessToken),
    })
  } catch (err) {
    if (attempt < config.MAX_RETRY) {
      await sleep(getNetworkBackoffMs(attempt))
      return requestAppJson(url, {
        fetchImpl,
        attempt: attempt + 1,
        retriedAuth,
      })
    }
    throw createNetworkError(`App API 网络错误：${url} - ${err.message}`, err)
  }

  if (response.status === 401) {
    if (!retriedAuth) {
      await getAccessToken({ forceRefresh: true, fetchImpl })
      return requestAppJson(url, { fetchImpl, attempt, retriedAuth: true })
    }
    throw createAuthError(`App API 鉴权失败（HTTP 401）：${url}`)
  }

  if (response.status === 403) {
    throw createAuthError(`App API 拒绝访问（HTTP 403）：${url}`)
  }

  if (response.status === 429) {
    if (attempt < config.MAX_RETRY) {
      console.warn(
        `[限流] App API 触发 429，等待 ${config.RETRY_DELAY / 1000}s 后重试 (${attempt + 1}/${config.MAX_RETRY})：${url}`
      )
      await sleep(config.RETRY_DELAY)
      return requestAppJson(url, {
        fetchImpl,
        attempt: attempt + 1,
        retriedAuth,
      })
    }
    throw new Error(`App API 请求被限流（429），已达最大重试次数：${url}`)
  }

  let data = null
  try {
    data = await response.json()
  } catch {
    data = null
  }

  if (data?.error) {
    const msg =
      data.error.user_message ||
      data.error.message ||
      data.error.reason ||
      '未知错误'
    if (/oauth|invalid_grant|authorization|token/i.test(msg)) {
      if (!retriedAuth) {
        await getAccessToken({ forceRefresh: true, fetchImpl })
        return requestAppJson(url, { fetchImpl, attempt, retriedAuth: true })
      }
      throw createAuthError(`App API 鉴权错误：${msg}（${url}）`)
    }
    if (!response.ok) {
      throw new Error(
        `App API 请求失败 HTTP ${response.status}（${msg}）：${url}`
      )
    }
    throw new Error(`App API 返回错误：${msg}（${url}）`)
  }

  if (!response.ok) {
    throw new Error(`App API 请求失败 HTTP ${response.status}：${url}`)
  }

  return data
}

/**
 * App API：拉取画师全部插画/动图与漫画对象列表（自动跟随 next_url 翻页并按 id 去重）
 */
async function fetchUserIllustsApp(artistId, { fetchImpl = fetch } = {}) {
  const seen = new Set()
  const allIllusts = []

  for (const type of ['illust', 'manga']) {
    let nextUrl = `${APP_API_BASE}/v1/user/illusts?user_id=${encodeURIComponent(artistId)}&type=${type}&filter=for_ios`
    const visitedUrls = new Set()

    while (nextUrl && !visitedUrls.has(nextUrl)) {
      visitedUrls.add(nextUrl)
      const data = await requestAppJson(nextUrl, { fetchImpl })
      const pageItems = Array.isArray(data.illusts) ? data.illusts : []

      for (const item of pageItems) {
        if (!item || item.id === undefined || item.id === null) continue
        const idKey = String(item.id)
        if (!seen.has(idKey)) {
          seen.add(idKey)
          allIllusts.push(item)
        }
      }

      nextUrl = data.next_url || null
    }
  }

  return allIllusts
}

/** App API：解析单条 illust 对象中的原图 / 动图信息 */
async function parseAppIllustUrls(illust, { fetchImpl = fetch } = {}) {
  if (!illust) {
    throw new Error('App API 返回的作品数据为空')
  }
  const artworkId = String(illust.id)

  if (illust.type === 'ugoira') {
    const metaUrl = `${APP_API_BASE}/v1/ugoira/metadata?illust_id=${encodeURIComponent(artworkId)}`
    const data = await requestAppJson(metaUrl, { fetchImpl })
    const meta = data.ugoira_metadata
    const mediumUrl = meta?.zip_urls?.medium
    if (!mediumUrl) {
      throw new Error(`动图作品 ${artworkId} 缺少 zip 下载地址`)
    }

    const originalUrl = mediumUrl.replace(
      /ugoira600x600\.zip$/,
      'ugoira1920x1080.zip'
    )
    const result = {
      type: 'ugoira',
      urls: [originalUrl],
      frames: Array.isArray(meta.frames) ? meta.frames : [],
      mimeType: 'image/jpeg',
    }
    if (originalUrl !== mediumUrl) {
      result.fallbackUrls = [mediumUrl]
    }
    return result
  }

  if (illust.type === 'illust' || illust.type === 'manga') {
    let urls = []
    if (Array.isArray(illust.meta_pages) && illust.meta_pages.length > 0) {
      urls = illust.meta_pages
        .map((p) => p?.image_urls?.original)
        .filter(Boolean)
    } else if (illust.meta_single_page?.original_image_url) {
      urls = [illust.meta_single_page.original_image_url]
    }

    if (urls.length === 0) {
      throw new Error(
        `作品 ${artworkId} 无法获取原图地址，请检查账号权限或 R18 显示设置`
      )
    }
    return { type: 'image', urls }
  }

  throw new Error(`作品 ${artworkId} 类型未知（type=${illust.type}），暂不支持`)
}

/** 网页版 Cookie 通道：拉取画师所有作品 ID 列表 */
async function fetchArtworkListWeb(artistId, { fetchImpl = fetch } = {}) {
  const url = `https://www.pixiv.net/ajax/user/${encodeURIComponent(artistId)}/profile/all`
  const data = await requestWebJson(url, { fetchImpl })
  const body = data.body

  const ids = []
  for (const type of ['illusts', 'manga']) {
    if (body[type]) {
      ids.push(...Object.keys(body[type]))
    }
  }
  return ids
}

/** 网页版 Cookie 通道：解析单个作品的原图/动图信息 */
async function getOriginalUrlsWeb(artworkId, { fetchImpl = fetch } = {}) {
  const metaUrl = `https://www.pixiv.net/ajax/illust/${encodeURIComponent(artworkId)}`
  const body = (await requestWebJson(metaUrl, { fetchImpl })).body

  if (body.illustType === 0 || body.illustType === 1) {
    const firstPageUrl = body.urls.original
    if (!firstPageUrl) {
      throw new Error(
        `作品 ${artworkId} 无法获取原图地址，请检查 Cookie 是否有效、账号是否有权限查看该作品`
      )
    }

    const pageCount = body.pageCount || 1
    const urls = []
    for (let i = 0; i < pageCount; i++) {
      urls.push(firstPageUrl.replace(/_p0(\.[a-zA-Z0-9]+)$/, `_p${i}$1`))
    }
    return { type: 'image', urls }
  }

  if (body.illustType === 2) {
    const ugoiraUrl = `https://www.pixiv.net/ajax/illust/${encodeURIComponent(artworkId)}/ugoira_meta`
    const meta = (await requestWebJson(ugoiraUrl, { fetchImpl })).body
    return {
      type: 'ugoira',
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
 * 1. 抓取画师所有作品的 ID 列表（双模式：优先 App API，鉴权失败自动降级到 Cookie 网页通道）
 */
export async function fetchArtworkList(artistId, options = {}) {
  const { fetchImpl = fetch } = options
  assertConfigValid()

  const auth = await resolveAuthMode({ fetchImpl })
  if (auth.mode === 'app') {
    try {
      const illusts = await fetchUserIllustsApp(artistId, { fetchImpl })
      return illusts.map((item) => String(item.id))
    } catch (err) {
      if (isAuthError(err) && hasCookie()) {
        console.warn(
          `[鉴权降级] ${err.message}，将自动降级为 Cookie 网页接口获取作品列表。`
        )
        return fetchArtworkListWeb(artistId, { fetchImpl })
      }
      throw err
    }
  }

  return fetchArtworkListWeb(artistId, { fetchImpl })
}

/**
 * 2. 解析单个作品的原图/动图链接（双模式：优先 App API /v1/illust/detail，鉴权失败自动降级 Cookie）
 */
export async function getOriginalUrls(artworkId, options = {}) {
  const { fetchImpl = fetch } = options
  assertConfigValid()

  const auth = await resolveAuthMode({ fetchImpl })
  if (auth.mode === 'app') {
    try {
      const url = `${APP_API_BASE}/v1/illust/detail?illust_id=${encodeURIComponent(artworkId)}`
      const data = await requestAppJson(url, { fetchImpl })
      return await parseAppIllustUrls(data.illust, { fetchImpl })
    } catch (err) {
      if (isAuthError(err) && hasCookie()) {
        console.warn(
          `[鉴权降级] ${err.message}，将自动降级为 Cookie 网页接口解析作品 ${artworkId}。`
        )
        return getOriginalUrlsWeb(artworkId, { fetchImpl })
      }
      throw err
    }
  }

  return getOriginalUrlsWeb(artworkId, { fetchImpl })
}

/**
 * 3. 下载单个文件（图片 / zip）到本地，使用 stream 边下载边写入磁盘。
 * 支持可选 fallbackUrl：当主地址返回 HTTP 404 时立即回退下载备选地址（如动图 1920x1080 -> 600x600）。
 */
export async function downloadImage(
  url,
  savePath,
  attempt = 0,
  options = {}
) {
  const { fetchImpl = fetch, fallbackUrl } = options
  try {
    await mkdir(path.dirname(savePath), { recursive: true })

    const response = await fetchImpl(url, { headers: buildHeaders('image') })

    if (response.status === 404 && fallbackUrl) {
      console.warn(
        `[回退] 原尺寸文件不存在（HTTP 404），自动改用备选地址下载：${fallbackUrl}`
      )
      return downloadImage(fallbackUrl, savePath, 0, { fetchImpl })
    }

    if (!response.ok) {
      throw new Error(`HTTP ${response.status}`)
    }

    await pipeline(Readable.fromWeb(response.body), createWriteStream(savePath))
  } catch (err) {
    if (attempt < config.MAX_RETRY) {
      const wait = Math.min(1000, config.RETRY_DELAY) * (attempt + 1)
      console.warn(
        `[重试] 下载失败（${err.message}），${wait / 1000}s 后重试 (${attempt + 1}/${config.MAX_RETRY})：${url}`
      )
      await sleep(wait)
      return downloadImage(url, savePath, attempt + 1, options)
    }
    throw new Error(`下载最终失败：${url} - ${err.message}`)
  }
}

/** 简易并发限制器 */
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

/** 将已解析的单个作品（单图/多图/动图）写入画师目录 */
async function saveParsedArtwork(artworkId, parsed, artistDir, fetchImpl) {
  if (parsed.type === 'image') {
    for (let i = 0; i < parsed.urls.length; i++) {
      const url = parsed.urls[i]
      const cleanUrl = url.split('?')[0]
      const ext = cleanUrl.split('.').pop() || 'jpg'
      const savePath = path.join(artistDir, `${artworkId}_p${i}.${ext}`)
      await downloadImage(url, savePath, 0, { fetchImpl })
    }
    return
  }

  if (parsed.type === 'ugoira') {
    const zipPath = path.join(artistDir, `${artworkId}_ugoira.zip`)
    await downloadImage(parsed.urls[0], zipPath, 0, {
      fetchImpl,
      fallbackUrl: parsed.fallbackUrls?.[0],
    })

    const framesPath = path.join(artistDir, `${artworkId}_ugoira_frames.json`)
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
}

/** 执行一批作品的并发下载 */
async function executeDownloadBatch(
  items,
  artistId,
  resolveItem,
  { onProgress, fetchImpl, authMode }
) {
  const limit = createLimiter(config.CONCURRENCY)
  const artistDir = path.join(config.OUTPUT_DIR, String(artistId))

  let doneCount = 0
  const results = { success: 0, failed: 0, failedIds: [], authMode }

  const tasks = items.map((item) =>
    limit(async () => {
      const artworkId = String(typeof item === 'object' ? item.id : item)
      try {
        const parsed = await resolveItem(item)
        await saveParsedArtwork(artworkId, parsed, artistDir, fetchImpl)

        results.success++
        doneCount++
        onProgress?.({
          total: items.length,
          done: doneCount,
          id: artworkId,
        })
      } catch (err) {
        results.failed++
        results.failedIds.push(artworkId)
        doneCount++
        console.error(`[失败] 作品 ${artworkId}：${err.message}`)
        onProgress?.({
          total: items.length,
          done: doneCount,
          id: artworkId,
          error: err,
        })
      }
    })
  )

  await Promise.all(tasks)

  console.log(
    `[结束] 画师 ${artistId} 处理完成（通道：${authMode === 'app' ? 'App API' : 'Cookie 网页'}），成功 ${results.success} 个，失败 ${results.failed} 个${
      results.failedIds.length
        ? `（失败ID：${results.failedIds.join(', ')}）`
        : ''
    }`
  )

  return results
}

/** Cookie 网页通道完整执行流程 */
async function runWebDownloadPipeline(artistId, { onProgress, fetchImpl }) {
  console.log(`[开始] 使用 Cookie 网页接口抓取画师 ${artistId} 的作品列表...`)
  const artworkIds = await fetchArtworkListWeb(artistId, { fetchImpl })
  console.log(`[完成] 共找到 ${artworkIds.length} 个作品（插画 + 漫画 + 动图）`)

  return executeDownloadBatch(
    artworkIds,
    artistId,
    (artworkId) => getOriginalUrlsWeb(artworkId, { fetchImpl }),
    { onProgress, fetchImpl, authMode: 'cookie' }
  )
}

/**
 * 4. 主调度函数：抓取某个画师的所有作品并下载
 * 优先使用 Refresh Token（App API），鉴权失败时自动降级到 Cookie（网页版接口）。
 */
export async function init(artistId, options = {}) {
  const { onProgress, fetchImpl = fetch } = options

  assertConfigValid()

  const auth = await resolveAuthMode({ fetchImpl })

  if (auth.mode === 'app') {
    console.log(
      `[开始] 使用 Refresh Token（App API）抓取画师 ${artistId} 的作品列表...`
    )
    let illusts
    try {
      illusts = await fetchUserIllustsApp(artistId, { fetchImpl })
    } catch (err) {
      if (isAuthError(err) && hasCookie()) {
        console.warn(
          `[鉴权降级] ${err.message}，自动降级为 Cookie 网页接口继续下载...`
        )
        return runWebDownloadPipeline(artistId, { onProgress, fetchImpl })
      }
      throw err
    }

    console.log(`[完成] 共找到 ${illusts.length} 个作品（插画 + 漫画 + 动图）`)
    return executeDownloadBatch(
      illusts,
      artistId,
      (illust) => parseAppIllustUrls(illust, { fetchImpl }),
      { onProgress, fetchImpl, authMode: 'app' }
    )
  }

  return runWebDownloadPipeline(artistId, { onProgress, fetchImpl })
}

/** 打印命令行使用说明 */
function printUsage() {
  console.log(`
Pixiv 画师作品批量下载脚本（支持 Refresh Token 优先 + Cookie 自动降级）
==================================================
用法：
  node main.js <画师UID>   抓取并下载该画师的所有插画/漫画/动图
  npm run setup            交互式配置向导（支持 Refresh Token / Cookie / @clip / @file）
  npm run web-setup        启动手机/局域网网页配置页（避免 Termux 粘贴截断）
  npm run login            OAuth PKCE 登录引导获取 Refresh Token
  npm run check            检测当前 Refresh Token 与 Cookie 状态
  npm run server           以 Web API 形式启动（POST /download、GET /status/:taskId）

示例：
  node main.js 123456

更多说明请查看 README.md。
==================================================
`)
}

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
      '提示：可运行 `npm run check` 检查凭证状态，或运行 `npm run setup` / `npm run web-setup` 重新配置。'
    )
    process.exit(1)
  })
}
