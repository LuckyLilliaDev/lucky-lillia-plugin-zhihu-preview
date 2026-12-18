import type { Context } from '@luckylillia-dev/plugin-sdk'
import type { Page, PuppeteerApi, Shot } from '@luckylillia-dev/plugin-puppeteer'
import type { Config } from './config.js'

export type ZhihuKind = 'question' | 'answer' | 'zhuanlan'

export interface ZhihuTarget {
  kind: ZhihuKind
  url: string
  key: string
}

const QUESTION = /https?:\/\/(?:www\.)?zhihu\.com\/question\/(\d+)(?:\/answer\/(\d+))?/gi
const ZHUANLAN = /https?:\/\/zhuanlan\.zhihu\.com\/p\/(\d+)/gi

const NOISE = [
  '.Modal-wrapper', '.signFlowModal', '.Modal-backdrop',
  '.AppHeader', '.OpenInAppButton', '.CornerButtons', '.MobileAppHeader',
  '.ContentItem-actions', '.Reward', '.Post-topicsAndReviewer',
  '.css-1qyytj7', '.CreatorGuideModal', '.KfeCollection-PcCarousel',
]

export function detectZhihuTargets(text: string): ZhihuTarget[] {
  const targets: ZhihuTarget[] = []
  const seen = new Set<string>()
  const push = (kind: ZhihuKind, url: string, key: string) => {
    if (seen.has(key)) return
    seen.add(key)
    targets.push({ kind, url, key })
  }

  for (const m of text.matchAll(QUESTION)) {
    if (m[2]) push('answer', `https://www.zhihu.com/question/${m[1]}/answer/${m[2]}`, `zhihu:a${m[2]}`)
    else push('question', `https://www.zhihu.com/question/${m[1]}`, `zhihu:q${m[1]}`)
  }
  for (const m of text.matchAll(ZHUANLAN)) {
    push('zhuanlan', `https://zhuanlan.zhihu.com/p/${m[1]}`, `zhihu:p${m[1]}`)
  }
  return targets
}

async function expandAll(page: Page): Promise<void> {
  for (let i = 0; i < 6; i++) {
    await page.evaluate(() => {
      document.querySelectorAll<HTMLElement>('.ContentItem-expandButton, .RichContent-collapsedText').forEach(el => el.click())
    }).catch(() => {})
    await new Promise(resolve => setTimeout(resolve, 500))
    const left = await page.evaluate(() => document.querySelectorAll('.RichContent.is-collapsed').length).catch(() => 0)
    if (!left) return
  }
}

export interface ZhihuWarmState {
  browsers: WeakSet<object>
  fallbackWarmed: boolean
}

export function createWarmState(): ZhihuWarmState {
  return { browsers: new WeakSet<object>(), fallbackWarmed: false }
}

function isWarmed(state: ZhihuWarmState, page: Page): boolean {
  const browser = typeof page.browser === 'function' ? page.browser() : null
  return browser ? state.browsers.has(browser) : state.fallbackWarmed
}

function setWarmed(state: ZhihuWarmState, page: Page, value: boolean): void {
  const browser = typeof page.browser === 'function' ? page.browser() : null
  if (browser) {
    if (value) state.browsers.add(browser)
    else state.browsers.delete(browser)
  } else {
    state.fallbackWarmed = value
  }
}

export interface ZhihuRenderEnv {
  ctx: Context
  config: Config
  warmState: ZhihuWarmState
  signal: AbortSignal
}

const wantedOf = (target: ZhihuTarget) => target.kind === 'zhuanlan'
  ? ['.Post-RichTextContainer', '.Post-Main', '.Post-content']
  : ['.QuestionHeader-main', '.AnswerItem']

const pageOptions = (config: Config, target: ZhihuTarget, signal: AbortSignal) => ({
  width: config.viewportWidth,
  height: 900,
  scale: config.scale,
  proxyTarget: target.url,
  signal,
})

/** Opens a page and readies it: warmed up, popups gone, answers expanded. False when it shows no content */
async function openTarget(pup: PuppeteerApi, page: Page, env: ZhihuRenderEnv, target: ZhihuTarget): Promise<boolean> {
  const { config, warmState, signal } = env
  const wanted = wantedOf(target)
  const waitFor = Math.min(config.timeout, 15_000)
  if (config.zhihuCookie.trim()) {
    await pup.setCookies(page, config.zhihuCookie, '.zhihu.com')
  }

  const warmUp = async () => {
    await pup.goto(page, 'https://www.zhihu.com/', config.timeout)
    if (typeof page.waitForNetworkIdle === 'function') {
      await page.waitForNetworkIdle({ timeout: 5_000 }).catch(() => {})
    }
    setWarmed(warmState, page, true)
  }

  const open = async (): Promise<boolean> => {
    signal.throwIfAborted()
    if (!isWarmed(warmState, page)) await warmUp()
    await pup.goto(page, target.url, config.timeout)
    return Boolean(await pup.waitAny(page, wanted, waitFor))
  }

  if (!await open()) {
    setWarmed(warmState, page, false)
    if (!await open()) return false
  }

  await pup.removeElements(page, NOISE)
  await expandAll(page)
  await pup.autoScroll(page)
  await pup.removeElements(page, NOISE)
  return true
}

export async function captureZhihuTarget(env: ZhihuRenderEnv, target: ZhihuTarget): Promise<Shot | null> {
  const { ctx, config, signal } = env
  const pup = ctx.get('puppeteer') as PuppeteerApi

  return pup.withPage(async page => {
    signal.throwIfAborted()
    if (!await openTarget(pup, page, env, target)) return null
    await pup.styleElements(page, {
      '.QuestionHeader-main': 'padding-left:24px;padding-right:24px',
      '.AnswerItem': 'padding-left:24px;padding-right:24px',
      '.Post-RichTextContainer': 'padding:24px 24px 0',
      '.Post-Header': 'padding-left:24px;padding-right:24px',
    })

    const shotOptions = {
      width: config.viewportWidth,
      maxHeight: config.maxHeight,
      maxBytes: config.maxBytes * 1024,
      scale: config.scale,
      timeout: config.timeout,
      padding: 12,
      background: '#ffffff',
      signal,
    }
    if (target.kind === 'zhuanlan') {
      return pup.capturePage(page, ['.Post-Main', '.Post-NormalMain', '.Post-RichTextContainer'], 'first', shotOptions)
    }
    return pup.capturePage(page, wantedOf(target), 'union', shotOptions)
  }, pageOptions(config, target, signal))
}

export interface ZhihuPage {
  title: string
  /** The question's own text, or the article's author */
  detail: string
  /** The article's text, or the answers shown, the linked one first */
  parts: { author: string; text: string }[]
}

/** What a question, answer or article says, read the way it is shown */
export async function readZhihuTarget(env: ZhihuRenderEnv, target: ZhihuTarget, maxAnswers = 5): Promise<ZhihuPage | null> {
  const { ctx, config, signal } = env
  const pup = ctx.get('puppeteer') as PuppeteerApi

  return pup.withPage(async page => {
    signal.throwIfAborted()
    if (!await openTarget(pup, page, env, target)) return null
    return page.evaluate((article: boolean, max: number) => {
      const text = (root: ParentNode, selector: string) => (root.querySelector(selector) as HTMLElement | null)?.innerText?.trim() ?? ''
      if (article) {
        return {
          title: text(document, '.Post-Title') || document.title,
          detail: text(document, '.AuthorInfo-name'),
          parts: [{ author: text(document, '.AuthorInfo-name'), text: text(document, '.Post-RichTextContainer') }],
        }
      }
      const answers = [...document.querySelectorAll('.AnswerItem')].slice(0, max).map(item => ({
        author: text(item, '.AuthorInfo-name'),
        text: text(item, '.RichContent-inner') || text(item, '.RichText'),
      }))
      return {
        title: text(document, '.QuestionHeader-title') || document.title,
        detail: text(document, '.QuestionRichText') || text(document, '.QuestionHeader-detail'),
        parts: answers,
      }
    }, target.kind === 'zhuanlan', maxAnswers)
  }, pageOptions(config, target, signal))
}
