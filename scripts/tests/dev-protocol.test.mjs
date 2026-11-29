import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

const testsDir = path.dirname(fileURLToPath(import.meta.url))
const appDir = path.resolve(testsDir, '..', '..')
const runManifestPath = path.join(appDir, 'eucli-run.json')
const appManifestPath = path.join(appDir, 'fw-app.json')

// 旧协议目录名用片段拼接：本文件需要断言它已消失，同时全仓禁止再出现该字面量。
const LEGACY_PROTOCOL_DIR = ['.fast-window', 'dev', 'protocol'].join('-')

const REQUIRED_ACTIONS = ['package', 'package-cleanup', 'test', 'version-check', 'version-dry']
const FORBIDDEN_ACTION_NAMES = new Set(['dev', 'helloworld', 'version-patch', 'version-minor', 'version-major'])
const FORBIDDEN_ACTION_PREFIXES = ['release', 'build', 'stage', 'sync-exe']

function readJson(filePath) {
  return JSON.parse(readFileSync(filePath, 'utf8'))
}

function actionCommand(definition) {
  return typeof definition === 'string' ? definition : definition?.command
}

test('旧协议目录已退场，根目录发布清单均为合法 JSON', () => {
  assert.equal(existsSync(path.join(appDir, LEGACY_PROTOCOL_DIR)), false, '旧协议目录必须彻底删除')
  assert.equal(existsSync(appManifestPath), true, '缺少根目录 fw-app.json')
  assert.equal(existsSync(runManifestPath), true, '缺少 eucli-run.json')
  assert.equal(readJson(appManifestPath).id, 'quick-bar')
  assert.equal(typeof readJson(runManifestPath).actions, 'object')
})

test('eucli-run.json 声明新发布契约动作且引用脚本真实存在', () => {
  const actions = readJson(runManifestPath).actions
  for (const name of REQUIRED_ACTIONS) {
    assert.equal(typeof actionCommand(actions[name]), 'string', `缺少动作 ${name}`)
  }
  assert.deepEqual(Object.keys(actions.package.artifact).sort(), ['branch', 'name', 'path', 'sha256'])

  for (const rel of ['.dev-tools/cf-adapter/run-ephemeral.mjs', 'scripts/bump-app-version.mjs']) {
    assert.equal(existsSync(path.join(appDir, rel)), true, `发布契约引用的脚本不存在: ${rel}`)
  }

  for (const [name, definition] of Object.entries(actions)) {
    const command = actionCommand(definition)
    assert.equal(typeof command, 'string', `动作 ${name} 缺少命令`)
    const match = /^node\s+(\S+)/.exec(command)
    if (!match) continue
    assert.equal(existsSync(path.resolve(appDir, match[1])), true, `动作 ${name} 引用的脚本不存在: ${match[1]}`)
  }
})

test('eucli-run.json 不携带发布、裸编译与改源码升版动作，且无旧发布残留', () => {
  const actions = readJson(runManifestPath).actions
  for (const name of Object.keys(actions)) {
    assert.equal(FORBIDDEN_ACTION_NAMES.has(name), false, `不允许的动作: ${name}`)
    for (const prefix of FORBIDDEN_ACTION_PREFIXES) {
      assert.equal(name.startsWith(prefix), false, `不允许的动作: ${name}`)
    }
  }
  for (const rel of [
    'scripts/release-app.mjs',
    'scripts/lib/v5-app-publishing.mjs',
    'scripts/lib/v5-download-store.mjs',
    'scripts/lib/github-release-assets.mjs',
    path.join(LEGACY_PROTOCOL_DIR, '.env'),
  ]) {
    assert.equal(existsSync(path.join(appDir, rel)), false, `不允许残留旧发布内容: ${rel}`)
  }
})

test('版本校验入口可执行且输出版本号', () => {
  const child = spawnSync(process.execPath, [path.join('scripts', 'bump-app-version.mjs'), '--check'], {
    cwd: appDir,
    encoding: 'utf8',
  })
  assert.equal(child.status, 0, child.stderr)
  const result = JSON.parse(child.stdout)
  assert.match(result.currentVersion, /^\d+\.\d+\.\d+$/)
})
