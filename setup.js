/**
 * setup.js —— 交互式配置向导（支持双凭证、Termux 无截断输入与即时热更新）
 * ------------------------------------------------------------------
 * 运行方式：`npm run setup`（或 `node setup.js`）
 *
 * 亮点特性：
 * 1. 支持同时配置 PIXIV_REFRESH_TOKEN（优先，长期有效）与 PIXIV_COOKIE（降级备用），
 *    二者至少填写一项即可。
 * 2. 彻底规避 Termux 终端长文本粘贴截断：
 *    - Cookie 支持直接填写短 PHPSESSID（约 40 字符，自动补全为 PHPSESSID=...）
 *    - 支持 `@clip` 直接调用 termux-clipboard-get 读取手机剪贴板
 *    - 支持 `@file:<路径>` 从本地文件读取（如 `@file:/sdcard/Download/cookie.txt`）
 *    - Refresh Token 支持 `@login` 直接触发 OAuth PKCE 登录引导
 * 3. 保存 `.env.local` 后立即调用 `saveEnvConfig()` 同步刷新内存配置与代理，无需重启进程。
 */

import { createInterface } from 'node:readline/promises'
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

import {
  config,
  normalizeCookie,
  normalizeRefreshToken,
  normalizeProxyUrl,
  hasRefreshToken,
  hasCookie,
  saveEnvConfig,
} from './config.js'
import { createPkceLoginSession, exchangeCodeForToken } from './auth.js'

/** 把敏感凭证打码展示，避免在终端历史/日志里完整暴露 */
export function maskSecret(value) {
  if (!value) return ''
  if (value.length <= 16) return '******'
  return `${value.slice(0, 8)}...${value.slice(-6)}`
}

function defaultReadClipboard() {
  return execFileSync('termux-clipboard-get', [], {
    encoding: 'utf-8',
    timeout: 5000,
    stdio: ['ignore', 'pipe', 'pipe'],
  })
}

function expandHomePath(filePath) {
  if (filePath.startsWith('~/') || filePath === '~') {
    return path.join(os.homedir(), filePath.slice(1))
  }
  return path.resolve(filePath)
}

/**
 * 解析命令行特殊输入语法：
 * - `@clip`：读取 Android Termux 系统剪贴板（绕过终端粘贴缓冲区截断）
 * - `@file:<路径>`：从指定文本文件读取内容
 * - 其他普通文本：去除首尾空白直接返回
 */
export function resolveSpecialInput(rawInput, deps = {}) {
  const {
    readClipboard = defaultReadClipboard,
    readFileSyncImpl = readFileSync,
  } = deps

  const trimmed = String(rawInput ?? '').trim()
  if (!trimmed) return ''

  if (/^@clip$/i.test(trimmed)) {
    try {
      const content = String(readClipboard() ?? '').trim()
      if (!content) {
        throw new Error('剪贴板为空，请先复制内容再输入 @clip')
      }
      return content
    } catch (err) {
      if (err.message?.includes('剪贴板为空')) throw err
      throw new Error(
        `读取 Termux 剪贴板失败（请先安装 Termux:API App 并运行 \`pkg install termux-api\`，或改用 @file:<路径> / 网页配置页）：${err.message || err}`
      )
    }
  }

  if (/^@file:/i.test(trimmed)) {
    const rawPath = trimmed.slice(6).trim()
    if (!rawPath) {
      throw new Error('请在 @file: 后填写文件路径，例如 @file:/sdcard/Download/cookie.txt')
    }
    const targetPath = expandHomePath(rawPath)
    try {
      const content = String(readFileSyncImpl(targetPath, 'utf-8') ?? '').trim()
      if (!content) {
        throw new Error(`文件内容为空：${targetPath}`)
      }
      return content
    } catch (err) {
      if (err.message?.startsWith('文件内容为空')) throw err
      throw new Error(`读取文件失败（文件不存在或无权限）：${targetPath} - ${err.message || err}`)
    }
  }

  return trimmed
}

/** 若保存配置覆盖了启动时存在的外部环境变量，打印醒目提醒 */
function warnOverwrittenExternalKeys(overwrittenExternalKeys) {
  if (!overwrittenExternalKeys || overwrittenExternalKeys.length === 0) return
  console.warn(
    `\n⚠️  注意：以下环境变量在当前终端启动前已由外部设置：${overwrittenExternalKeys.join(', ')}\n` +
      '   新配置已在当前进程立即生效并写入 .env.local；但下次重启时外部环境变量会再次覆盖 .env.local，\n' +
      '   如需永久生效请同步修改或清除终端里的同名环境变量。'
  )
}

/**
 * OAuth2 PKCE 登录引导：生成登录链接，粘贴回调 URL 或 code 换取 Refresh Token
 * @returns {Promise<string | null>} 成功返回 refresh_token，取消返回 null
 */
export async function runPkceLoginWizard(existingRl, deps = {}) {
  const { fetchImpl = fetch, envFilePath, persist = true } = deps
  const rl =
    existingRl ||
    createInterface({ input: process.stdin, output: process.stdout })

  try {
    const session = createPkceLoginSession()
    console.log('\n==================================================')
    console.log(' Pixiv OAuth2 (PKCE) 登录获取 Refresh Token')
    console.log('==================================================')
    console.log('1. 请在浏览器中打开以下官方登录链接：')
    console.log(`\n${session.loginUrl}\n`)
    console.log('2. 登录成功后，浏览器会跳转到一个包含 `code=` 的回调地址（如 pixiv://account/login?code=...）。')
    console.log(
      '   提示：若在 Android 手机浏览器被官方 Pixiv App 拦截或卡住，建议在电脑浏览器按 F12 -> Network\n' +
        '   勾选 Preserve log 后搜索 callback 复制 code，或使用 PixEz 等第三方客户端导出 refresh_token。'
    )
    if (process.env.TERMUX_VERSION) {
      console.log('   （Termux 中也可尝试另开会话执行 `termux-open-url "<上面链接>"` 拉起浏览器）')
    }

    while (true) {
      const answer = (
        await rl.question('\n请粘贴回调链接或 code（直接回车取消）: ')
      ).trim()
      if (!answer) {
        console.log('已取消 PKCE 登录。')
        return null
      }

      try {
        const result = await exchangeCodeForToken(answer, session.codeVerifier, {
          fetchImpl,
        })
        if (!result.refreshToken) {
          throw new Error('OAuth 响应未包含 refresh_token，请重试')
        }

        if (persist) {
          const { overwrittenExternalKeys } = saveEnvConfig(
            { PIXIV_REFRESH_TOKEN: result.refreshToken },
            { envFilePath }
          )
          warnOverwrittenExternalKeys(overwrittenExternalKeys)
        }

        const userLabel = result.user?.name ? `（账号：${result.user.name}）` : ''
        console.log(`✅ Refresh Token 获取成功${userLabel}！`)
        return result.refreshToken
      } catch (err) {
        console.log(`⚠️  换取 Token 失败：${err.message || err}`)
        console.log('   （授权码有效期极短，如果已过期请取消后重新生成链接）')
      }
    }
  } finally {
    if (!existingRl) {
      rl.close()
    }
  }
}

function isClearCommand(value) {
  return value === '-' || /^clear$/i.test(value)
}

/** 交互式输入 Refresh Token 与 Cookie（二者至少保留/配置一项） */
async function promptCredentials(rl, deps = {}) {
  let refreshToken = hasRefreshToken() ? config.REFRESH_TOKEN : ''
  let cookie = hasCookie() ? config.COOKIE : ''

  while (true) {
    // 1. Refresh Token（推荐，可选）
    console.log('\n【凭证 1/2】Pixiv Refresh Token（推荐，长期有效，自动刷新，免折腾 Cookie）')
    console.log(
      '支持直接粘贴 | 输入 @login 走登录引导 | 输入 @clip 读剪贴板 | 输入 @file:<路径> 读文件 | 输入 clear 清空'
    )
    while (true) {
      const masked = maskSecret(refreshToken)
      const answer = (
        await rl.question(
          `Refresh Token${masked ? `（当前：${masked}，回车保留）` : '（留空跳过，将使用 Cookie）'}: `
        )
      ).trim()

      if (!answer) {
        break
      }
      if (isClearCommand(answer)) {
        refreshToken = ''
        console.log('已清空 Refresh Token。')
        break
      }
      if (/^@login$/i.test(answer)) {
        const obtained = await runPkceLoginWizard(rl, { ...deps, persist: false })
        if (obtained) {
          refreshToken = obtained
        }
        break
      }

      try {
        const resolved = resolveSpecialInput(answer, deps)
        refreshToken = normalizeRefreshToken(resolved)
        break
      } catch (err) {
        console.log(`⚠️  ${err.message}`)
      }
    }

    // 2. Cookie / PHPSESSID（降级备用，可选）
    console.log('\n【凭证 2/2】Pixiv Cookie 或仅 PHPSESSID（作为 Refresh Token 不可用时的自动降级备用）')
    console.log(
      'Termux 提示：建议只粘贴 40 位左右的 PHPSESSID 值（会自动补全为 PHPSESSID=...），\n' +
        '或使用 @clip / @file:/sdcard/Download/cookie.txt / 网页配置页，避免终端长文本截断；输入 clear 清空'
    )
    while (true) {
      const masked = maskSecret(cookie)
      const answer = (
        await rl.question(
          `Cookie / PHPSESSID${masked ? `（当前：${masked}，回车保留）` : '（留空跳过）'}: `
        )
      ).trim()

      if (!answer) {
        break
      }
      if (isClearCommand(answer)) {
        cookie = ''
        console.log('已清空 Cookie。')
        break
      }

      try {
        const resolved = resolveSpecialInput(answer, deps)
        cookie = normalizeCookie(resolved)
        break
      } catch (err) {
        console.log(`⚠️  ${err.message}`)
      }
    }

    if (refreshToken || cookie) {
      return { refreshToken, cookie }
    }

    console.log('\n⚠️  Refresh Token 和 Cookie 不能同时为空，请至少配置其中一项！')
  }
}

/**
 * 精简凭证向导：只更新 Refresh Token、Cookie 与可选代理，保留目录/并发数等原有配置，并立即热更新内存
 */
export async function runCredentialWizard(existingRl, deps = {}) {
  const { envFilePath } = deps
  console.log('==================================================')
  console.log(' Pixiv 快速更新凭证（保存后立即生效，无需重启）')
  console.log(' 直接回车表示保留当前值')
  console.log('==================================================')

  const rl =
    existingRl ||
    createInterface({ input: process.stdin, output: process.stdout })

  try {
    const { refreshToken, cookie } = await promptCredentials(rl, deps)

    let proxy = config.PROXY
    while (true) {
      const proxyDisplay = proxy || '直连（不使用代理）'
      const proxyAnswer = (
        await rl.question(
          `\n代理地址（当前：${proxyDisplay}，回车保留，输入 clear 改为直连）: `
        )
      ).trim()

      if (!proxyAnswer) {
        break
      }
      if (isClearCommand(proxyAnswer)) {
        proxy = ''
        break
      }
      try {
        proxy = normalizeProxyUrl(proxyAnswer)
        break
      } catch (err) {
        console.log(`⚠️  ${err.message}`)
      }
    }

    const { overwrittenExternalKeys } = saveEnvConfig(
      {
        PIXIV_REFRESH_TOKEN: refreshToken,
        PIXIV_COOKIE: cookie,
        PIXIV_PROXY: proxy,
      },
      { envFilePath }
    )
    warnOverwrittenExternalKeys(overwrittenExternalKeys)

    console.log('\n✅ 凭证配置已写入 .env.local 并立即在当前进程生效！')
    return { refreshToken, cookie, proxy }
  } finally {
    if (!existingRl) {
      rl.close()
    }
  }
}

/**
 * 完整交互式配置向导：覆盖双凭证、代理、保存目录、并发数、重试参数与 Web 服务端口/Token
 */
export async function runSetupWizard(existingRl, deps = {}) {
  const { envFilePath } = deps
  console.log('==================================================')
  console.log(' Pixiv Node 下载脚本 —— 交互式配置向导')
  console.log(' 直接回车表示保留 [] 中展示的当前值，保存后立即生效')
  console.log('==================================================')

  const rl =
    existingRl ||
    createInterface({ input: process.stdin, output: process.stdout })

  try {
    // 1. 凭证（Refresh Token 与 Cookie 至少配置其一）
    const { refreshToken, cookie } = await promptCredentials(rl, deps)

    // 2. 网络代理
    console.log('\n【网络代理】')
    console.log(
      '判断方法：浏览器【不开代理】能否直接打开 https://www.pixiv.net ？\n' +
        '如果打不开（中国大陆网络环境常见），需要配置代理，否则请求会报 `fetch failed`。'
    )
    const needProxyDefault = config.PROXY ? 'y' : 'n'
    const needProxyAnswer =
      (
        await rl.question(
          `是否需要通过代理访问 Pixiv？(y/n) [${needProxyDefault}]: `
        )
      )
        .trim()
        .toLowerCase() || needProxyDefault

    let proxy = ''
    if (needProxyAnswer === 'y' || needProxyAnswer === 'yes') {
      const proxyDefault = config.PROXY || 'http://127.0.0.1:7890'
      while (true) {
        const rawProxy =
          (await rl.question(`请输入代理地址 [${proxyDefault}]: `)).trim() ||
          proxyDefault
        try {
          proxy = normalizeProxyUrl(rawProxy)
          break
        } catch (err) {
          console.log(`⚠️  ${err.message}`)
        }
      }
    }

    // 3. 下载保存目录
    console.log('\n【下载保存目录】')
    console.log(
      '支持绝对路径（Windows 如 D:/PixivDownloads，Termux 如 /sdcard/Download/Pixiv）或相对路径'
    )
    const outputDir =
      (await rl.question(`保存目录 [${config.OUTPUT_DIR}]: `)).trim() ||
      config.OUTPUT_DIR

    // 4. 最大并发下载数
    console.log('\n【最大并发下载数】')
    console.log('数值越大速度越快，但过高容易触发 429 限流，建议 2~6')
    const concurrencyAnswer = (
      await rl.question(`并发数 [${config.CONCURRENCY}]: `)
    ).trim()
    const concurrency = concurrencyAnswer
      ? Number(concurrencyAnswer)
      : config.CONCURRENCY

    // 5. 失败重试次数
    console.log('\n【请求/下载失败时的最大重试次数】')
    const maxRetryAnswer = (
      await rl.question(`重试次数 [${config.MAX_RETRY}]: `)
    ).trim()
    const maxRetry = maxRetryAnswer ? Number(maxRetryAnswer) : config.MAX_RETRY

    // 6. 429 限流等待时间
    console.log('\n【触发 429 限流后的等待时间（毫秒）】')
    const retryDelayAnswer = (
      await rl.question(`等待时间(ms) [${config.RETRY_DELAY}]: `)
    ).trim()
    const retryDelay = retryDelayAnswer
      ? Number(retryDelayAnswer)
      : config.RETRY_DELAY

    // 7. Web 服务端口
    console.log('\n【Web 服务监听端口（仅 npm run server / 网页配置需要）】')
    const currentPort = process.env.PORT || '3000'
    const portAnswer = (await rl.question(`端口 [${currentPort}]: `)).trim()
    const port = portAnswer || currentPort

    // 8. API 鉴权 Token
    console.log(
      '\n【Web 服务鉴权 Token（仅 npm run server 需要，留空则 /setup 仅限本机访问）】'
    )
    const currentToken = process.env.API_TOKEN || ''
    const tokenAnswer = (
      await rl.question(
        `Token（留空则不校验）${currentToken ? '（回车保留当前值）' : ''}: `
      )
    ).trim()
    const apiToken = tokenAnswer || currentToken

    const { overwrittenExternalKeys } = saveEnvConfig(
      {
        PIXIV_REFRESH_TOKEN: refreshToken,
        PIXIV_COOKIE: cookie,
        PIXIV_PROXY: proxy,
        PIXIV_OUTPUT_DIR: outputDir,
        PIXIV_CONCURRENCY: concurrency,
        PIXIV_MAX_RETRY: maxRetry,
        PIXIV_RETRY_DELAY: retryDelay,
        PORT: port,
        API_TOKEN: apiToken,
      },
      { envFilePath }
    )
    warnOverwrittenExternalKeys(overwrittenExternalKeys)

    console.log(
      '\n✅ 配置已保存到 .env.local 并立即生效！以后无需重复输入，直接运行：\n'
    )
    console.log('   npm start                   # 引导式主菜单')
    console.log('   node main.js <画师UID>      # 命令行直接抓取并下载')
    console.log('   npm run check               # 检测当前登录状态')
    console.log('   npm run web-setup           # 网页快速更新凭证\n')

    return {
      refreshToken,
      cookie,
      proxy,
      outputDir,
      concurrency,
      maxRetry,
      retryDelay,
      port,
      apiToken,
    }
  } finally {
    if (!existingRl) {
      rl.close()
    }
  }
}

const isDirectRun =
  process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href
if (isDirectRun) {
  runSetupWizard().catch((err) => {
    console.error('配置向导出错：', err)
    process.exit(1)
  })
}
