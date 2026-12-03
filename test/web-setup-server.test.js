import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import { EventEmitter } from 'node:events'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { config, reloadConfig, saveEnvConfig } from '../config.js'
import { resetTokenCache } from '../auth.js'
import {
  ALLOWED_WEB_SETUP_KEYS,
  isLoopbackAddress,
  createWebSetupHandler,
  startWebSetupServer,
} from '../web-setup.js'
import { startServer } from '../server.js'

function httpReq({ port, method = 'GET', path: reqPath, headers = {}, body }) {
  return new Promise((resolve, reject) => {
    const payload =
      body === undefined
        ? undefined
        : typeof body === 'string'
          ? body
          : JSON.stringify(body)
    const reqHeaders = { ...headers }
    if (payload !== undefined && !reqHeaders['Content-Type']) {
      reqHeaders['Content-Type'] = 'application/json'
    }
    if (payload !== undefined) {
      reqHeaders['Content-Length'] = Buffer.byteLength(payload)
    }
    const req = http.request(
      { host: '127.0.0.1', port, method, path: reqPath, headers: reqHeaders },
      (res) => {
        let raw = ''
        res.on('data', (chunk) => (raw += chunk))
        res.on('end', () => {
          let json = null
          try {
            json = JSON.parse(raw)
          } catch {}
          resolve({ status: res.statusCode, headers: res.headers, text: raw, json })
        })
      }
    )
    req.on('error', reject)
    if (payload !== undefined) req.write(payload)
    req.end()
  })
}

function createSandbox() {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'pixiv-websetup-test-'))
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
  'PIXIV_PROXY',
  'PIXIV_OUTPUT_DIR',
  'API_TOKEN',
  'PORT',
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

test('isLoopbackAddress and ALLOWED_WEB_SETUP_KEYS match security spec', () => {
  assert.deepEqual(ALLOWED_WEB_SETUP_KEYS, [
    'PIXIV_REFRESH_TOKEN',
    'PIXIV_COOKIE',
    'PIXIV_PROXY',
  ])
  assert.equal(isLoopbackAddress('127.0.0.1'), true)
  assert.equal(isLoopbackAddress('::1'), true)
  assert.equal(isLoopbackAddress('::ffff:127.0.0.1'), true)
  assert.equal(isLoopbackAddress('192.168.1.50'), false)
  assert.equal(isLoopbackAddress('::ffff:192.168.1.50'), false)
  assert.equal(isLoopbackAddress(''), false)
})

test('PIN-mode web setup enforces PIN, supports 3500-char Cookie, ignores non-whitelisted fields, and supports explicit clear', async () => {
  const snap = snapshotEnv()
  const box = createSandbox()
  let webSetup = null
  try {
    for (const k of ENV_KEYS) delete process.env[k]
    process.env.PIXIV_ENV_FILE = box.envPath
    saveEnvConfig(
      {
        PIXIV_REFRESH_TOKEN: 'rt_secret_should_not_leak_in_html',
        PIXIV_COOKIE: 'PHPSESSID=12345678_secret_not_in_html',
        PIXIV_PROXY: '',
        PIXIV_OUTPUT_DIR: box.outputDir,
      },
      { envFilePath: box.envPath }
    )

    const mockFetch = async (url) => {
      if (url.startsWith('https://oauth.secure.pixiv.net/auth/token')) {
        return {
          ok: true,
          status: 200,
          async json() {
            return {
              access_token: 'acc_test',
              refresh_token: config.REFRESH_TOKEN,
              expires_in: 3600,
              user: { id: '7', name: 'WebTester' },
            }
          },
        }
      }
      return {
        ok: true,
        status: 200,
        async json() {
          return { error: false, body: { isPremium: false } }
        },
      }
    }

    webSetup = await startWebSetupServer({
      port: 0,
      host: '127.0.0.1',
      envFilePath: box.envPath,
      fetchImpl: mockFetch,
    })

    // Missing or wrong PIN -> 403
    assert.equal((await httpReq({ port: webSetup.port, path: '/setup' })).status, 403)
    assert.equal(
      (await httpReq({ port: webSetup.port, path: '/setup?pin=wrongpin' })).status,
      403
    )
    assert.equal(
      (
        await httpReq({
          port: webSetup.port,
          method: 'POST',
          path: '/setup',
          body: { PIXIV_COOKIE: 'a=1' },
        })
      ).status,
      403
    )
    assert.equal(
      (
        await httpReq({
          port: webSetup.port,
          method: 'POST',
          path: '/auth/test?pin=wrongpin',
        })
      ).status,
      403
    )

    // Valid PIN -> GET /setup returns 200 HTML without leaking plaintext secrets
    const page = await httpReq({
      port: webSetup.port,
      path: `/setup?pin=${webSetup.pin}`,
    })
    assert.equal(page.status, 200)
    assert.match(page.headers['content-type'], /text\/html/)
    assert.equal(page.text.includes('rt_secret_should_not_leak_in_html'), false)
    assert.equal(page.text.includes('12345678_secret_not_in_html'), false)

    // POST /setup with 3500-char Cookie + proxy + disallowed fields
    const longCookie = `PHPSESSID=12345678_abcdef0123456789; pad=${'z'.repeat(3500)}`
    const saveRes = await httpReq({
      port: webSetup.port,
      method: 'POST',
      path: `/setup?pin=${webSetup.pin}`,
      body: {
        PIXIV_COOKIE: longCookie,
        PIXIV_PROXY: 'http://127.0.0.1:7890',
        PIXIV_OUTPUT_DIR: '/tmp/hacked-output',
        API_TOKEN: 'hacked-token',
        PORT: '9999',
      },
    })
    assert.equal(saveRes.status, 200)
    assert.equal(config.COOKIE, longCookie)
    assert.equal(config.PROXY, 'http://127.0.0.1:7890')
    assert.equal(config.OUTPUT_DIR, box.outputDir)
    const envRaw = readFileSync(box.envPath, 'utf-8')
    assert.equal(envRaw.includes('/tmp/hacked-output'), false)
    assert.equal(envRaw.includes('hacked-token'), false)

    // POST /auth/test with valid PIN succeeds
    const testRes = await httpReq({
      port: webSetup.port,
      method: 'POST',
      path: `/auth/test?pin=${webSetup.pin}`,
    })
    assert.equal(testRes.status, 200)
    assert.equal(testRes.json.refreshToken.ok, true)
    assert.equal(testRes.json.cookie.ok, true)

    // Explicit clear flags clear corresponding fields
    const clearRes = await httpReq({
      port: webSetup.port,
      method: 'POST',
      path: `/setup?pin=${webSetup.pin}`,
      body: {
        clearRefreshToken: true,
        clearProxy: true,
      },
    })
    assert.equal(clearRes.status, 200)
    assert.equal(config.REFRESH_TOKEN, '')
    assert.equal(config.PROXY, '')
    assert.equal(config.COOKIE, longCookie)
  } finally {
    if (webSetup) await webSetup.close()
    resetTokenCache()
    restoreEnv(snap)
    reloadConfig()
    box.cleanup()
  }
})

test('server.js mode enforces loopback-only without API_TOKEN, Bearer auth with API_TOKEN, and preserves /download + /status with authMode', async () => {
  const snap = snapshotEnv()
  const box = createSandbox()
  let serverNoToken = null
  let serverWithToken = null
  try {
    for (const k of ENV_KEYS) delete process.env[k]
    process.env.PIXIV_ENV_FILE = box.envPath
    saveEnvConfig(
      {
        PIXIV_REFRESH_TOKEN: '',
        PIXIV_COOKIE: 'PHPSESSID=12345678_server_test_0123',
        PIXIV_PROXY: '',
        PIXIV_OUTPUT_DIR: box.outputDir,
      },
      { envFilePath: box.envPath }
    )
    resetTokenCache()

    // 1. Direct handler check: non-loopback rejected when API_TOKEN is unset
    const handler = createWebSetupHandler({
      mode: 'server',
      getApiToken: () => '',
      envFilePath: box.envPath,
    })
    const fakeReq = Object.assign(new EventEmitter(), {
      method: 'GET',
      url: '/setup',
      headers: { host: '192.168.1.2:3000' },
      socket: { remoteAddress: '192.168.1.50' },
    })
    let capturedStatus = 0
    const fakeRes = {
      writeHead(code) {
        capturedStatus = code
      },
      end() {},
    }
    const handled = await handler(
      fakeReq,
      fakeRes,
      new URL('/setup', 'http://192.168.1.2:3000')
    )
    assert.equal(handled, true)
    assert.equal(capturedStatus, 403)

    // 2. Live server without API_TOKEN: loopback GET/POST /setup works
    const mockFetch = async (url) => {
      if (url === 'https://www.pixiv.net/ajax/user/42/profile/all') {
        return {
          ok: true,
          status: 200,
          async json() {
            return { error: false, body: { illusts: {}, manga: {} } }
          },
        }
      }
      return {
        ok: true,
        status: 200,
        async json() {
          return { error: false, body: { isPremium: false } }
        },
      }
    }

    serverNoToken = startServer(0, {
      apiToken: '',
      envFilePath: box.envPath,
      fetchImpl: mockFetch,
    })
    await new Promise((r) => serverNoToken.once('listening', r))
    const port1 = serverNoToken.address().port

    assert.equal((await httpReq({ port: port1, path: '/setup' })).status, 200)
    const dlRes = await httpReq({
      port: port1,
      method: 'POST',
      path: '/download',
      body: { artistId: '42' },
    })
    assert.equal(dlRes.status, 202)
    assert.ok(dlRes.json.taskId)

    // Wait briefly for background task to complete and check /status includes authMode
    let statusRes
    for (let i = 0; i < 20; i++) {
      statusRes = await httpReq({
        port: port1,
        path: `/status/${dlRes.json.taskId}`,
      })
      if (statusRes.json.status === 'done' || statusRes.json.status === 'error') break
      await new Promise((r) => setTimeout(r, 10))
    }
    assert.equal(statusRes.status, 200)
    assert.equal(statusRes.json.status, 'done')
    assert.equal(statusRes.json.authMode, 'cookie')

    // 3. Live server WITH API_TOKEN
    serverWithToken = startServer(0, {
      apiToken: 'super-secret-token',
      envFilePath: box.envPath,
      fetchImpl: mockFetch,
    })
    await new Promise((r) => serverWithToken.once('listening', r))
    const port2 = serverWithToken.address().port

    // GET /setup serves static HTML shell without revealing current config state
    const shell = await httpReq({ port: port2, path: '/setup' })
    assert.equal(shell.status, 200)
    assert.match(shell.text, /API_TOKEN/i)
    assert.equal(shell.text.includes('12345678_server_test_0123'), false)

    // Protected endpoints reject missing Bearer token with 401
    assert.equal((await httpReq({ port: port2, path: '/setup/status' })).status, 401)
    assert.equal(
      (
        await httpReq({
          port: port2,
          method: 'POST',
          path: '/setup',
          body: { PIXIV_PROXY: '' },
        })
      ).status,
      401
    )
    assert.equal(
      (await httpReq({ port: port2, method: 'POST', path: '/auth/test' })).status,
      401
    )

    // Protected endpoints succeed with valid Bearer token
    const authHeaders = { Authorization: 'Bearer super-secret-token' }
    const stOk = await httpReq({
      port: port2,
      path: '/setup/status',
      headers: authHeaders,
    })
    assert.equal(stOk.status, 200)
    assert.equal(stOk.json.cookieConfigured, true)

    const saveOk = await httpReq({
      port: port2,
      method: 'POST',
      path: '/setup',
      headers: authHeaders,
      body: { PIXIV_COOKIE: '98765432_updated_via_bearer' },
    })
    assert.equal(saveOk.status, 200)
    assert.equal(config.COOKIE, 'PHPSESSID=98765432_updated_via_bearer')
  } finally {
    if (serverNoToken) await new Promise((r) => serverNoToken.close(r))
    if (serverWithToken) await new Promise((r) => serverWithToken.close(r))
    resetTokenCache()
    restoreEnv(snap)
    reloadConfig()
    box.cleanup()
  }
})
