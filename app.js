/**
 * app.js —— 一体化入口（推荐的启动方式）
 * ------------------------------------------------------------------
 * 用户只需要一行命令即可使用本项目的全部功能：
 *
 *   npm start            （等价于 node app.js）
 *
 * 首次运行会自动检测配置是否完整（Cookie 是否已填写、格式是否合法），
 * 如果没有配置好，会自动引导进入「配置向导」，配置完成后紧接着展示「功能菜单」，
 * 全程只需要跟着提示输入，不需要记住任何参数、环境变量或命令行选项。
 *
 * 也保留了免菜单的快捷用法，适合已经配置好、想直接出结果的场景：
 *   node app.js <画师UID>    直接下载指定画师的所有作品（未配置会先引导配置）
 *   node app.js server       直接启动 Web API 服务（未配置会先引导配置）
 *   node app.js setup        直接进入配置向导
 *   node app.js -h           查看帮助
 */

import { createInterface } from 'node:readline/promises'
import { assertConfigValid } from './config.js'
import { runSetupWizard } from './setup.js'
import { init } from './main.js'
import { startServer } from './server.js'

/** 检查配置是否已完整可用（Cookie 已填写且格式合法），只返回布尔值，不抛出异常 */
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
Pixiv 批量下载脚本 —— 一行命令启动
==================================================
用法：
  npm start                打开引导式主菜单（推荐，新手直接用这个即可）
  node app.js <画师UID>    直接下载指定画师的所有作品（未配置会先引导配置）
  node app.js server       直接启动 Web API 服务（未配置会先引导配置）
  node app.js setup        直接进入配置向导
  node app.js -h           查看本帮助

首次使用直接运行 npm start 即可：没有配置过会自动引导你填写 Cookie、
代理等参数并保存到 .env.local，之后每次运行都会自动读取，不需要重复输入。

更多说明（网络环境判断、参数含义、常见报错排查）请查看 USAGE.md。
==================================================
`)
}

/**
 * 功能主菜单：循环展示选项，直到用户选择退出或启动 Web 服务。
 * @param {import('node:readline/promises').Interface} rl
 */
async function runMenuLoop(rl) {
  while (true) {
    console.log('\n==================================================')
    console.log(' Pixiv 批量下载脚本 —— 主菜单')
    console.log('==================================================')
    console.log('  1. 下载画师作品（输入 UID，命令行直接下载）')
    console.log('  2. 启动 Web API 服务（供快捷指令/远程调用）')
    console.log('  3. 重新配置参数（Cookie、代理、并发数等）')
    console.log('  4. 退出')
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
          '提示：可以选择菜单里的「3. 重新配置参数」检查配置，或查看 USAGE.md 排查报错。'
        )
      }
      continue
    }

    if (choice === '2') {
      console.log('\n正在启动 Web API 服务，按 Ctrl+C 可停止...\n')
      rl.close()
      startServer()
      return
    }

    if (choice === '3') {
      await runSetupWizard(rl)
      continue
    }

    if (choice === '4') {
      console.log('已退出。')
      rl.close()
      return
    }

    console.log('⚠️  无效选项，请输入 1、2、3 或 4')
  }
}

async function main() {
  const arg = process.argv[2]

  if (arg === '-h' || arg === '--help') {
    printHelp()
    return
  }

  const rl = createInterface({ input: process.stdin, output: process.stdout })

  // 快捷用法：node app.js setup —— 直接进入配置向导
  if (arg === 'setup') {
    await runSetupWizard(rl)
    rl.close()
    return
  }

  // 快捷用法：node app.js server —— 直接启动 Web API 服务
  if (arg === 'server') {
    if (!isConfigured()) {
      console.log('检测到尚未配置 Cookie 等参数，先引导你完成配置...\n')
      await runSetupWizard(rl)
    }
    rl.close()
    startServer()
    return
  }

  // 快捷用法：node app.js <画师UID> —— 直接下载
  if (arg) {
    if (!isConfigured()) {
      console.log('检测到尚未配置 Cookie 等参数，先引导你完成配置...\n')
      await runSetupWizard(rl)
    }
    try {
      await init(arg)
    } finally {
      rl.close()
    }
    return
  }

  // 不带任何参数：展示完整的引导式体验（推荐给新手的用法，也是 npm start 的默认行为）
  console.log('👋 欢迎使用 Pixiv 批量下载脚本！')
  if (!isConfigured()) {
    console.log('检测到尚未配置 Cookie 等参数，先引导你完成配置...\n')
    await runSetupWizard(rl)
  }
  await runMenuLoop(rl)
}

main().catch((err) => {
  console.error('[致命错误]', err.message || err)
  process.exit(1)
})
