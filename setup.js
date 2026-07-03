/**
 * setup.js —— 交互式配置向导
 * ------------------------------------------------------------------
 * 运行方式：`npm run setup`（或 `node setup.js`）
 *
 * 按提示逐项输入 Cookie、代理地址、下载目录、并发数等参数，
 * 向导会把这些内容写入本地的 `.env.local` 文件（不会被 git 追踪，见 .gitignore）。
 *
 * 之后运行 `node main.js <UID>` 或 `npm run server` 时，config.js 会自动读取
 * `.env.local` 里的值，不需要每次都重新设置环境变量或修改代码。
 *
 * 本向导可以反复运行来修改配置：已经配置过的值会作为默认值展示在 [] 里，
 * 直接回车即可保留原值，不需要每次都重新输入完整内容。
 */

import { createInterface } from 'node:readline/promises'
import { writeFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { config } from './config.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const envPath = path.join(__dirname, '.env.local')

/** 判断某个 Cookie 值是否还是「未配置」的占位状态 */
function isPlaceholderCookie(value) {
  return !value || value.includes('请在此处粘贴登录后的完整 Cookie 字符串')
}

/** 把 Cookie 打码后展示，避免在终端历史/日志里完整暴露敏感信息 */
function maskCookie(value) {
  if (isPlaceholderCookie(value)) return ''
  if (value.length <= 16) return '******'
  return `${value.slice(0, 8)}...${value.slice(-6)}`
}

/**
 * 交互式配置向导主体逻辑，导出后可以被 app.js 等其他入口复用（例如首次运行时自动调用），
 * 也可以通过本文件被直接运行（`node setup.js` / `npm run setup`）触发。
 * @param {import('node:readline/promises').Interface} [existingRl] 复用外部已经创建好的 readline 接口
 *   （app.js 的菜单也需要用到 readline，传入同一个实例可以避免重复创建/关闭导致的冲突）
 */
export async function runSetupWizard(existingRl) {
  console.log('==================================================')
  console.log(' Pixiv Node 下载脚本 —— 交互式配置向导')
  console.log(' 直接回车表示保留 [] 中展示的当前值')
  console.log('==================================================')

  const rl =
    existingRl ||
    createInterface({ input: process.stdin, output: process.stdout })

  try {
    // 1. Cookie（必填，且不断重新询问直到给出有效值）
    console.log('\n【1/8】Cookie（必填）')
    console.log(
      '获取方式：浏览器登录 pixiv.net -> F12 打开开发者工具 -> Network 面板 -> ' +
        '刷新页面 -> 任选一个发往 www.pixiv.net 的请求 -> 复制 Request Headers 里的 Cookie 字段完整内容'
    )
    let cookie = ''
    while (isPlaceholderCookie(cookie)) {
      const maskedDefault = maskCookie(config.COOKIE)
      const answer = await rl.question(
        `请粘贴完整 Cookie${maskedDefault ? `（当前：${maskedDefault}，回车保留）` : ''}: `
      )
      const trimmed = answer.trim()
      cookie =
        trimmed || (isPlaceholderCookie(config.COOKIE) ? '' : config.COOKIE)

      if (isPlaceholderCookie(cookie)) {
        console.log('⚠️  Cookie 不能为空，请重新粘贴')
        continue
      }
      if (/[^\x00-\xFF]/.test(cookie)) {
        console.log(
          '⚠️  Cookie 里包含非 ASCII 字符（可能粘贴错误，例如混入了中文提示文字），请重新复制'
        )
        cookie = ''
      }
    }

    // 2. 是否需要代理
    console.log('\n【2/8】网络代理')
    console.log(
      '判断方法：浏览器【不开代理】能否直接打开 https://www.pixiv.net ？\n' +
        '如果打不开（中国大陆网络环境下的常见情况），必须配置代理，否则请求会报 `fetch failed`。'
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
      proxy =
        (await rl.question(`请输入代理地址 [${proxyDefault}]: `)).trim() ||
        proxyDefault
    }

    // 3. 下载保存目录
    console.log('\n【3/8】下载保存目录')
    console.log(
      '支持绝对路径（Windows 如 D:/PixivDownloads，Termux 如 /sdcard/Download/Pixiv）或相对路径'
    )
    const outputDir =
      (await rl.question(`保存目录 [${config.OUTPUT_DIR}]: `)).trim() ||
      config.OUTPUT_DIR

    // 4. 最大并发下载数
    console.log('\n【4/8】最大并发下载数')
    console.log(
      '数值越大速度越快，但过高容易触发 429 限流甚至被临时封禁，建议 2~6'
    )
    const concurrencyAnswer = (
      await rl.question(`并发数 [${config.CONCURRENCY}]: `)
    ).trim()
    const concurrency = concurrencyAnswer
      ? Number(concurrencyAnswer)
      : config.CONCURRENCY

    // 5. 失败重试次数
    console.log('\n【5/8】请求/下载失败时的最大重试次数')
    const maxRetryAnswer = (
      await rl.question(`重试次数 [${config.MAX_RETRY}]: `)
    ).trim()
    const maxRetry = maxRetryAnswer ? Number(maxRetryAnswer) : config.MAX_RETRY

    // 6. 429 限流等待时间
    console.log('\n【6/8】触发 429 限流后的等待时间（毫秒）')
    const retryDelayAnswer = (
      await rl.question(`等待时间(ms) [${config.RETRY_DELAY}]: `)
    ).trim()
    const retryDelay = retryDelayAnswer
      ? Number(retryDelayAnswer)
      : config.RETRY_DELAY

    // 7. Web 服务端口（仅 server.js 使用，main.js 命令行模式用不到，可直接回车跳过）
    console.log(
      '\n【7/8】Web 服务监听端口（仅 npm run server 需要，命令行模式可直接回车跳过）'
    )
    const currentPort = process.env.PORT || '3000'
    const portAnswer = (await rl.question(`端口 [${currentPort}]: `)).trim()
    const port = portAnswer || currentPort

    // 8. API 鉴权 Token（仅 server.js 使用）
    console.log(
      '\n【8/8】Web 服务鉴权 Token（仅 npm run server 需要，留空则不校验，仅建议本地/内网使用）'
    )
    const currentToken = process.env.API_TOKEN || ''
    const tokenAnswer = (
      await rl.question(
        `Token（留空则不校验）${currentToken ? '（回车保留当前值）' : ''}: `
      )
    ).trim()
    const apiToken = tokenAnswer || currentToken

    const lines = [
      '# 由 setup.js 交互式向导生成，不会被 git 追踪（见 .gitignore），可以放心填写真实的 Cookie/代理地址',
      `# 最后更新时间：${new Date().toLocaleString('zh-CN')}`,
      `PIXIV_COOKIE=${cookie}`,
      `PIXIV_PROXY=${proxy}`,
      `PIXIV_OUTPUT_DIR=${outputDir}`,
      `PIXIV_CONCURRENCY=${concurrency}`,
      `PIXIV_MAX_RETRY=${maxRetry}`,
      `PIXIV_RETRY_DELAY=${retryDelay}`,
      `PORT=${port}`,
      `API_TOKEN=${apiToken}`,
      '',
    ]

    await writeFile(envPath, lines.join('\n'), 'utf-8')

    console.log(
      '\n✅ 配置已保存到 .env.local，以后无需再重复输入参数，直接运行：\n'
    )
    console.log('   node main.js <画师UID>     # 命令行直接抓取并下载')
    console.log('   npm run server              # 以 Web API 形式启动\n')
    console.log(
      '如需修改配置，随时重新运行 `npm run setup` 即可，已有值会作为默认值展示。'
    )

    return {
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
    // 只关闭自己创建的 readline 实例，如果是外部传入的（来自 app.js 菜单）就交回调用方自己关闭
    if (!existingRl) {
      rl.close()
    }
  }
}

/**
 * CLI 入口：仅当本文件被直接运行时才执行（`node setup.js` / `npm run setup`），
 * 被 app.js 等其他模块 import 时不会自动触发，避免副作用。
 */
const isDirectRun =
  process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href
if (isDirectRun) {
  runSetupWizard().catch((err) => {
    console.error('配置向导出错：', err)
    process.exit(1)
  })
}
