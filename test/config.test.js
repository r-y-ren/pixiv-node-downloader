import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { getGlobalDispatcher, ProxyAgent, Agent } from 'undici'

import {
  config,
  normalizeCookie,
  normalizeRefreshToken,
  hasRefreshToken,
  hasCookie,
  isRefreshTokenManagedByLocalEnv,
  getEnvFilePath,
  reloadConfig,
  saveEnvConfig,
  applyProxyDispatcher,
  assertConfigValid,
  buildHeaders,
} from '../config.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const repoRoot = path.resolve(__dirname, '..')

function createIsolatedEnv() {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'pixiv-config-test-'))
  const envPath = path.join(dir, '.env.local')
  return {
    dir,
    envPath,
    cleanup() {
      rmSync(dir, { recursive: true, force: true })
    },
  }
}

const TRACKED_ENV_KEYS = [
  'PIXIV_ENV_FILE',
  'PIXIV_COOKIE',
  'PIXIV_REFRESH_TOKEN',
  'PIXIV_PROXY',
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'http_proxy',
  'https_proxy',
  'PIXIV_OUTPUT_DIR',
  'PIXIV_CONCURRENCY',
  'PIXIV_MAX_RETRY',
  'PIXIV_RETRY_DELAY',
  'PORT',
  'API_TOKEN',
]

function snapshotEnv() {
  const snap = {}
  for (const key of TRACKED_ENV_KEYS) {
    snap[key] = process.env[key]
  }
  return snap
}

function restoreEnv(snap) {
  for (const key of TRACKED_ENV_KEYS) {
    if (snap[key] === undefined) {
      delete process.env[key]
    } else {
      process.env[key] = snap[key]
    }
  }
}

test('normalizeCookie cleans prefix, newlines, zero-width chars, quotes and expands bare PHPSESSID', () => {
  const raw = '\uFEFF  "Cookie: \u200Bfirst=a=b;\r\n PHPSESSID=12345678_abcdef0123456789; tag="v1""  '
  assert.equal(
    normalizeCookie(raw),
    'first=a=b; PHPSESSID=12345678_abcdef0123456789; tag="v1"'
  )

  assert.equal(
    normalizeCookie('  12345678_abcdef0123456789xyz\r\n'),
    'PHPSESSID=12345678_abcdef0123456789xyz'
  )

  assert.equal(normalizeCookie(''), '')

  assert.throws(
    () => normalizeCookie('PHPSESSID=12345_粘贴错了'),
    /非 ASCII/
  )
})

test('normalizeRefreshToken cleans whitespace, zero-width chars, outer quotes and rejects non-ASCII', () => {
  assert.equal(
    normalizeRefreshToken('\uFEFF "abc_DEF-1234567890\u200B"\r\n'),
    'abc_DEF-1234567890'
  )
  assert.throws(
    () => normalizeRefreshToken('token_含中文'),
    /非 ASCII/
  )
})

test('assertConfigValid accepts refresh_token only, cookie only, or both, and rejects empty', () => {
  const snap = snapshotEnv()
  const iso = createIsolatedEnv()
  try {
    for (const key of TRACKED_ENV_KEYS) delete process.env[key]
    process.env.PIXIV_ENV_FILE = iso.envPath
    reloadConfig({ envFilePath: iso.envPath })

    assert.equal(hasRefreshToken(), false)
    assert.equal(hasCookie(), false)
    assert.throws(() => assertConfigValid(), /未配置有效的登录凭证/)

    saveEnvConfig(
      { PIXIV_REFRESH_TOKEN: 'rt_valid_token_1234567890', PIXIV_COOKIE: '' },
      { envFilePath: iso.envPath }
    )
    assert.equal(hasRefreshToken(), true)
    assert.equal(hasCookie(), false)
    assert.doesNotThrow(() => assertConfigValid())

    saveEnvConfig(
      { PIXIV_REFRESH_TOKEN: '', PIXIV_COOKIE: '12345678_abcdef0123456789xyz' },
      { envFilePath: iso.envPath }
    )
    assert.equal(hasRefreshToken(), false)
    assert.equal(hasCookie(), true)
    assert.equal(config.COOKIE, 'PHPSESSID=12345678_abcdef0123456789xyz')
    assert.doesNotThrow(() => assertConfigValid())
    assert.equal(buildHeaders('api').Cookie, 'PHPSESSID=12345678_abcdef0123456789xyz')
    assert.equal(buildHeaders('image').Cookie, undefined)
  } finally {
    restoreEnv(snap)
    reloadConfig()
    iso.cleanup()
  }
})

test('saveEnvConfig hot-reloads memory, preserves special chars across disk reload, and resets proxy on explicit clear', () => {
  const snap = snapshotEnv()
  const iso = createIsolatedEnv()
  try {
    for (const key of TRACKED_ENV_KEYS) delete process.env[key]
    process.env.PIXIV_ENV_FILE = iso.envPath
    process.env.HTTP_PROXY = 'http://127.0.0.1:9999'
    reloadConfig({ envFilePath: iso.envPath })

    // When PIXIV_PROXY is undefined, falls back to HTTP_PROXY
    assert.equal(config.PROXY, 'http://127.0.0.1:9999')
    assert.ok(getGlobalDispatcher() instanceof ProxyAgent)

    // Save long cookie with =, ;, quotes + proxy
    const trickyCookie = 'first=a=b; PHPSESSID=1_abcdef0123456789; tag="v1"'
    saveEnvConfig(
      {
        PIXIV_COOKIE: trickyCookie,
        PIXIV_PROXY: 'http://127.0.0.1:7890',
        PIXIV_CONCURRENCY: 4,
      },
      { envFilePath: iso.envPath }
    )
    assert.equal(config.COOKIE, trickyCookie)
    assert.equal(config.PROXY, 'http://127.0.0.1:7890')
    assert.equal(config.CONCURRENCY, 4)
    assert.ok(getGlobalDispatcher() instanceof ProxyAgent)

    // Verify disk round-trip keeps cookie intact
    delete process.env.PIXIV_COOKIE
    delete process.env.PIXIV_PROXY
    reloadConfig({ envFilePath: iso.envPath })
    assert.equal(config.COOKIE, trickyCookie)
    assert.equal(config.PROXY, 'http://127.0.0.1:7890')

    // Explicitly clearing PIXIV_PROXY must force direct connection even though HTTP_PROXY is set
    saveEnvConfig({ PIXIV_PROXY: '' }, { envFilePath: iso.envPath })
    assert.equal(config.PROXY, '')
    assert.ok(getGlobalDispatcher() instanceof Agent)
    assert.ok(!(getGlobalDispatcher() instanceof ProxyAgent))

    // Reloading from disk with PIXIV_PROXY= still keeps direct connection
    delete process.env.PIXIV_PROXY
    reloadConfig({ envFilePath: iso.envPath })
    assert.equal(config.PROXY, '')
    assert.match(readFileSync(iso.envPath, 'utf-8'), /^PIXIV_PROXY=$/m)
  } finally {
    restoreEnv(snap)
    applyProxyDispatcher('')
    reloadConfig()
    iso.cleanup()
  }
})

test('external env provenance tracking warns on override and gates isRefreshTokenManagedByLocalEnv', () => {
  const iso = createIsolatedEnv()
  try {
    // Subprocess with external PIXIV_COOKIE and PIXIV_REFRESH_TOKEN (no .env.local yet)
    const script = `
      import assert from 'node:assert/strict';
      import { config, isRefreshTokenManagedByLocalEnv, saveEnvConfig, getEnvFilePath } from './config.js';
      assert.equal(getEnvFilePath(), process.env.PIXIV_ENV_FILE);
      assert.equal(config.REFRESH_TOKEN, 'ext_rt_1234567890');
      assert.equal(isRefreshTokenManagedByLocalEnv(), false);
      const res = saveEnvConfig({ PIXIV_COOKIE: '12345678_abcdef0123456789xyz' });
      assert.ok(res.overwrittenExternalKeys.includes('PIXIV_COOKIE'));
      assert.equal(config.COOKIE, 'PHPSESSID=12345678_abcdef0123456789xyz');
      // After explicitly saving PIXIV_REFRESH_TOKEN to .env.local, it becomes locally managed
      saveEnvConfig({ PIXIV_REFRESH_TOKEN: 'local_rt_9876543210' });
      assert.equal(config.REFRESH_TOKEN, 'local_rt_9876543210');
      assert.equal(isRefreshTokenManagedByLocalEnv(), true);
      saveEnvConfig({ PIXIV_PROXY: '' });
      assert.equal(isRefreshTokenManagedByLocalEnv(), true);
      console.log('PROVENANCE_OK');
    `
    const out = execFileSync(process.execPath, ['--input-type=module', '-e', script], {
      cwd: repoRoot,
      env: {
        ...process.env,
        PIXIV_ENV_FILE: iso.envPath,
        PIXIV_COOKIE: 'old_cookie=1',
        PIXIV_REFRESH_TOKEN: 'ext_rt_1234567890',
      },
      encoding: 'utf-8',
    })
    assert.match(out, /PROVENANCE_OK/)

    // When .env.local already exists with PIXIV_REFRESH_TOKEN and no external env var, managed = true
    writeFileSync(iso.envPath, 'PIXIV_REFRESH_TOKEN=file_rt_1234567890\n', 'utf-8')
    const out2 = execFileSync(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        `import assert from 'node:assert/strict'; import { isRefreshTokenManagedByLocalEnv } from './config.js'; assert.equal(isRefreshTokenManagedByLocalEnv(), true); console.log('LOCAL_OK');`,
      ],
      {
        cwd: repoRoot,
        env: {
          PATH: process.env.PATH,
          HOME: process.env.HOME,
          PIXIV_ENV_FILE: iso.envPath,
        },
        encoding: 'utf-8',
      }
    )
    assert.match(out2, /LOCAL_OK/)
  } finally {
    iso.cleanup()
  }
})

test('invalid PIXIV_PROXY is rejected before writing .env.local and malformed .env.local does not crash startup', () => {
  const snap = snapshotEnv()
  const iso = createIsolatedEnv()
  try {
    for (const key of TRACKED_ENV_KEYS) delete process.env[key]
    process.env.PIXIV_ENV_FILE = iso.envPath
    saveEnvConfig(
      { PIXIV_COOKIE: '12345678_abcdef0123456789xyz', PIXIV_PROXY: 'http://127.0.0.1:7890' },
      { envFilePath: iso.envPath }
    )
    const beforeDisk = readFileSync(iso.envPath, 'utf-8')

    // Missing scheme must fail BEFORE mutating .env.local
    assert.throws(
      () => saveEnvConfig({ PIXIV_PROXY: '127.0.0.1:7890' }, { envFilePath: iso.envPath }),
      /代理地址|协议/
    )
    assert.equal(readFileSync(iso.envPath, 'utf-8'), beforeDisk)
    assert.equal(config.PROXY, 'http://127.0.0.1:7890')

    // Manually corrupted .env.local must NOT crash module import at startup
    writeFileSync(
      iso.envPath,
      'PIXIV_COOKIE=PHPSESSID=12345678_abcdef0123456789\nPIXIV_PROXY=not-a-valid-url\n',
      'utf-8'
    )
    const out = execFileSync(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        `import assert from 'node:assert/strict'; import { config } from './config.js'; assert.equal(config.PROXY, ''); console.log('SURVIVED_BAD_PROXY');`,
      ],
      {
        cwd: repoRoot,
        env: {
          PATH: process.env.PATH,
          HOME: process.env.HOME,
          PIXIV_ENV_FILE: iso.envPath,
        },
        encoding: 'utf-8',
      }
    )
    assert.match(out, /SURVIVED_BAD_PROXY/)
  } finally {
    restoreEnv(snap)
    applyProxyDispatcher('')
    reloadConfig()
    iso.cleanup()
  }
})
