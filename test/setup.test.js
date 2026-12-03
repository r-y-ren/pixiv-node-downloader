import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { config, reloadConfig, saveEnvConfig } from '../config.js'
import {
  resolveSpecialInput,
  maskSecret,
  runPkceLoginWizard,
  runCredentialWizard,
  runSetupWizard,
} from '../setup.js'

function createMockRl(answers) {
  const queue = [...answers]
  return {
    async question(prompt) {
      if (queue.length === 0) {
        throw new Error(`mock rl exhausted at prompt: ${prompt}`)
      }
      return queue.shift()
    },
    close() {},
  }
}

function createIsolatedEnv() {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'pixiv-setup-test-'))
  return {
    dir,
    envPath: path.join(dir, '.env.local'),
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
  'PIXIV_CONCURRENCY',
  'PIXIV_MAX_RETRY',
  'PIXIV_RETRY_DELAY',
  'PORT',
  'API_TOKEN',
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

test('resolveSpecialInput handles raw text, @clip, and @file:<path> with clear errors', () => {
  const box = createIsolatedEnv()
  try {
    assert.equal(resolveSpecialInput('  hello_world  '), 'hello_world')
    assert.equal(maskSecret(''), '')
    assert.equal(maskSecret('short'), '******')
    assert.equal(maskSecret('1234567890abcdefgh'), '12345678...cdefgh')

    // @clip success
    assert.equal(
      resolveSpecialInput('@clip', {
        readClipboard: () => '  PHPSESSID=12345678_abcdef0123456789  \n',
      }),
      'PHPSESSID=12345678_abcdef0123456789'
    )

    // @clip failure mentions termux-api
    assert.throws(
      () =>
        resolveSpecialInput('@clip', {
          readClipboard: () => {
            throw new Error('ENOENT')
          },
        }),
      /termux-api/i
    )

    // @file:<path> success
    const cookieFile = path.join(box.dir, 'cookie.txt')
    writeFileSync(cookieFile, 'PHPSESSID=99999999_filecookie012345\n', 'utf-8')
    assert.equal(
      resolveSpecialInput(`@file:${cookieFile}`),
      'PHPSESSID=99999999_filecookie012345'
    )

    // @file missing
    assert.throws(
      () => resolveSpecialInput(`@file:${path.join(box.dir, 'missing.txt')}`),
      /读取文件失败|不存在/
    )
  } finally {
    box.cleanup()
  }
})

test('runSetupWizard allows refresh_token only, bare PHPSESSID only, retries if both empty, and supports 3000+ char @clip Cookie with live hot reload', async () => {
  const snap = snapshotEnv()
  const box = createIsolatedEnv()
  try {
    for (const k of ENV_KEYS) delete process.env[k]
    process.env.PIXIV_ENV_FILE = box.envPath
    reloadConfig({ envFilePath: box.envPath })

    // Case 1: Both empty first -> re-prompts -> then provides refresh_token only
    const rl1 = createMockRl([
      '', // refresh_token empty
      '', // cookie empty -> triggers re-prompt!
      'rt_only_valid_1234567890', // refresh_token provided
      '', // cookie skipped
      'n', // proxy? n
      '', // output dir default
      '', // concurrency default
      '', // max retry default
      '', // retry delay default
      '', // port default
      '', // api token default
    ])
    await runSetupWizard(rl1, { envFilePath: box.envPath })
    assert.equal(config.REFRESH_TOKEN, 'rt_only_valid_1234567890')
    assert.equal(config.COOKIE, '')

    // Case 2: Bare PHPSESSID only (clearing previous refresh_token via "clear")
    const rl2 = createMockRl([
      'clear', // clear refresh_token
      '12345678_abcdef0123456789xyz', // bare PHPSESSID
      'n', // proxy
      '', // output dir
      '', // concurrency
      '', // max retry
      '', // retry delay
      '', // port
      '', // token
    ])
    await runSetupWizard(rl2, { envFilePath: box.envPath })
    assert.equal(config.REFRESH_TOKEN, '')
    assert.equal(config.COOKIE, 'PHPSESSID=12345678_abcdef0123456789xyz')

    // Case 3: 3200-char Cookie loaded via @clip without truncation
    const longCookie = `PHPSESSID=12345678_abcdef0123456789; padding=${'x'.repeat(3200)}`
    const rl3 = createMockRl([
      '', // keep refresh_token empty
      '@clip', // load huge cookie from clipboard
      'n',
      '',
      '',
      '',
      '',
      '',
      '',
    ])
    await runSetupWizard(rl3, {
      envFilePath: box.envPath,
      readClipboard: () => longCookie,
    })
    assert.equal(config.COOKIE, longCookie)
    assert.equal(config.COOKIE.length, longCookie.length)
    assert.ok(readFileSync(box.envPath, 'utf-8').includes(`PIXIV_COOKIE=${longCookie}`))
  } finally {
    restoreEnv(snap)
    reloadConfig()
    box.cleanup()
  }
})

test('runCredentialWizard supports @login PKCE flow and preserves existing CONCURRENCY and OUTPUT_DIR', async () => {
  const snap = snapshotEnv()
  const box = createIsolatedEnv()
  try {
    for (const k of ENV_KEYS) delete process.env[k]
    process.env.PIXIV_ENV_FILE = box.envPath
    const customDir = path.join(box.dir, 'my-art')
    saveEnvConfig(
      {
        PIXIV_COOKIE: 'PHPSESSID=11111111_oldcookie12345678',
        PIXIV_OUTPUT_DIR: customDir,
        PIXIV_CONCURRENCY: 5,
      },
      { envFilePath: box.envPath }
    )

    const mockFetch = async () => ({
      ok: true,
      status: 200,
      async json() {
        return {
          access_token: 'acc_pkce',
          refresh_token: 'rt_from_pkce_9876543210',
          expires_in: 3600,
          user: { id: '1', name: 'Alice' },
        }
      },
    })

    const rl = createMockRl([
      '@login', // trigger PKCE login wizard
      'pixiv://account/login?code=pkce_code_777&via=login', // callback URL
      '', // keep existing cookie
      '', // keep existing proxy
    ])

    const res = await runCredentialWizard(rl, {
      envFilePath: box.envPath,
      fetchImpl: mockFetch,
    })
    assert.equal(res.refreshToken, 'rt_from_pkce_9876543210')
    assert.equal(config.REFRESH_TOKEN, 'rt_from_pkce_9876543210')
    assert.equal(config.COOKIE, 'PHPSESSID=11111111_oldcookie12345678')
    assert.equal(config.CONCURRENCY, 5)
    assert.equal(config.OUTPUT_DIR, customDir)

    // Direct runPkceLoginWizard cancel returns null
    const rlCancel = createMockRl([''])
    const cancelled = await runPkceLoginWizard(rlCancel, {
      envFilePath: box.envPath,
      fetchImpl: mockFetch,
    })
    assert.equal(cancelled, null)
  } finally {
    restoreEnv(snap)
    reloadConfig()
    box.cleanup()
  }
})

test('setup wizard re-prompts on invalid proxy URL instead of writing corrupted .env.local', async () => {
  const snap = snapshotEnv()
  const box = createIsolatedEnv()
  try {
    for (const k of ENV_KEYS) delete process.env[k]
    process.env.PIXIV_ENV_FILE = box.envPath
    saveEnvConfig(
      { PIXIV_COOKIE: 'PHPSESSID=12345678_abcdef0123456789', PIXIV_PROXY: '' },
      { envFilePath: box.envPath }
    )

    const rl = createMockRl([
      '', // keep refresh_token empty
      '', // keep existing cookie
      '127.0.0.1:7890', // invalid proxy (missing http://) -> re-prompt
      'http://127.0.0.1:7890', // valid proxy
    ])
    const res = await runCredentialWizard(rl, { envFilePath: box.envPath })
    assert.equal(res.proxy, 'http://127.0.0.1:7890')
    assert.equal(config.PROXY, 'http://127.0.0.1:7890')
  } finally {
    restoreEnv(snap)
    reloadConfig()
    box.cleanup()
  }
})
