import type { Context, Session } from '@luckylillia-dev/plugin-sdk'
import type {} from '@luckylillia-dev/plugin-puppeteer'
import { Config } from './config.js'
import { extractMessageText } from './message.js'
import { sendPreviewShot } from './sender.js'
import { registerZhihuTools } from './tools.js'
import { captureZhihuTarget, createWarmState, detectZhihuTargets, type ZhihuTarget } from './zhihu.js'

export { Config }
export { detectZhihuTargets } from './zhihu.js'
export const name = 'zhihu-preview'
export const inject = ['bots', 'commands', 'std:http', 'puppeteer']

const MAX_HISTORY = 5000

export function apply(ctx: Context, config: Config): void {
  const logger = ctx.logger(name)
  const controller = new AbortController()
  const { signal } = controller
  const warmState = createWarmState()
  // AI tools for the Harness plugin, when it is installed
  registerZhihuTools(ctx, config, warmState, signal)
  const history = new Map<string, number>()
  const inFlight = new Set<string>()
  const tasks = new Set<Promise<void>>()

  ctx.effect(() => async () => {
    controller.abort()
    history.clear()
    inFlight.clear()
    await Promise.allSettled([...tasks])
    tasks.clear()
  })

  function cacheKey(session: Session, target: ZhihuTarget): string {
    return JSON.stringify([session.bot.sid, session.isDirect, session.channelId ?? session.userId ?? '', target.key])
  }

  function pruneHistory(now: number): void {
    const ttl = config.cooldown * 1000
    if (ttl <= 0) {
      history.clear()
      return
    }
    for (const [key, timestamp] of history) {
      if (now - timestamp >= ttl) history.delete(key)
    }
  }

  function isCoolingDown(key: string): boolean {
    if (config.cooldown <= 0) return false
    pruneHistory(Date.now())
    return history.has(key)
  }

  function recordCooldown(key: string): void {
    if (config.cooldown <= 0) return
    history.delete(key)
    history.set(key, Date.now())
    if (history.size > MAX_HISTORY) {
      const oldest = history.keys().next().value
      if (oldest !== undefined) history.delete(oldest)
    }
  }

  async function preview(session: Session, target: ZhihuTarget, bypassCooldown: boolean): Promise<boolean> {
    const key = cacheKey(session, target)
    if (inFlight.has(key)) return true
    if (!bypassCooldown && isCoolingDown(key)) return false

    inFlight.add(key)
    try {
      const shot = await captureZhihuTarget({ ctx, config, warmState, signal }, target)
      if (!shot || signal.aborted) {
        logger.debug('未能生成知乎预览：%s', target.url)
        return false
      }
      await sendPreviewShot(ctx, session, target.url, config.linkText, shot, {
        prefix: `zhihu_${target.kind}`,
        loggerName: name,
        signal,
      })
      recordCooldown(key)
      return true
    } finally {
      inFlight.delete(key)
    }
  }

  ctx.on('bot/message', async (session, next) => {
    if (config.autoPreview && session.channelId && session.userId !== session.selfId) {
      const text = extractMessageText(session)
      if (/zhihu\.com\//i.test(text)) {
        const targets: ZhihuTarget[] = []
        for (const target of detectZhihuTargets(text)) {
          if (targets.length >= config.maxPerMessage) break
          const key = cacheKey(session, target)
          if (!inFlight.has(key) && !isCoolingDown(key)) targets.push(target)
        }
        if (targets.length) {
          const job = (async () => {
            for (const target of targets) {
              if (signal.aborted) break
              await preview(session, target, false).catch(error => {
                if (!signal.aborted) logger.warn('自动预览知乎链接失败 %s：%o', target.url, error)
              })
            }
          })()
          tasks.add(job)
          void job.finally(() => tasks.delete(job))
        }
      }
    }
    return next()
  })

  ctx.command('zhihupreview <url:text>', '预览知乎链接（问题 / 回答 / 专栏）')
    .alias('知乎预览')
    .action(async ({ session }, url: string) => {
      if (!url?.trim()) return '请在指令后附上知乎链接。'
      const targets = detectZhihuTargets(url)
      if (!targets.length) return '没有识别到支持的知乎链接。'
      const target = targets[0]
      const ok = await preview(session, target, true).catch(error => {
        if (!signal.aborted) logger.warn('手动预览知乎链接失败 %s：%o', target.url, error)
        return false
      })
      if (!ok) return '知乎预览生成失败，可能是页面打不开或需要配置登录 Cookie。'
    })
}
