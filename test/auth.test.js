import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

import { config, reloadConfig, saveEnvConfig } from '../config.js'
import {
  APP_USER_AGENT,
  buildAuthHeaders,
  buildAppApiHeaders,
  createPkceLoginSession,
  extractAuthCode,
  exchangeCodeForToken,
  getAccessToken,
  resetTokenCache,
  isAuthError,
  createAuthError,
  createNetworkError,
  resolveAuthMode,
  checkAuthStatus,
} from '../auth.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const repoRoot = path.resolve(__dirname, '..')

function makeJsonResponse(status, body) {
  return {
    ok: status >= 200 && status < 300,
    status,
    async json() {
      return body
    },
    async text() {
      return JSON.stringify(body)
    },
  }
}

function createIsolatedEnv() {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'pixiv-auth-test-'))
  const envPath = path.join(dir, '.env.local')
  return {
    dir,
    envPath,
    cleanup() {
      rmSync(dir, { recursive: true, force: true })
    },
  }
}

const ENV_KEYS = ['PIXIV_ENV_FILE', 'PIXIV_REFRESH_TOKEN', 'PIXIV_COOKIE', 'PIXIV_PROXY']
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

test('createPkceLoginSession generates S256 challenge and official login URL', () => {
  const session = createPkceLoginSession()
  const expectedChallenge = createHash('sha256')
    .update(session.codeVerifier)
    .digest('base64url')

  assert.equal(session.codeChallenge, expectedChallenge)
  assert.ok(session.loginUrl.startsWith('https://app-api.pixiv.net/web/v1/login?'))
  const u = new URL(session.loginUrl)
  assert.equal(u.searchParams.get('code_challenge'), session.codeChallenge)
  assert.equal(u.searchParams.get('code_challenge_method'), 'S256')
  assert.equal(u.searchParams.get('client'), 'pixiv-android')
})

test('extractAuthCode extracts code from pixiv://, https callback URL, and raw code', () => {
  assert.equal(
    extractAuthCode('pixiv://account/login?code=abc123&via=login'),
    'abc123'
  )
  assert.equal(
    extractAuthCode(
      'https://app-api.pixiv.net/web/v1/users/auth/pixiv/callback?state=s&code=xyz789'
    ),
    'xyz789'
  )
  assert.equal(extractAuthCode('  raw_code_999  '), 'raw_code_999')
  assert.throws(() => extractAuthCode('   '), /授权码|code/i)
})

test('buildAuthHeaders computes valid X-Client-Time and X-Client-Hash MD5', () => {
  const fixedDate = new Date('2026-12-04T00:00:00.000Z')
  const headers = buildAuthHeaders(fixedDate)
  assert.equal(headers['User-Agent'], APP_USER_AGENT)
  assert.equal(headers['X-Client-Time'], '2026-12-04T00:00:00+00:00')
  const expectedHash = createHash('md5')
    .update(
      '2026-12-04T00:00:00+00:0028c1fdd170a5204386cb1313c7077b34f83e4aaf4aa829ce78c231e05b0bae2c'
    )
    .digest('hex')
  assert.equal(headers['X-Client-Hash'], expectedHash)

  const apiHeaders = buildAppApiHeaders('acc_123')
  assert.equal(apiHeaders.Authorization, 'Bearer acc_123')
  assert.equal(apiHeaders['User-Agent'], APP_USER_AGENT)
})

test('exchangeCodeForToken posts authorization_code and returns tokens', async () => {
  let captured
  const mockFetch = async (url, init) => {
    captured = { url, init }
    return makeJsonResponse(200, {
      access_token: 'acc_new',
      refresh_token: 'ref_new',
      expires_in: 3600,
      user: { id: '42', name: 'Tester', account: 'tester' },
    })
  }

  const res = await exchangeCodeForToken(
    'pixiv://account/login?code=mycode&via=login',
    'verifier_123',
    { fetchImpl: mockFetch }
  )
  assert.equal(captured.url, 'https://oauth.secure.pixiv.net/auth/token')
  assert.equal(captured.init.method, 'POST')
  assert.match(captured.init.body, /grant_type=authorization_code/)
  assert.match(captured.init.body, /code=mycode/)
  assert.match(captured.init.body, /code_verifier=verifier_123/)
  assert.equal(res.accessToken, 'acc_new')
  assert.equal(res.refreshToken, 'ref_new')
  assert.equal(res.expiresIn, 3600)
  assert.equal(res.user.name, 'Tester')
})

test('getAccessToken caches, deduplicates concurrent refreshes, invalidates on config change, and persists rotated token when locally managed', async () => {
  const snap = snapshotEnv()
  const iso = createIsolatedEnv()
  try {
    for (const k of ENV_KEYS) delete process.env[k]
    process.env.PIXIV_ENV_FILE = iso.envPath
    saveEnvConfig(
      { PIXIV_REFRESH_TOKEN: 'rt_initial_1234567890', PIXIV_COOKIE: '' },
      { envFilePath: iso.envPath }
    )
    resetTokenCache()

    let callCount = 0
    const mockFetch = async () => {
      callCount++
      await new Promise((r) => setTimeout(r, 15))
      if (callCount === 1) {
        return makeJsonResponse(200, {
          access_token: 'acc_first',
          refresh_token: 'rt_rotated_9876543210',
          expires_in: 3600,
        })
      }
      return makeJsonResponse(200, {
        access_token: 'acc_second',
        refresh_token: config.REFRESH_TOKEN,
        expires_in: 3600,
      })
    }

    // Concurrent calls should share a single OAuth request
    const [t1, t2] = await Promise.all([
      getAccessToken({ fetchImpl: mockFetch }),
      getAccessToken({ fetchImpl: mockFetch }),
    ])
    assert.equal(t1, 'acc_first')
    assert.equal(t2, 'acc_first')
    assert.equal(callCount, 1)

    // Rotated refresh_token persisted to .env.local and updated in memory
    assert.equal(config.REFRESH_TOKEN, 'rt_rotated_9876543210')
    assert.match(
      readFileSync(iso.envPath, 'utf-8'),
      /PIXIV_REFRESH_TOKEN=rt_rotated_9876543210/
    )

    // Cached token reused without another fetch
    const t3 = await getAccessToken({ fetchImpl: mockFetch })
    assert.equal(t3, 'acc_first')
    assert.equal(callCount, 1)

    // Hot-swapping PIXIV_REFRESH_TOKEN invalidates cache
    saveEnvConfig(
      { PIXIV_REFRESH_TOKEN: 'rt_hot_swapped_111111' },
      { envFilePath: iso.envPath }
    )
    const t4 = await getAccessToken({ fetchImpl: mockFetch })
    assert.equal(t4, 'acc_second')
    assert.equal(callCount, 2)
  } finally {
    resetTokenCache()
    restoreEnv(snap)
    reloadConfig()
    iso.cleanup()
  }
})

test('token rotation does NOT create .env.local when PIXIV_REFRESH_TOKEN comes only from external env', () => {
  const iso = createIsolatedEnv()
  try {
    const script = `
      import assert from 'node:assert/strict';
      import { existsSync } from 'node:fs';
      import { config } from './config.js';
      import { getAccessToken } from './auth.js';

      const mockFetch = async () => ({
        ok: true,
        status: 200,
        async json() {
          return {
            access_token: 'acc_ext',
            refresh_token: 'rt_ext_rotated_999',
            expires_in: 3600,
          };
        },
      });

      const token = await getAccessToken({ fetchImpl: mockFetch });
      assert.equal(token, 'acc_ext');
      assert.equal(config.REFRESH_TOKEN, 'rt_ext_rotated_999');
      assert.equal(existsSync(process.env.PIXIV_ENV_FILE), false);
      console.log('EXT_ROTATE_OK');
    `
    const out = execFileSync(process.execPath, ['--input-type=module', '-e', script], {
      cwd: repoRoot,
      env: {
        PATH: process.env.PATH,
        HOME: process.env.HOME,
        PIXIV_ENV_FILE: iso.envPath,
        PIXIV_REFRESH_TOKEN: 'rt_ext_initial_111',
      },
      encoding: 'utf-8',
    })
    assert.match(out, /EXT_ROTATE_OK/)
    assert.equal(existsSync(iso.envPath), false)
  } finally {
    iso.cleanup()
  }
})

test('rotated refresh_token in external-env mode survives subsequent reloadConfig and saveEnvConfig of unrelated keys', () => {
  const iso = createIsolatedEnv()
  try {
    const script = `
      import assert from 'node:assert/strict';
      import { readFileSync } from 'node:fs';
      import { config, reloadConfig, saveEnvConfig, isRefreshTokenManagedByLocalEnv } from './config.js';
      import { getAccessToken } from './auth.js';

      const mockFetch = async () => ({
        ok: true,
        status: 200,
        async json() {
          return {
            access_token: 'acc_ext_v2',
            refresh_token: 'rt_ext_rotated_v2',
            expires_in: 3600,
          };
        },
      });

      await getAccessToken({ fetchImpl: mockFetch });
      assert.equal(config.REFRESH_TOKEN, 'rt_ext_rotated_v2');
      assert.equal(isRefreshTokenManagedByLocalEnv(), false);

      // Subsequent reloadConfig() must NOT revert config.REFRESH_TOKEN to rt_ext_old
      reloadConfig();
      assert.equal(config.REFRESH_TOKEN, 'rt_ext_rotated_v2');

      // Saving an unrelated key (PIXIV_PROXY) must NOT revert config.REFRESH_TOKEN or persist rotated token to disk
      saveEnvConfig({ PIXIV_PROXY: '' });
      assert.equal(config.REFRESH_TOKEN, 'rt_ext_rotated_v2');
      assert.equal(isRefreshTokenManagedByLocalEnv(), false);
      const envContent = readFileSync(process.env.PIXIV_ENV_FILE, 'utf-8');
      assert.equal(envContent.includes('rt_ext_rotated_v2'), false);
      console.log('ROTATE_SURVIVES_RELOAD_OK');
    `
    const out = execFileSync(process.execPath, ['--input-type=module', '-e', script], {
      cwd: repoRoot,
      env: {
        PATH: process.env.PATH,
        HOME: process.env.HOME,
        PIXIV_ENV_FILE: iso.envPath,
        PIXIV_REFRESH_TOKEN: 'rt_ext_old',
      },
      encoding: 'utf-8',
    })
    assert.match(out, /ROTATE_SURVIVES_RELOAD_OK/)
  } finally {
    iso.cleanup()
  }
})

test('resolveAuthMode falls back to cookie on authError, but rethrows network/429 errors without falling back', async () => {
  const snap = snapshotEnv()
  const iso = createIsolatedEnv()
  try {
    for (const k of ENV_KEYS) delete process.env[k]
    process.env.PIXIV_ENV_FILE = iso.envPath
    saveEnvConfig(
      {
        PIXIV_REFRESH_TOKEN: 'rt_bad_token',
        PIXIV_COOKIE: '12345678_abcdef0123456789xyz',
      },
      { envFilePath: iso.envPath }
    )
    resetTokenCache()

    // 1. Auth error (400 invalid_grant) -> falls back to cookie
    const authFailFetch = async () =>
      makeJsonResponse(400, {
        has_error: true,
        errors: { system: { message: 'Invalid refresh token', code: 1508 } },
        error: 'invalid_grant',
      })
    const fallbackRes = await resolveAuthMode({ fetchImpl: authFailFetch })
    assert.equal(fallbackRes.mode, 'cookie')
    assert.ok(fallbackRes.fallbackReason)

    // 2. Network error -> must NOT fall back to cookie
    const netFailFetch = async () => {
      throw new TypeError('fetch failed')
    }
    await assert.rejects(
      () => resolveAuthMode({ fetchImpl: netFailFetch }),
      (err) => {
        assert.equal(isAuthError(err), false)
        assert.equal(err.networkError, true)
        return true
      }
    )

    // 3. HTTP 429 rate limit -> must NOT fall back to cookie
    const rateLimitFetch = async () => makeJsonResponse(429, { error: 'rate_limited' })
    await assert.rejects(
      () => resolveAuthMode({ fetchImpl: rateLimitFetch }),
      (err) => {
        assert.equal(isAuthError(err), false)
        assert.match(err.message, /429|限流/)
        return true
      }
    )

    // 4. Cookie-only configuration -> returns cookie directly
    saveEnvConfig(
      { PIXIV_REFRESH_TOKEN: '', PIXIV_COOKIE: '12345678_abcdef0123456789xyz' },
      { envFilePath: iso.envPath }
    )
    const cookieOnly = await resolveAuthMode({ fetchImpl: netFailFetch })
    assert.equal(cookieOnly.mode, 'cookie')

    // Helper checks
    assert.equal(isAuthError(createAuthError('bad')), true)
    assert.equal(isAuthError(createNetworkError('net')), false)
  } finally {
    resetTokenCache()
    restoreEnv(snap)
    reloadConfig()
    iso.cleanup()
  }
})

test('checkAuthStatus independently reports refreshToken and cookie health', async () => {
  const snap = snapshotEnv()
  const iso = createIsolatedEnv()
  try {
    for (const k of ENV_KEYS) delete process.env[k]
    process.env.PIXIV_ENV_FILE = iso.envPath
    saveEnvConfig(
      {
        PIXIV_REFRESH_TOKEN: 'rt_good_123456',
        PIXIV_COOKIE: 'PHPSESSID=12345678_abcdef0123456789',
      },
      { envFilePath: iso.envPath }
    )
    resetTokenCache()

    const mockFetch = async (url) => {
      if (url.startsWith('https://oauth.secure.pixiv.net/auth/token')) {
        return makeJsonResponse(200, {
          access_token: 'acc_ok',
          refresh_token: 'rt_good_123456',
          expires_in: 3600,
          user: { id: '777', name: 'PixivUser' },
        })
      }
      if (url.includes('www.pixiv.net/ajax/')) {
        return makeJsonResponse(200, {
          error: false,
          body: { isPremium: false },
        })
      }
      throw new Error(`unexpected url ${url}`)
    }

    const status = await checkAuthStatus({ fetchImpl: mockFetch })
    assert.equal(status.refreshToken.configured, true)
    assert.equal(status.refreshToken.ok, true)
    assert.match(status.refreshToken.user || '', /PixivUser/)
    assert.equal(status.cookie.configured, true)
    assert.equal(status.cookie.ok, true)
  } finally {
    resetTokenCache()
    restoreEnv(snap)
    reloadConfig()
    iso.cleanup()
  }
})
