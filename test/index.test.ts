import { afterEach, describe, expect, it, vi } from 'vitest'
import { Service } from '@luckylillia-dev/plugin-sdk'
import { createTestApp, type TestApp } from '@luckylillia-dev/plugin-sdk/testing'
import type { Page, PuppeteerApi, Shot } from '@luckylillia-dev/plugin-puppeteer'
import * as plugin from '../src/index.js'

const PNG_BYTES = Buffer.from('fake-zhihu-png')

class FakePuppeteer extends Service implements Partial<PuppeteerApi> {
  readonly visited: string[] = []
  readonly captures: Array<{ selectors: string[]; mode: 'first' | 'union' | undefined }> = []
  readonly cookies: Array<{ raw: string; domain: string }> = []
  private readonly fakeBrowser = {}

  constructor(ctx: TestApp['ctx'], private readonly shot: Shot | null = { buffer: PNG_BYTES, width: 900, height: 1500 }) {
    super(ctx, 'puppeteer')
  }

  async withPage<T>(fn: (page: Page) => Promise<T>): Promise<T> {
    const fakePage = {
      browser: () => this.fakeBrowser,
      waitForNetworkIdle: async () => {},
      evaluate: async () => 0,
    } as unknown as Page
    return fn(fakePage)
  }

  async setCookies(_page: Page, raw: string, domain: string): Promise<void> {
    this.cookies.push({ raw, domain })
  }

  async goto(_page: Page, url: string): Promise<void> {
    this.visited.push(url)
  }

  async waitAny(_page: Page, selectors: string[]): Promise<string | null> {
    return selectors[0] ?? null
  }

  async removeElements(): Promise<void> {}
  async autoScroll(): Promise<void> {}
  async styleElements(): Promise<void> {}

  async capturePage(_page: Page, selectors: string[], mode?: 'first' | 'union'): Promise<Shot | null> {
    this.captures.push({ selectors, mode })
    return this.shot
  }
}

let app: TestApp | undefined

afterEach(async () => {
  await app?.dispose()
  app = undefined
})

describe('detectZhihuTargets', () => {
  it('detects questions, answers, and zhuanlan articles with deduplication', () => {
    const targets = plugin.detectZhihuTargets(
      'https://www.zhihu.com/question/12345 还有 https://www.zhihu.com/question/12345/answer/67890 和 https://zhuanlan.zhihu.com/p/999?utm=1 以及重复 https://zhuanlan.zhihu.com/p/999',
    )
    expect(targets).toEqual([
      { kind: 'question', url: 'https://www.zhihu.com/question/12345', key: 'zhihu:q12345' },
      { kind: 'answer', url: 'https://www.zhihu.com/question/12345/answer/67890', key: 'zhihu:a67890' },
      { kind: 'zhuanlan', url: 'https://zhuanlan.zhihu.com/p/999', key: 'zhihu:p999' },
    ])
  })
})

describe('zhihu-preview plugin', () => {
  it('warms up homepage once per browser, sets cookies, and captures union for question and first for zhuanlan', async () => {
    app = await createTestApp()
    const fakePup = new FakePuppeteer(app.ctx)
    await app.ctx.plugin(plugin, { cooldown: 0, zhihuCookie: 'z_c0=abc; d_c0=def' })

    const bot = app.bot({ platform: 'ntqq', selfId: '10002' })
    await bot.receive('看下 https://www.zhihu.com/question/12345/answer/67890', { guildId: 'g1', userId: 'u1' })
    await vi.waitFor(() => expect(bot.sent).toHaveLength(1))

    expect(fakePup.cookies).toEqual([{ raw: 'z_c0=abc; d_c0=def', domain: '.zhihu.com' }])
    expect(fakePup.visited).toEqual([
      'https://www.zhihu.com/',
      'https://www.zhihu.com/question/12345/answer/67890',
    ])
    expect(fakePup.captures[0]).toEqual({ selectors: ['.QuestionHeader-main', '.AnswerItem'], mode: 'union' })

    // Second request on same browser should skip homepage warm-up
    await bot.receive('/知乎预览 https://zhuanlan.zhihu.com/p/888', { guildId: 'g1', userId: 'u1' })
    expect(bot.sent).toHaveLength(2)
    expect(fakePup.visited).toEqual([
      'https://www.zhihu.com/',
      'https://www.zhihu.com/question/12345/answer/67890',
      'https://zhuanlan.zhihu.com/p/888',
    ])
    expect(fakePup.captures[1]).toEqual({
      selectors: ['.Post-Main', '.Post-NormalMain', '.Post-RichTextContainer'],
      mode: 'first',
    })
  })
})
