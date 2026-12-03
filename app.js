/**
 * app.js —— 一体化入口（推荐的启动方式）
 * ------------------------------------------------------------------
 * 用户只需要一行命令即可使用本项目的全部功能：
 *
 *   npm start                打开引导式主菜单
 *   node app.js <画师UID>    直接下载指定画师的所有作品（Refresh Token 优先，Cookie 自动降级）
 *   node app.js login        通过 OAuth2 PKCE 获取 Refresh Token
 *   node app.js check        检测当前 Refresh Token 与 Cookie 可用状态
 *   node app.js web-setup    启动临时手机/局域网网页配置页（避免 Termux 粘贴截断）
 *   node app.js server       直接启动 Web API 服务（含 /setup 配置页）
 *   node app.js setup        直接进入完整命令行配置向导
 *   node app.js -h           查看帮助
 */

import { createInterface } from 'node:readline/promises'
import { pathToFileURL } from 'node:url'

import { assertConfigValid } from './config.js'
import { checkAuthStatus } from './auth.js'
import {
  runSetupWizard,
  runCredentialWizard,
  runPkceLoginWizard,
} from './setup.js'
import { startWebSetupServer } from './web-setup.js'
import { init } from './main.js'
import { startServer } from './server.js'

/** 检查配置是否已完整可用（至少配置了一种格式合法的凭证），只返回布尔值，不抛出异常 */
function isConfigured() {
  try {
    assertConfigValid()
    return true
  } catch {
    return false
  }
}

/** 打印精简的命令行帮助（`node app.js -h` / `--help` 时展示） */
function printHelp() {
  console.log(`
Pixiv 批量下载脚本 —— 一行命令启动（Refresh Token 优先 + Cookie 自动降级）
==================================================
用法：
  npm start                打开引导式主菜单（推荐，新手直接用这个即可）
  node app.js <画师UID>    直接下载指定画师的所有作品（未配置会先引导配置）
  node app.js login        OAuth2 PKCE 引导获取长期 Refresh Token
  node app.js check        检测当前 Refresh Token 与 Cookie 的可用状态
  node app.js web-setup    启动临时网页配置页（手机浏览器或局域网电脑粘贴，避免 Termux 粘贴截断）
  node app.js server       直接启动 Web API 服务（同时提供 /setup 配置页）
  node app.js setup        直接进入完整命令行配置向导
  node app.js -h           查看本帮助

首次使用直接运行 npm start 即可：支持命令行向导或网页快速配置，保存后立即在当前进程生效，
无需重启或每次重新输入。

更多说明（双凭证降级、Termux 避坑指南、参数含义、常见报错排查）请查看 README.md。
==================================================
`)
}

/**
 * 启动临时网页配置页（带一次性随机 PIN），保存后实时热更新内存配置，按回车关闭返回
 */
export async function runWebSetupSession(existingRl, deps = {}) {
  const { startWebSetupServer: startWebSetup = startWebSetupServer } = deps
  const rl =
    existingRl ||
    createInterface({ input: process.stdin, output: process.stdout })

  let session = null
  try {
    session = await startWebSetup()
    console.log('\n==================================================')
    console.log(' 网页快速配置已启动（支持粘贴超长 Cookie / Refresh Token）')
    console.log('==================================================')
    console.log(`一次性访问 PIN：${session.pin}`)
    console.log('请在手机浏览器或同一 Wi-Fi 下的电脑浏览器打开以下任一链接：')
    for (const url of session.urls) {
      console.log(`  -> ${url}`)
    }
    console.log('\n在网页中点击「保存配置并立即生效」后即可回来按回车关闭本配置页。')

    await rl.question('\n配置完成后请按回车键关闭网页配置服务...')
  } finally {
    if (session) {
      await session.close()
      console.log('网页配置服务已关闭。')
    }
    if (!existingRl) {
      rl.close()
    }
  }
}

/**
 * 检测当前 Refresh Token 与 Cookie 的可用状态并格式化输出
 */
export async function runAuthCheck(deps = {}) {
  const { checkAuthStatus: checkStatus = checkAuthStatus } = deps
  console.log('\n正在检测当前登录凭证状态...')
  const status = await checkStatus()

  console.log('\n==================================================')
  console.log(' 当前登录凭证检测结果')
  console.log('==================================================')

  if (!status.refreshToken.configured) {
    console.log('  Refresh Token（优先 / App API）：未配置')
  } else if (status.refreshToken.ok) {
    const userText = status.refreshToken.user
      ? `（${status.refreshToken.user}）`
      : ''
    console.log(`  Refresh Token（优先 / App API）：✅ 可用${userText}`)
  } else {
    console.log(
      `  Refresh Token（优先 / App API）：❌ 不可用（${status.refreshToken.error || '未知原因'}）`
    )
  }

  if (!status.cookie.configured) {
    console.log('  Cookie（降级 / 网页接口）      ：未配置')
  } else if (status.cookie.ok) {
    console.log('  Cookie（降级 / 网页接口）      ：✅ 可用')
  } else {
    console.log(
      `  Cookie（降级 / 网页接口）      ：❌ 不可用（${status.cookie.error || '未知原因'}）`
    )
  }

  console.log('==================================================')
  return status
}

/**
 * 首次未配置引导：提供「命令行向导」与「网页快速配置」二选一，避免 Termux 强制长文本粘贴
 */
export async function ensureConfigured(rl, deps = {}) {
  if (isConfigured()) return

  const {
    runSetupWizard: runCliSetup = runSetupWizard,
    runWebSetupSession: runWebSetup = runWebSetupSession,
  } = deps

  console.log('检测到尚未配置登录凭证，请选择配置方式：')
  console.log(
    '  1. 命令行向导配置（支持 Refresh Token / 短 PHPSESSID / @clip / @file / @login）'
  )
  console.log(
    '  2. 网页快速配置（在手机浏览器或局域网电脑粘贴，避免 Termux 粘贴截断）'
  )

  while (true) {
    const choice = (await rl.question('请选择配置方式 [1]: ')).trim() || '1'
    if (choice === '1') {
      await runCliSetup(rl)
      return
    }
    if (choice === '2') {
      await runWebSetup(rl)
      if (!isConfigured()) {
        console.log('⚠️  当前仍未检测到有效凭证，可稍后在菜单中继续配置。')
      }
      return
    }
    console.log('⚠️  无效选项，请输入 1 或 2')
  }
}

/**
 * 功能主菜单：循环展示 7 个选项，直到用户选择退出或启动 Web API 服务。
 */
async function runMenuLoop(rl) {
  while (true) {
    console.log('\n==================================================')
    console.log(' Pixiv 批量下载脚本 —— 主菜单')
    console.log('==================================================')
    console.log('  1. 下载画师作品（自动优先 Refresh Token，不可用时降级 Cookie）')
    console.log('  2. 快速更新凭证（命令行粘贴 / @clip / @file / @login）')
    console.log('  3. 网页配置凭证（手机浏览器或局域网电脑打开，避免 Termux 粘贴失败）')
    console.log('  4. 检测当前登录状态（检查 Refresh Token 与 Cookie 可用性）')
    console.log('  5. 启动 Web API 服务（供快捷指令/远程调用）')
    console.log('  6. 完整重新配置参数（代理、目录、并发数等全部选项）')
    console.log('  7. 退出')
    console.log('==================================================')

    const choice = (await rl.question('请输入选项数字 [1]: ')).trim() || '1'

    if (choice === '1') {
      const artistId = (await rl.question('请输入画师 UID: ')).trim()
      if (!artistId) {
        console.log('⚠️  未输入 UID，请重新选择')
        continue
      }
      try {
        await init(artistId)
      } catch (err) {
        console.error('[下载出错]', err.message || err)
        console.error(
          '提示：可选择菜单「4. 检测当前登录状态」排查，或选择「2/3」更新凭证，详见 README.md。'
        )
      }
      continue
    }

    if (choice === '2') {
      await runCredentialWizard(rl)
      continue
    }

    if (choice === '3') {
      await runWebSetupSession(rl)
      continue
    }

    if (choice === '4') {
      await runAuthCheck()
      continue
    }

    if (choice === '5') {
      console.log('\n正在启动 Web API 服务，按 Ctrl+C 可停止...\n')
      rl.close()
      startServer()
      return
    }

    if (choice === '6') {
      await runSetupWizard(rl)
      continue
    }

    if (choice === '7') {
      console.log('已退出。')
      rl.close()
      return
    }

    console.log('⚠️  无效选项，请输入 1~7 之间的数字')
  }
}

async function main() {
  const arg = process.argv[2]

  if (arg === '-h' || arg === '--help') {
    printHelp()
    return
  }

  if (arg === 'check') {
    await runAuthCheck()
    return
  }

  const rl = createInterface({ input: process.stdin, output: process.stdout })

  if (arg === 'setup') {
    await runSetupWizard(rl)
    rl.close()
    return
  }

  if (arg === 'login') {
    await runPkceLoginWizard(rl)
    rl.close()
    return
  }

  if (arg === 'web-setup') {
    await runWebSetupSession(rl)
    rl.close()
    return
  }

  if (arg === 'server') {
    await ensureConfigured(rl)
    rl.close()
    startServer()
    return
  }

  if (arg) {
    await ensureConfigured(rl)
    try {
      await init(arg)
    } finally {
      rl.close()
    }
    return
  }

  console.log('👋 欢迎使用 Pixiv 批量下载脚本！')
  await ensureConfigured(rl)
  await runMenuLoop(rl)
}

const isDirectRun =
  process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href
if (isDirectRun) {
  main().catch((err) => {
    console.error('[致命错误]', err.message || err)
    process.exit(1)
  })
}
