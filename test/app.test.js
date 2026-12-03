import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { reloadConfig, saveEnvConfig } from '../config.js'
import { ensureConfigured, runAuthCheck, runWebSetupSession } from '../app.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const repoRoot = path.resolve(__dirname, '..')

function createMockRl(answers) {
  const queue = [...answers]
  return {
    async question(prompt) {
      if (queue.length === 0) throw new Error(`rl exhausted at: ${prompt}`)
      return queue.shift()
    },
    close() {},
  }
}

const ENV_KEYS = ['PIXIV_ENV_FILE', 'PIXIV_REFRESH_TOKEN', 'PIXIV_COOKIE']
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

test('ensureConfigured skips when configured and lets user pick CLI wizard or Web setup when unconfigured', async () => {
  const snap = snapshotEnv()
  const dir = mkdtempSync(path.join(os.tmpdir(), 'pixiv-app-test-'))
  const envPath = path.join(dir, '.env.local')
  try {
    for (const k of ENV_KEYS) delete process.env[k]
    process.env.PIXIV_ENV_FILE = envPath
    reloadConfig({ envFilePath: envPath })

    // Choice "1" -> calls runSetupWizard
    let called = []
    await ensureConfigured(createMockRl(['1']), {
      runSetupWizard: async () => {
        called.push('cli')
        saveEnvConfig({ PIXIV_REFRESH_TOKEN: 'rt_cli_ok_123' }, { envFilePath: envPath })
      },
      runWebSetupSession: async () => {
        called.push('web')
      },
    })
    assert.deepEqual(called, ['cli'])

    // Already configured -> calls neither
    called = []
    await ensureConfigured(createMockRl([]), {
      runSetupWizard: async () => called.push('cli'),
      runWebSetupSession: async () => called.push('web'),
    })
    assert.deepEqual(called, [])

    // Reset unconfigured -> Choice "2" -> calls runWebSetupSession
    saveEnvConfig({ PIXIV_REFRESH_TOKEN: '', PIXIV_COOKIE: '' }, { envFilePath: envPath })
    called = []
    await ensureConfigured(createMockRl(['2']), {
      runSetupWizard: async () => called.push('cli'),
      runWebSetupSession: async () => {
        called.push('web')
        saveEnvConfig({ PIXIV_COOKIE: '12345678_abcdef0123456789xyz' }, { envFilePath: envPath })
      },
    })
    assert.deepEqual(called, ['web'])
  } finally {
    restoreEnv(snap)
    reloadConfig()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('runWebSetupSession starts and closes temporary web setup server on user prompt', async () => {
  let closed = false
  await runWebSetupSession(createMockRl(['']), {
    startWebSetupServer: async () => ({
      port: 12345,
      pin: 'abcd1234',
      urls: ['http://127.0.0.1:12345/setup?pin=abcd1234'],
      async close() {
        closed = true
      },
    }),
  })
  assert.equal(closed, true)
})

test('runAuthCheck calls checkAuthStatus and returns structured status', async () => {
  const expected = {
    refreshToken: { configured: true, ok: true, user: 'Alice ID: 1' },
    cookie: { configured: true, ok: false, error: 'Cookie 已过期' },
  }
  const res = await runAuthCheck({
    checkAuthStatus: async () => expected,
  })
  assert.deepEqual(res, expected)
})

test('CLI `node app.js -h` exits 0 and documents login, check, and web-setup', () => {
  const out = execFileSync(process.execPath, ['app.js', '-h'], {
    cwd: repoRoot,
    encoding: 'utf-8',
  })
  assert.match(out, /login/)
  assert.match(out, /check/)
  assert.match(out, /web-setup/)
  assert.match(out, /README\.md/)
})
