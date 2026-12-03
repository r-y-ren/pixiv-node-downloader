import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { reloadConfig, saveEnvConfig } from '../config.js'
import { resetTokenCache } from '../auth.js'
import {
  fetchArtworkList,
  getOriginalUrls,
  init,
} from '../main.js'

function makeJsonResponse(status, body) {
  return {
    ok: status >= 200 && status < 300,
    status,
    async json() {
      return body
    },
  }
}

function makeBinaryResponse(status, content) {
  const bytes = Buffer.from(content)
  const stream = new ReadableStream({
    start(controller) {
      controller.enqueue(bytes)
      controller.close()
    },
  })
  return {
    ok: status >= 200 && status < 300,
    status,
    body: stream,
  }
}

function createTestSandbox() {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'pixiv-main-test-'))
  return {
    dir,
    envPath: path.join(dir, '.env.local'),
    outputDir: path.join(dir, 'downloads'),
    cleanup() {
      rmSync(dir, { recursive: true, force: true })
    },
  }
}

const ENV_KEYS = [
  'PIXIV_ENV_FILE',
  'PIXIV_REFRESH_TOKEN',
  'PIXIV_COOKIE',
  'PIXIV_OUTPUT_DIR',
  'PIXIV_MAX_RETRY',
  'PIXIV_RETRY_DELAY',
  'PIXIV_CONCURRENCY',
]
function snapshotEnv() {
  const s = {}
  for (const k of ENV_KEYS) s[k] = process.env[k]
  return s
}
function restoreEnv(s) {
  for (const k of ENV_KEYS) {
    if (s[k] === undefined) delete process.env[k]
    else process.env[k] = s[k]
  }
}

test('init() uses App API primary channel with pagination, dedup, no N+1 detail calls, and ugoira 1920x1080->medium 404 fallback', async () => {
  const snap = snapshotEnv()
  const box = createTestSandbox()
  try {
    for (const k of ENV_KEYS) delete process.env[k]
    process.env.PIXIV_ENV_FILE = box.envPath
    saveEnvConfig(
      {
        PIXIV_REFRESH_TOKEN: 'rt_app_ok_123456',
        PIXIV_COOKIE: '',
        PIXIV_OUTPUT_DIR: box.outputDir,
        PIXIV_MAX_RETRY: 1,
        PIXIV_RETRY_DELAY: 10,
        PIXIV_CONCURRENCY: 2,
      },
      { envFilePath: box.envPath }
    )
    resetTokenCache()

    const requestedUrls = []
    const mockFetch = async (url) => {
      requestedUrls.push(url)

      if (url.startsWith('https://oauth.secure.pixiv.net/auth/token')) {
        return makeJsonResponse(200, {
          access_token: 'acc_app_1',
          refresh_token: 'rt_app_ok_123456',
          expires_in: 3600,
        })
      }
      if (url === 'https://app-api.pixiv.net/v1/user/illusts?user_id=999&type=illust&filter=for_ios') {
        return makeJsonResponse(200, {
          illusts: [
            {
              id: 101,
              type: 'illust',
              meta_single_page: {
                original_image_url: 'https://i.pximg.net/img-original/img/101_p0.png',
              },
              meta_pages: [],
            },
            {
              id: 102,
              type: 'illust',
              meta_single_page: {},
              meta_pages: [
                { image_urls: { original: 'https://i.pximg.net/img-original/img/102_p0.jpg' } },
                { image_urls: { original: 'https://i.pximg.net/img-original/img/102_p1.jpg' } },
              ],
            },
          ],
          next_url: 'https://app-api.pixiv.net/v1/user/illusts?user_id=999&type=illust&filter=for_ios&offset=30',
        })
      }
      if (url === 'https://app-api.pixiv.net/v1/user/illusts?user_id=999&type=illust&filter=for_ios&offset=30') {
        return makeJsonResponse(200, {
          illusts: [
            {
              id: 103,
              type: 'ugoira',
              meta_single_page: {},
              meta_pages: [],
            },
          ],
          next_url: null,
        })
      }
      if (url === 'https://app-api.pixiv.net/v1/user/illusts?user_id=999&type=manga&filter=for_ios') {
        return makeJsonResponse(200, {
          illusts: [
            // Duplicate of 101 should be deduplicated
            {
              id: 101,
              type: 'illust',
              meta_single_page: {
                original_image_url: 'https://i.pximg.net/img-original/img/101_p0.png',
              },
              meta_pages: [],
            },
            {
              id: 104,
              type: 'manga',
              meta_single_page: {
                original_image_url: 'https://i.pximg.net/img-original/img/104_p0.png',
              },
              meta_pages: [],
            },
          ],
          next_url: null,
        })
      }
      if (url === 'https://app-api.pixiv.net/v1/ugoira/metadata?illust_id=103') {
        return makeJsonResponse(200, {
          ugoira_metadata: {
            zip_urls: {
              medium: 'https://i.pximg.net/img-zip-ugoira/img/103_ugoira600x600.zip',
            },
            frames: [{ file: '000000.jpg', delay: 100 }],
          },
        })
      }
      if (url === 'https://i.pximg.net/img-zip-ugoira/img/103_ugoira1920x1080.zip') {
        return makeBinaryResponse(404, '')
      }
      if (url === 'https://i.pximg.net/img-zip-ugoira/img/103_ugoira600x600.zip') {
        return makeBinaryResponse(200, 'ZIP_MEDIUM_DATA')
      }
      if (url.startsWith('https://i.pximg.net/')) {
        return makeBinaryResponse(200, `IMG:${url}`)
      }
      throw new Error(`unexpected fetch url: ${url}`)
    }

    const res = await init('999', { fetchImpl: mockFetch })
    assert.deepEqual(res, {
      success: 4,
      failed: 0,
      failedIds: [],
      authMode: 'app',
    })

    // Ensure no N+1 /v1/illust/detail requests were made during init()
    assert.equal(
      requestedUrls.some((u) => u.includes('/v1/illust/detail')),
      false
    )
    // Verify ugoira tried 1920x1080 first then fell back to 600x600
    assert.ok(
      requestedUrls.includes('https://i.pximg.net/img-zip-ugoira/img/103_ugoira1920x1080.zip')
    )
    assert.ok(
      requestedUrls.includes('https://i.pximg.net/img-zip-ugoira/img/103_ugoira600x600.zip')
    )

    // Verify saved files match legacy naming conventions
    const artistDir = path.join(box.outputDir, '999')
    assert.equal(existsSync(path.join(artistDir, '101_p0.png')), true)
    assert.equal(existsSync(path.join(artistDir, '102_p0.jpg')), true)
    assert.equal(existsSync(path.join(artistDir, '102_p1.jpg')), true)
    assert.equal(existsSync(path.join(artistDir, '104_p0.png')), true)
    assert.equal(readFileSync(path.join(artistDir, '103_ugoira.zip'), 'utf-8'), 'ZIP_MEDIUM_DATA')
    const frames = JSON.parse(readFileSync(path.join(artistDir, '103_ugoira_frames.json'), 'utf-8'))
    assert.equal(frames.frames.length, 1)
    assert.equal(frames.mimeType, 'image/jpeg')
  } finally {
    resetTokenCache()
    restoreEnv(snap)
    reloadConfig()
    box.cleanup()
  }
})

test('App API automatically refreshes access_token once on HTTP 401 and succeeds', async () => {
  const snap = snapshotEnv()
  const box = createTestSandbox()
  try {
    for (const k of ENV_KEYS) delete process.env[k]
    process.env.PIXIV_ENV_FILE = box.envPath
    saveEnvConfig(
      {
        PIXIV_REFRESH_TOKEN: 'rt_retry401_123',
        PIXIV_COOKIE: '',
        PIXIV_OUTPUT_DIR: box.outputDir,
        PIXIV_MAX_RETRY: 1,
        PIXIV_RETRY_DELAY: 10,
      },
      { envFilePath: box.envPath }
    )
    resetTokenCache()

    let oauthCalls = 0
    let illustCalls = 0
    const mockFetch = async (url, reqInit) => {
      if (url.startsWith('https://oauth.secure.pixiv.net/auth/token')) {
        oauthCalls++
        return makeJsonResponse(200, {
          access_token: `acc_${oauthCalls}`,
          refresh_token: 'rt_retry401_123',
          expires_in: 3600,
        })
      }
      if (url.includes('/v1/user/illusts') && url.includes('type=illust')) {
        illustCalls++
        if (illustCalls === 1) {
          assert.equal(reqInit.headers.Authorization, 'Bearer acc_1')
          return makeJsonResponse(401, { error: { message: 'token expired' } })
        }
        assert.equal(reqInit.headers.Authorization, 'Bearer acc_2')
        return makeJsonResponse(200, {
          illusts: [
            {
              id: 201,
              type: 'illust',
              meta_single_page: { original_image_url: 'https://i.pximg.net/201_p0.png' },
              meta_pages: [],
            },
          ],
          next_url: null,
        })
      }
      if (url.includes('/v1/user/illusts') && url.includes('type=manga')) {
        return makeJsonResponse(200, { illusts: [], next_url: null })
      }
      if (url.startsWith('https://i.pximg.net/')) {
        return makeBinaryResponse(200, 'PNG_DATA')
      }
      throw new Error(`unexpected url ${url}`)
    }

    const res = await init('888', { fetchImpl: mockFetch })
    assert.equal(res.authMode, 'app')
    assert.equal(res.success, 1)
    assert.equal(oauthCalls, 2)
  } finally {
    resetTokenCache()
    restoreEnv(snap)
    reloadConfig()
    box.cleanup()
  }
})

test('init() falls back to Cookie web channel when App API keeps returning 401 authError', async () => {
  const snap = snapshotEnv()
  const box = createTestSandbox()
  try {
    for (const k of ENV_KEYS) delete process.env[k]
    process.env.PIXIV_ENV_FILE = box.envPath
    saveEnvConfig(
      {
        PIXIV_REFRESH_TOKEN: 'rt_revoked_123',
        PIXIV_COOKIE: 'PHPSESSID=12345678_abcdef0123456789',
        PIXIV_OUTPUT_DIR: box.outputDir,
        PIXIV_MAX_RETRY: 1,
        PIXIV_RETRY_DELAY: 10,
      },
      { envFilePath: box.envPath }
    )
    resetTokenCache()

    const mockFetch = async (url) => {
      if (url.startsWith('https://oauth.secure.pixiv.net/auth/token')) {
        return makeJsonResponse(200, {
          access_token: 'acc_revoked',
          refresh_token: 'rt_revoked_123',
          expires_in: 3600,
        })
      }
      if (url.startsWith('https://app-api.pixiv.net/')) {
        return makeJsonResponse(401, { error: { message: 'Unauthorized' } })
      }
      if (url === 'https://www.pixiv.net/ajax/user/777/profile/all') {
        return makeJsonResponse(200, {
          error: false,
          body: { illusts: { '301': null }, manga: {} },
        })
      }
      if (url === 'https://www.pixiv.net/ajax/illust/301') {
        return makeJsonResponse(200, {
          error: false,
          body: {
            illustType: 0,
            pageCount: 1,
            urls: { original: 'https://i.pximg.net/301_p0.jpg' },
          },
        })
      }
      if (url === 'https://i.pximg.net/301_p0.jpg') {
        return makeBinaryResponse(200, 'WEB_IMG')
      }
      throw new Error(`unexpected url ${url}`)
    }

    const res = await init('777', { fetchImpl: mockFetch })
    assert.deepEqual(res, {
      success: 1,
      failed: 0,
      failedIds: [],
      authMode: 'cookie',
    })
    assert.equal(existsSync(path.join(box.outputDir, '777', '301_p0.jpg')), true)
  } finally {
    resetTokenCache()
    restoreEnv(snap)
    reloadConfig()
    box.cleanup()
  }
})

test('init() does NOT fall back to Cookie on App API network error or 429 exhaustion', async () => {
  const snap = snapshotEnv()
  const box = createTestSandbox()
  try {
    for (const k of ENV_KEYS) delete process.env[k]
    process.env.PIXIV_ENV_FILE = box.envPath
    saveEnvConfig(
      {
        PIXIV_REFRESH_TOKEN: 'rt_net_test_123',
        PIXIV_COOKIE: 'PHPSESSID=12345678_abcdef0123456789',
        PIXIV_OUTPUT_DIR: box.outputDir,
        PIXIV_MAX_RETRY: 1,
        PIXIV_RETRY_DELAY: 10,
      },
      { envFilePath: box.envPath }
    )
    resetTokenCache()

    let touchedWebAjax = false
    const rateLimitedFetch = async (url) => {
      if (url.startsWith('https://www.pixiv.net/ajax/')) {
        touchedWebAjax = true
      }
      if (url.startsWith('https://oauth.secure.pixiv.net/auth/token')) {
        return makeJsonResponse(200, {
          access_token: 'acc_ok',
          refresh_token: 'rt_net_test_123',
          expires_in: 3600,
        })
      }
      if (url.startsWith('https://app-api.pixiv.net/')) {
        return makeJsonResponse(429, { error: 'rate limited' })
      }
      throw new Error(`unexpected url ${url}`)
    }

    await assert.rejects(() => init('666', { fetchImpl: rateLimitedFetch }), /429|限流/)
    assert.equal(touchedWebAjax, false)
  } finally {
    resetTokenCache()
    restoreEnv(snap)
    reloadConfig()
    box.cleanup()
  }
})

test('exported fetchArtworkList() and getOriginalUrls() support both App API and Cookie-only modes', async () => {
  const snap = snapshotEnv()
  const box = createTestSandbox()
  try {
    for (const k of ENV_KEYS) delete process.env[k]
    process.env.PIXIV_ENV_FILE = box.envPath
    saveEnvConfig(
      {
        PIXIV_REFRESH_TOKEN: 'rt_exports_123',
        PIXIV_COOKIE: '',
        PIXIV_MAX_RETRY: 1,
        PIXIV_RETRY_DELAY: 10,
      },
      { envFilePath: box.envPath }
    )
    resetTokenCache()

    const appFetch = async (url) => {
      if (url.startsWith('https://oauth.secure.pixiv.net/auth/token')) {
        return makeJsonResponse(200, {
          access_token: 'acc_exports',
          refresh_token: 'rt_exports_123',
          expires_in: 3600,
        })
      }
      if (url.includes('/v1/user/illusts') && url.includes('type=illust')) {
        return makeJsonResponse(200, { illusts: [{ id: 11 }, { id: 12 }], next_url: null })
      }
      if (url.includes('/v1/user/illusts') && url.includes('type=manga')) {
        return makeJsonResponse(200, { illusts: [{ id: 12 }, { id: 13 }], next_url: null })
      }
      if (url === 'https://app-api.pixiv.net/v1/illust/detail?illust_id=12') {
        return makeJsonResponse(200, {
          illust: {
            id: 12,
            type: 'illust',
            meta_single_page: {},
            meta_pages: [
              { image_urls: { original: 'https://i.pximg.net/12_p0.png' } },
              { image_urls: { original: 'https://i.pximg.net/12_p1.png' } },
            ],
          },
        })
      }
      throw new Error(`unexpected app url ${url}`)
    }

    const ids = await fetchArtworkList('555', { fetchImpl: appFetch })
    assert.deepEqual(ids, ['11', '12', '13'])

    const parsed = await getOriginalUrls('12', { fetchImpl: appFetch })
    assert.equal(parsed.type, 'image')
    assert.deepEqual(parsed.urls, [
      'https://i.pximg.net/12_p0.png',
      'https://i.pximg.net/12_p1.png',
    ])

    // Cookie-only mode
    saveEnvConfig(
      {
        PIXIV_REFRESH_TOKEN: '',
        PIXIV_COOKIE: 'PHPSESSID=12345678_abcdef0123456789',
      },
      { envFilePath: box.envPath }
    )
    resetTokenCache()

    const webFetch = async (url) => {
      if (url === 'https://www.pixiv.net/ajax/user/555/profile/all') {
        return makeJsonResponse(200, {
          error: false,
          body: { illusts: { '21': null }, manga: { '22': null } },
        })
      }
      if (url === 'https://www.pixiv.net/ajax/illust/21') {
        return makeJsonResponse(200, {
          error: false,
          body: {
            illustType: 0,
            pageCount: 2,
            urls: { original: 'https://i.pximg.net/21_p0.jpg' },
          },
        })
      }
      throw new Error(`unexpected web url ${url}`)
    }

    assert.deepEqual(await fetchArtworkList('555', { fetchImpl: webFetch }), ['21', '22'])
    const webParsed = await getOriginalUrls('21', { fetchImpl: webFetch })
    assert.deepEqual(webParsed, {
      type: 'image',
      urls: ['https://i.pximg.net/21_p0.jpg', 'https://i.pximg.net/21_p1.jpg'],
    })
  } finally {
    resetTokenCache()
    restoreEnv(snap)
    reloadConfig()
    box.cleanup()
  }
})

test('App API HTTP 400 OAuth JSON error triggers forced refresh once and falls back to Cookie if still rejected', async () => {
  const snap = snapshotEnv()
  const box = createTestSandbox()
  try {
    for (const k of ENV_KEYS) delete process.env[k]
    process.env.PIXIV_ENV_FILE = box.envPath
    saveEnvConfig(
      {
        PIXIV_REFRESH_TOKEN: 'rt_http400_oauth',
        PIXIV_COOKIE: 'PHPSESSID=12345678_abcdef0123456789',
        PIXIV_OUTPUT_DIR: box.outputDir,
        PIXIV_MAX_RETRY: 1,
        PIXIV_RETRY_DELAY: 10,
      },
      { envFilePath: box.envPath }
    )
    resetTokenCache()

    // Case A: First HTTP 400 OAuth error recovers after forced refresh
    let oauthCalls = 0
    let appCalls = 0
    const recoverFetch = async (url) => {
      if (url.startsWith('https://oauth.secure.pixiv.net/auth/token')) {
        oauthCalls++
        return makeJsonResponse(200, {
          access_token: `acc_400_${oauthCalls}`,
          refresh_token: 'rt_http400_oauth',
          expires_in: 3600,
        })
      }
      if (url.includes('/v1/user/illusts') && url.includes('type=illust')) {
        appCalls++
        if (appCalls === 1) {
          return makeJsonResponse(400, {
            error: {
              message:
                'Error occurred at the OAuth process. Please check your Access Token to fix this.',
            },
          })
        }
        return makeJsonResponse(200, { illusts: [], next_url: null })
      }
      if (url.includes('/v1/user/illusts') && url.includes('type=manga')) {
        return makeJsonResponse(200, { illusts: [], next_url: null })
      }
      throw new Error(`unexpected url ${url}`)
    }

    const resA = await init('4001', { fetchImpl: recoverFetch })
    assert.equal(resA.authMode, 'app')
    assert.equal(oauthCalls, 2)

    // Case B: Persistent HTTP 400 OAuth error falls back to Cookie web channel
    resetTokenCache()
    const fallbackFetch = async (url) => {
      if (url.startsWith('https://oauth.secure.pixiv.net/auth/token')) {
        return makeJsonResponse(200, {
          access_token: 'acc_always_400',
          refresh_token: 'rt_http400_oauth',
          expires_in: 3600,
        })
      }
      if (url.startsWith('https://app-api.pixiv.net/')) {
        return makeJsonResponse(400, {
          error: {
            message:
              'Error occurred at the OAuth process. Please check your Access Token to fix this.',
          },
        })
      }
      if (url === 'https://www.pixiv.net/ajax/user/4002/profile/all') {
        return makeJsonResponse(200, {
          error: false,
          body: { illusts: {}, manga: {} },
        })
      }
      throw new Error(`unexpected url ${url}`)
    }

    const resB = await init('4002', { fetchImpl: fallbackFetch })
    assert.equal(resB.authMode, 'cookie')
  } finally {
    resetTokenCache()
    restoreEnv(snap)
    reloadConfig()
    box.cleanup()
  }
})
