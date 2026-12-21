/**
 * Isolated DSH Web first-screen example-prompts E2E (M3 UX, Refs #22).
 *
 * Fresh profile + isolated HOME/DSH_HOME + a local SSE relay as the only model
 * endpoint. Packs the repository, starts the packed `gotry web --no-open
 * --port 0`, then drives the real hero composer in headless Chrome: the blank
 * session renders four example prompts in one shipped language, a click fills
 * the composer draft without any model request, and sending that draft reaches
 * the relay verbatim.
 *
 * Browser-dependent, so it stays out of run-all (like dsh-artifact-web-e2e.ts).
 * Manual: `npx tsx ts/scripts/dsh-example-prompts-web-e2e.ts`
 * (optional `GOTRY_EXAMPLE_PROMPTS_E2E_OUT=<dir>` for receipts).
 */
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { execFileSync, spawn } from 'node:child_process'
import { createServer } from 'node:http'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import puppeteer from 'puppeteer-core'

const ROOT = join(import.meta.dirname, '..', '..')
const CHROME = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
const sourceSha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: ROOT, encoding: 'utf8' }).trim()
const sourceDirty = execFileSync('git', ['status', '--porcelain'], { cwd: ROOT, encoding: 'utf8' }).trim() !== ''
const screenshotPath = `/tmp/gotry-example-prompts-${sourceSha}.png`
const receiptPath = `/tmp/gotry-example-prompts-${sourceSha}.json`
const evidence = process.env.GOTRY_EXAMPLE_PROMPTS_E2E_OUT ?? join(tmpdir(), 'gotry-example-prompts-evidence')
const isolated = mkdtempSync(join(tmpdir(), 'gotry-example-prompts-web-'))
const product = join(isolated, 'product')
const hostCwd = join(isolated, 'host')
const workspace = join(isolated, 'workspace')
const home = join(isolated, 'home')
const dshHome = join(isolated, 'dsh')
for (const dir of [evidence, product, hostCwd, workspace, home, dshHome]) mkdirSync(dir, { recursive: true })

const relayBodies: any[] = []
let relayError: string | undefined
let serverLog = ''
let browser: Awaited<ReturnType<typeof puppeteer.launch>> | undefined
let page: any
let child: ReturnType<typeof spawn> | undefined
const pageErrors: string[] = []

const sse = (data: unknown) => `data: ${JSON.stringify(data)}\n\n`
function chatResponse(id: string, text: string): string {
  return sse({ id, object: 'chat.completion.chunk', created: 1, model: 'synthetic-example-prompts',
    choices: [{ index: 0, delta: { role: 'assistant', content: text }, finish_reason: null }] })
    + sse({ id: `${id}-finish`, object: 'chat.completion.chunk', created: 1, model: 'synthetic-example-prompts',
      choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] })
    + 'data: [DONE]\n\n'
}
function messagesResponse(id: string, text: string): string {
  const event = (type: string, value: Record<string, unknown>) => `event: ${type}\ndata: ${JSON.stringify({ type, ...value })}\n\n`
  return event('message_start', { message: { id, type: 'message', role: 'assistant', model: 'synthetic-example-prompts',
    content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 1, output_tokens: 0 } } })
    + event('content_block_start', { index: 0, content_block: { type: 'text', text: '' } })
    + event('content_block_delta', { index: 0, delta: { type: 'text_delta', text } })
    + event('content_block_stop', { index: 0 })
    + event('message_delta', { delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 1 } })
    + event('message_stop', {})
}

/** The relay echoes one fixed synthetic answer; it never reaches a real model. */
const SYNTHETIC_REPLY = '好的，我先了解一下你的出发时间和偏好。'
const relay = createServer((req, res) => {
  if (req.method !== 'POST' || !/\/(chat\/completions|messages)$/.test(req.url || '')) {
    res.writeHead(404).end('not found')
    return
  }
  const chunks: Buffer[] = []
  req.on('data', chunk => chunks.push(Buffer.from(chunk)))
  req.on('end', () => {
    try {
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'))
      relayBodies.push(body)
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive' })
      const id = `example-prompts-${relayBodies.length}`
      res.end(req.url?.endsWith('/messages') ? messagesResponse(id, SYNTHETIC_REPLY) : chatResponse(id, SYNTHETIC_REPLY))
    } catch (error) {
      relayError = String(error)
      res.writeHead(500).end('relay parse failure')
    }
  })
})

function lastUserText(body: any): string {
  const messages = Array.isArray(body?.messages) ? body.messages : []
  const message = [...messages].reverse().find((item: any) => item?.role === 'user')
  const content = message?.content
  if (typeof content === 'string') return content
  if (Array.isArray(content)) return content.map((block: any) => block?.text ?? '').join('\n')
  return ''
}

const assertions: Record<string, unknown> = {}

type PromptButton = { key: string | null; text: string; visible: boolean }
type PromptSnapshot = { visible: boolean; title: string; buttons: PromptButton[] }

async function main(): Promise<void> {
  assert.ok(existsSync(CHROME), `Chrome is required for this browser receipt: ${CHROME}`)
  // The real source launcher uses ts/dsh-runtime as host cwd. Run the packed
  // package in a private layout instead so no user profile or shared state is
  // touched; the repository dependency tree is symlinked (no network install).
  const packed = JSON.parse(execFileSync('npm', ['pack', '--ignore-scripts', '--json', '--pack-destination', isolated],
    { cwd: ROOT, encoding: 'utf8' }))[0]
  execFileSync('tar', ['xzf', join(isolated, packed.filename), '--strip-components=1', '-C', product])
  symlinkSync(join(ROOT, 'node_modules'), join(product, 'node_modules'), 'dir')
  await new Promise<void>(resolve => relay.listen(0, '127.0.0.1', resolve))
  const port = (relay.address() as { port: number }).port
  child = spawn(process.execPath, [join(product, 'bin/gotry-inner.js'), 'web', '--no-open', '--port', '0'], {
    cwd: hostCwd,
    env: {
      ...process.env, HOME: home, DSH_HOME: dshHome, GOTRY_SETUP_SKIP: '1', GOTRY_ONBOARDING_SKIP: '1',
      GOTRY_SESSION_LIVE: '0', GOTRY_HBCLI_LIVE: '0', GOTRY_HOTELBYTE_SKILLS_LIVE: '0',
      LLM_API_KEY: 'synthetic-example-prompts-key', LLM_BASE_URL: `http://127.0.0.1:${port}/v1`, LLM_MODEL: 'synthetic-example-prompts',
      GOTRY_LLM_MODEL: 'synthetic-example-prompts', DEEPSEEK_API_KEY: 'synthetic-example-prompts-key',
      DEEPSEEK_BASE_URL: `http://127.0.0.1:${port}/v1`,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  const url = await new Promise<string>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`Web startup timed out: ${serverLog.slice(-4000)}`)), 60_000)
    const collect = (chunk: Buffer) => {
      serverLog += chunk.toString()
      const match = serverLog.match(/dsh web: (http:\/\/127\.0\.0\.1:\d+\/\?token=[^\s)]+)/)
      if (match) { clearTimeout(timer); resolve(match[1]) }
    }
    child!.stdout!.on('data', collect)
    child!.stderr!.on('data', collect)
    child!.once('error', reject)
  })
  assertions.server = { host: new URL(url).host, authenticatedUrlCaptured: true }
  browser = await puppeteer.launch({ executablePath: CHROME, headless: true, userDataDir: join(isolated, 'chrome'),
    args: ['--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage'] })
  page = await browser.newPage()
  page.setDefaultTimeout(30_000)
  page.on('pageerror', (error: Error) => pageErrors.push(error.message))
  await page.setViewport({ width: 1440, height: 1000 })
  await page.goto(url, { waitUntil: 'networkidle2', timeout: 30_000 })
  // A fresh profile may show the product's preview disclosure (its "continue"
  // button); dismiss it through the real button whenever it appears.
  const dismissDisclosures = async () => {
    for (let attempt = 0; attempt < 5; attempt++) {
      const clicked = await page.evaluate(() => {
        const buttons = [...document.querySelectorAll('button')].filter(node => ['继续', 'Continue'].includes(node.textContent?.trim() ?? ''))
        const node = buttons[buttons.length - 1] as HTMLButtonElement | undefined
        if (!node) return false
        node.click()
        return true
      })
      if (!clicked) break
      await new Promise(resolve => setTimeout(resolve, 300))
    }
    await page.waitForFunction(() => ![...document.querySelectorAll('button')].some(node => ['继续', 'Continue'].includes(node.textContent?.trim() ?? '')), { timeout: 15_000 }).catch(() => {})
  }
  await dismissDisclosures()
  const capturePrompts = async (): Promise<PromptSnapshot | null> => await page.evaluate(() => {
    const root = document.querySelector('[data-gotry-example-prompts]') as HTMLElement | null
    if (!root) return null
    const rect = root.getBoundingClientRect()
    const buttons = [...root.querySelectorAll('[data-gotry-example-prompt]')].map(node => {
      const box = node.getBoundingClientRect()
      return {
        key: node.getAttribute('data-gotry-example-prompt'),
        text: (node.textContent || '').trim(),
        visible: box.width > 0 && box.height > 0 && box.top >= 0 && box.bottom <= window.innerHeight,
      }
    })
    return {
      visible: rect.width > 0 && rect.height > 0 && rect.top >= 0 && rect.bottom <= window.innerHeight,
      title: root.querySelector('p')?.textContent?.trim() || '',
      buttons,
    }
  })
  await page.waitForSelector('[contenteditable="true"]')
  await page.waitForSelector('[data-gotry-example-prompts]', { timeout: 30_000 })
  await dismissDisclosures()
  // A fresh profile opens the default workspace's blank session on its own:
  // the first screen already carries the example prompts with zero setup.
  const firstScreen = await capturePrompts()
  assert.ok(firstScreen, 'a fresh profile must render the example prompts without any workspace setup')
  assert.equal(firstScreen.buttons.length, 4, `fresh profile must show four example prompts: ${JSON.stringify(firstScreen)}`)
  assert.equal(firstScreen.visible, true, 'fresh-profile example prompt group must be visible')
  assertions.firstScreen = { autoBlankSession: true, texts: firstScreen.buttons.map(button => button.text) }
  await page.screenshot({ path: join(evidence, 'gotry-example-prompts-first-screen.png'), fullPage: false })

  // Register and select the isolated fixture workspace through the real hero
  // picker, so the model turn that follows never touches a real user folder.
  const workspaceRpc = await page.evaluate(async (path: string) => {
    const response = await fetch('/api/workspace/create', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ type: 'client-request', rpcId: crypto.randomUUID(), method: 'workspace/create', payload: { args: { request: { path } } } }),
    })
    return { status: response.status, body: await response.text() }
  }, workspace)
  assert.equal(workspaceRpc.status, 200, `workspace RPC failed: ${workspaceRpc.status} ${workspaceRpc.body}`)
  assert.equal(JSON.parse(workspaceRpc.body).result?.ok, true, `workspace RPC rejected: ${workspaceRpc.body}`)
  await page.reload({ waitUntil: 'networkidle2', timeout: 30_000 })
  await dismissDisclosures()
  const workspaceTitle = basename(workspace)
  await page.waitForFunction((title: string) => document.body.innerText.includes(title), { timeout: 30_000 }, workspaceTitle)
  const trigger = await page.$('button[aria-label="选择工作区"], button[aria-label="Choose workspace"], button[aria-label="Select workspace"]')
  if (trigger) {
    await trigger.click()
  } else {
    await page.evaluate(() => ([...document.querySelectorAll('button')].find(node => /Default workspace|默认工作区/.test(node.textContent ?? '')) as HTMLButtonElement)?.click())
  }
  await page.waitForFunction((title: string) => [...document.querySelectorAll('[role="menuitem"], [role="option"], button')].some(node => node.textContent?.trim() === title), { timeout: 30_000 }, workspaceTitle)
  await page.evaluate((title: string) => ([...document.querySelectorAll('[role="menuitem"], [role="option"], button')].find(node => node.textContent?.trim() === title) as HTMLElement)?.click(), workspaceTitle)
  await page.waitForSelector('[contenteditable="true"]')
  await page.waitForSelector('[data-gotry-example-prompts]', { timeout: 30_000 })
  // The preview disclosure can mount a moment after the hero; dismiss it
  // before touching the prompts so the click lands on the real button.
  await dismissDisclosures()
  // Selecting a workspace replaces the blank session's hero; let the new
  // session settle before measuring and clicking its prompt buttons.
  await new Promise(resolve => setTimeout(resolve, 800))
  console.log('Example prompts E2E: isolated package and blank-session hero ready')

  const promptSnapshot = await capturePrompts()
  assert.ok(promptSnapshot, 'example prompts are not rendered on the blank hero')
  assert.equal(promptSnapshot.visible, true, `example prompt group is not visibly rendered: ${JSON.stringify(promptSnapshot)}`)
  assert.equal(promptSnapshot.buttons.length, 4, `expected four example prompts, got ${promptSnapshot.buttons.length}`)
  assert.ok(promptSnapshot.buttons.every(button => button.visible), `every example prompt must be visible: ${JSON.stringify(promptSnapshot.buttons)}`)
  const texts = promptSnapshot.buttons.map(button => button.text)
  assert.ok(texts.every(text => text.length > 8), `every example prompt must read as a sentence: ${JSON.stringify(texts)}`)
  assert.equal(new Set(texts).size, 4, 'example prompts must be distinct')
  const chinese = texts.every(text => /[\u4e00-\u9fff]/.test(text))
  const english = texts.every(text => !/[\u4e00-\u9fff]/.test(text) && /^[\x20-\x7e’—]+$/.test(text))
  assert.ok(chinese || english, `the rendered example prompts must be one complete language set: ${JSON.stringify(texts)}`)
  assert.ok(promptSnapshot.title.length > 0, 'example prompt group must carry a visible heading')
  const promptAssertions = {
    language: chinese ? 'zh' : 'en', title: promptSnapshot.title, texts,
    keys: promptSnapshot.buttons.map(button => button.key),
  }
  assertions.prompts = promptAssertions

  // Click the first example prompt: the draft is filled and no model request
  // is issued. The composer stays filled (nothing was submitted).
  const clickedPrompt = await page.evaluate(() => {
    const button = document.querySelector('[data-gotry-example-prompts] [data-gotry-example-prompt="examplePhuket"]') as HTMLElement | null
    if (!button) return false
    button.click()
    return true
  })
  assert.equal(clickedPrompt, true, 'first example prompt button is missing right before the click')
  await page.waitForFunction((text: string) => {
    const editor = document.querySelector('[contenteditable="true"]')
    return Boolean(editor && (editor.textContent || '').includes(text))
  }, { timeout: 30_000 }, texts[0])
  await new Promise(resolve => setTimeout(resolve, 500))
  const draftSnapshot = await page.evaluate(() => ({
    editorText: document.querySelector('[contenteditable="true"]')?.textContent || '',
    composerStillPresent: Boolean(document.querySelector('[data-gotry-example-prompts]')),
  }))
  assert.ok(draftSnapshot.editorText.includes(texts[0]), `composer draft lost the example prompt: ${draftSnapshot.editorText}`)
  assert.equal(draftSnapshot.composerStillPresent, true, 'the blank hero must stay mounted while the draft is only filled')
  assert.equal(relayBodies.length, 0, 'clicking an example prompt must not call the model')
  assert.deepEqual(pageErrors, [], 'browser reported uncaught application errors before sending')
  assertions.click = { draftFilled: true, modelRequestsAfterClick: relayBodies.length, draftText: draftSnapshot.editorText }
  await page.screenshot({ path: screenshotPath, fullPage: false })
  console.log(`Example prompts E2E: rendered ${promptAssertions.language} prompts and filled the draft without a model request`)

  // Send the filled draft: the relay receives the exact example prompt text.
  await page.waitForFunction(() => {
    const button = document.querySelector('button[aria-label="发送消息"], button[aria-label="Send message"]') as HTMLButtonElement | null
    return Boolean(button && !button.disabled)
  })
  await page.click('button[aria-label="发送消息"], button[aria-label="Send message"]')
  await page.waitForFunction((reply: string) => document.body.innerText.includes(reply), { timeout: 60_000 }, SYNTHETIC_REPLY)
  assert.equal(relayError, undefined, `relay reported an error: ${relayError}`)
  const carrying = relayBodies.filter(body => lastUserText(body).includes(texts[0]))
  assert.ok(carrying.length >= 1, `relay never received the exact example prompt text: ${JSON.stringify(relayBodies.map(lastUserText))}`)
  const relayUserText = lastUserText(carrying[0])
  assert.ok(relayUserText.includes(workspace), `the model turn must run inside the isolated fixture workspace: ${workspace}`)
  assert.deepEqual(pageErrors, [], 'browser reported uncaught application errors after sending')
  assertions.send = { modelRequests: relayBodies.length, exactPromptDelivered: true, isolatedWorkspace: workspace, relayUserText }
  await page.screenshot({ path: join(evidence, 'gotry-example-prompts-sent.png'), fullPage: false })

  const sha256 = (path: string) => createHash('sha256').update(readFileSync(path)).digest('hex')
  const receipt = {
    passed: true, sourceSha, sourceDirty, nodeVersion: process.version, evidence: 'synthetic local SSE relay; never a real model',
    screenshot: { path: screenshotPath, sha256: sha256(screenshotPath) },
    assertions, relay: { bodyCount: relayBodies.length, userTexts: relayBodies.map(lastUserText) }, pageErrors,
  }
  writeFileSync(receiptPath, JSON.stringify(receipt, null, 2) + '\n')
  writeFileSync(join(evidence, 'receipt.json'), JSON.stringify(receipt, null, 2) + '\n')
  console.log(`DSH EXAMPLE PROMPTS WEB E2E: PASS; screenshot=${screenshotPath}; screenshotSha256=${receipt.screenshot.sha256}; receipt=${receiptPath}`)
}

try {
  await main()
} catch (error) {
  if (page) {
    await page.screenshot({ path: join(evidence, 'failure.png'), fullPage: true }).catch(() => {})
    writeFileSync(join(evidence, 'failure-dom.txt'), await page.evaluate(() => document.body.innerText).catch(() => ''))
  }
  writeFileSync(join(evidence, 'failure.json'), JSON.stringify({
    error: String(error), sourceSha, relayBodies: relayBodies.map(lastUserText), pageErrors,
    serverLog: serverLog.replace(/token=[^\s)]+/g, 'token=[redacted]').slice(-5000),
  }, null, 2))
  console.error(`DSH EXAMPLE PROMPTS WEB E2E failure artifacts: ${evidence}`)
  throw error
} finally {
  await browser?.close().catch(() => {})
  const running = child
  if (running && running.exitCode === null) {
    const closed = new Promise<void>(resolve => running.once('close', () => resolve()))
    running.kill('SIGTERM')
    const timer = setTimeout(() => running.kill('SIGKILL'), 5000)
    await closed
    clearTimeout(timer)
  }
  await new Promise<void>(resolve => relay.close(() => resolve()))
  rmSync(isolated, { recursive: true, force: true })
}
