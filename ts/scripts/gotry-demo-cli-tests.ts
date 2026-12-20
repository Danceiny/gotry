/**
 * `gotry demo` CLI 子命令验收(UX 速效改:离线 demo 成为正式入口)。
 *
 * 隔离 fixture,不碰真实 HOME/DSH_HOME/ts/gotry-state,不需要 LLM key 与 dsh runtime:
 *   1. 包形态(dist/ + bin/,无 dsh、无 .git):`gotry demo` 退出码 0、输出 .html 路径、
 *      人话提示 + 机器可读末行(`path\tbytesB\tslides slides`)、零状态目录写入
 *   2. 源码检出形态(无 dist,只有 ts 源):走 TS 源(Node strip-types)同样跑通;
 *      再以 `--no-experimental-strip-types` 强制走已装 tsx loader 的回退路径
 *   3. 两者都没有:人话指引 + exit 1
 *   4. `gotry help` 列出 demo 行
 */

import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const repoRoot = join(import.meta.dirname, '..', '..')
const root = mkdtempSync(join(tmpdir(), 'gotry-demo-cli-'))
const binFiles = [
  'gotry-inner.js',
  'gotry-bootstrap.js',
  'gotry-flyai-verification.js',
  'gotry-extension-status.js',
  'gotry-hbcli-release.js',
  'gotry-process-liveness.js',
  'gotry-runtime-resolution.js',
]

function writeBin(pkgRoot: string): void {
  mkdirSync(join(pkgRoot, 'bin'), { recursive: true })
  for (const f of binFiles) copyFileSync(join(repoRoot, 'bin', f), join(pkgRoot, 'bin', f))
}

function writePackageJson(pkgRoot: string): void {
  // 无 dsh 依赖,无 .git:证明 demo 路径不要求 dsh runtime 与仓库形态
  writeFileSync(join(pkgRoot, 'package.json'), JSON.stringify({ name: 'gotry-demo-fixture', version: '0.0.1-test', type: 'module' }) + '\n')
}

function copyInto(rootDir: string, files: string[]): void {
  for (const rel of files) {
    const target = join(rootDir, rel)
    mkdirSync(join(target, '..'), { recursive: true })
    copyFileSync(join(repoRoot, rel), target)
  }
}

type CliRun = { status: number | null; stdout: string; stderr: string; error?: Error }

function runEntry(entry: string, args: string[], home: string, cwd: string, extraEnv: Record<string, string> = {}): CliRun {
  const env: NodeJS.ProcessEnv = {
    PATH: process.env.PATH ?? '',
    HOME: home,
    USERPROFILE: home,
    DSH_HOME: join(home, '.dsh'),
    TMPDIR: join(root, 'tmp'),
    CI: '',
    ...extraEnv,
  }
  // 不提供任何 LLM key:若 demo 误要求 key 会失败
  delete env.DEEPSEEK_API_KEY
  delete env.LLM_API_KEY
  delete env.OPENAI_API_KEY
  const r = spawnSync(process.execPath, [entry, ...args], {
    cwd,
    env,
    encoding: 'utf8',
    timeout: 30_000,
    input: '',
  })
  return { status: r.status, stdout: r.stdout ?? '', stderr: r.stderr ?? '', error: r.error ?? undefined }
}

const demoTitleRe = /示例行程：深圳 → 普吉（离线示例，非实时数据）/

function assertDemoOutput(r: CliRun, label: string): string {
  assert.equal(r.status, 0, `${label}: 退出码应为 0,实测 ${r.status}; stderr=${r.stderr.trim()}`)
  const lines = r.stdout.trim().split('\n')
  const last = lines[lines.length - 1] ?? ''
  const parts = last.split('\t')
  assert.equal(parts.length, 3, `${label}: 末行应是三段 tab 分隔(实测: ${last})`)
  const [demoPath, bytes, slides] = parts
  assert.ok(demoPath.endsWith('.html'), `${label}: 末行第一段应是 .html 路径(实测 ${demoPath})`)
  assert.match(bytes!, /^\d+B$/, `${label}: 第二段应是 <n>B`)
  assert.match(slides!, /^\d+slides$/, `${label}: 第三段应是 <n>slides`)
  assert.ok(existsSync(demoPath!), `${label}: 落盘文件存在(${demoPath})`)
  assert.ok(lines.some((l) => l.startsWith('示例行程已生成（离线合成，非实时数据）：')), `${label}: 有一句人话提示`)
  return demoPath!
}

try {
  mkdirSync(join(root, 'tmp'), { recursive: true })
  mkdirSync(join(root, 'cwd'), { recursive: true })

  // --- 1. 包形态:dist/ + bin/,无 dsh、无 .git ---
  const pkgRoot = join(root, 'package')
  writeBin(pkgRoot)
  writePackageJson(pkgRoot)
  copyInto(pkgRoot, [
    'dist/scripts/gotry-try-demo.js',
    'dist/src/itinerary-deck.js',
    'dist/src/itinerary-doc-shared.js',
    'dist/src/bookable-facts.js',
    'dist/capabilities/session/adapters/rail-12306.js',
  ])
  const pkgHome = join(root, 'home-pkg')
  mkdirSync(pkgHome, { recursive: true })
  const pkgRun = runEntry(join(pkgRoot, 'bin', 'gotry-inner.js'), ['demo'], pkgHome, join(root, 'cwd'))
  const pkgDemoPath = assertDemoOutput(pkgRun, '包形态 gotry demo')
  assert.deepEqual(readdirSync(pkgHome), [], '包形态 demo 不写用户状态目录(HOME 保持为空)')
  assert.ok(!existsSync(join(root, 'cwd', 'gotry-state')), 'demo 不写 cwd 的 gotry-state')
  assert.match(pkgRun.stdout ?? '', /离线合成，非实时数据/, '人话提示带离线/非实时说明')
  assert.match(readFileSync(pkgDemoPath, 'utf8'), demoTitleRe, '落盘 deck 标题是用户可读示例名')

  // --- 2. 源码形态:无 dist,只有 ts 源 ---
  const srcRoot = join(root, 'source')
  writeBin(srcRoot)
  writePackageJson(srcRoot)
  copyInto(srcRoot, [
    'ts/scripts/gotry-try-demo.ts',
    'ts/src/itinerary-deck.ts',
    'ts/src/itinerary-doc-shared.ts',
    'ts/src/bookable-facts.ts',
    'ts/capabilities/session/adapters/rail-12306.ts',
  ])
  // 源码检出通常已装 tsx:符号链接到本仓真实 tsx 目录(只读),供 --no-strip-types 回退路径用
  const realTsx = join(repoRoot, 'ts', 'node_modules', 'tsx')
  if (existsSync(join(realTsx, 'dist', 'loader.mjs'))) {
    mkdirSync(join(srcRoot, 'ts', 'node_modules'), { recursive: true })
    symlinkSync(realTsx, join(srcRoot, 'ts', 'node_modules', 'tsx'), 'dir')
  }
  const srcHome = join(root, 'home-src')
  mkdirSync(srcHome, { recursive: true })
  const srcRun = runEntry(join(srcRoot, 'bin', 'gotry-inner.js'), ['demo'], srcHome, join(root, 'cwd'))
  assertDemoOutput(srcRun, '源码形态 gotry demo(无 dist,strip-types)')
  assert.deepEqual(readdirSync(srcHome), [], '源码形态 demo 不写用户状态目录')
  if (existsSync(join(realTsx, 'dist', 'loader.mjs'))) {
    const tsxRun = runEntry(join(srcRoot, 'bin', 'gotry-inner.js'), ['demo'], srcHome, join(root, 'cwd'), {
      NODE_OPTIONS: '--no-experimental-strip-types',
    })
    assertDemoOutput(tsxRun, '源码形态 gotry demo(无 dist,tsx loader 回退)')
  }

  // --- 3. 两者都没有:人话指引 + exit 1 ---
  const emptyRoot = join(root, 'empty')
  writeBin(emptyRoot)
  writePackageJson(emptyRoot)
  const emptyHome = join(root, 'home-empty')
  mkdirSync(emptyHome, { recursive: true })
  const emptyRun = runEntry(join(emptyRoot, 'bin', 'gotry-inner.js'), ['demo'], emptyHome, join(root, 'cwd'))
  assert.equal(emptyRun.status, 1, '缺脚本应 exit 1')
  assert.match(emptyRun.stderr ?? '', /找不到离线示例脚本/, '缺脚本给人话错误')

  // --- 4. help 列出 demo ---
  const helpRun = runEntry(join(pkgRoot, 'bin', 'gotry-inner.js'), ['help'], pkgHome, join(root, 'cwd'))
  assert.equal(helpRun.status, 0, 'help 应 exit 0')
  assert.match(helpRun.stdout ?? '', /gotry demo\s+#.*离线示例/, 'help 列出 gotry demo 说明')

  console.log('GOTRY DEMO CLI TESTS: 4 groups OK')
} finally {
  rmSync(root, { recursive: true, force: true })
}
