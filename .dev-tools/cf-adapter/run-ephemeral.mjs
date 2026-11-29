import { spawn } from 'node:child_process'
import path from 'node:path'
import process from 'node:process'
import { fileURLToPath } from 'node:url'

// 隔离调度胶水：把打包与测试动作下沉到 eucli-cf 临时分支执行，主源码树与 C 盘零写入。
const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
const EPHEMERAL_PACKAGE_PREFIX = '000-ephemeral/pkg-'
const EPHEMERAL_TEST_PREFIX = '000-ephemeral/test-'
const WAIT_TIMEOUT_SECONDS = 300
const WAIT_MAX_ROUNDS = 6

function cmdQuote(value) {
  const raw = String(value)
  if (!raw) return '""'
  if (!/[\s"^&|<>%]/.test(raw)) return raw
  return `"${raw.replaceAll('%', '%%').replace(/["^]/g, match => `^${match}`)}"`
}

// Windows 上 eucli-cf 只有 .cmd shim，直接 spawn 会 ENOENT；统一交给 cmd.exe 解析。
function cfCommand(args) {
  if (process.platform === 'win32') {
    return {
      command: process.env.ComSpec || 'cmd.exe',
      args: ['/d', '/s', '/c', ['eucli-cf.cmd', ...args].map(cmdQuote).join(' ')],
    }
  }
  return { command: 'eucli-cf', args }
}

function runCf(args, cwd, io = {}) {
  return new Promise((resolve, reject) => {
    const spec = cfCommand(args)
    const child = spawn(spec.command, spec.args, {
      cwd,
      shell: false,
      stdio: ['ignore', io.stdout || 'pipe', io.stderr || 'pipe'],
    })
    let stdout = ''
    let stderr = ''
    if (child.stdout) child.stdout.on('data', chunk => { stdout += chunk })
    if (child.stderr) child.stderr.on('data', chunk => { stderr += chunk })
    child.on('error', reject)
    child.on('exit', code => resolve({ code: code ?? 1, stdout, stderr }))
  })
}

async function cfJson(args, cwd) {
  const result = await runCf(args, cwd)
  let parsed = null
  try {
    parsed = JSON.parse(result.stdout)
  } catch {
    parsed = null
  }
  if (result.code !== 0) {
    const reason = parsed?.reason || result.stderr.trim() || result.stdout.trim() || `退出码 ${result.code}`
    throw new Error(`eucli-cf ${args.join(' ')} 失败：${reason}`)
  }
  if (!parsed) {
    throw new Error(`eucli-cf ${args.join(' ')} 输出不是合法 JSON：${result.stdout.trim() || '(空)'}`)
  }
  return parsed
}

async function waitJob(jobId, cwd) {
  for (let round = 0; round < WAIT_MAX_ROUNDS; round += 1) {
    const job = await cfJson(['wait', jobId, '--timeout', String(WAIT_TIMEOUT_SECONDS)], cwd)
    if (job.state === 'running') continue
    if (job.state !== 'succeeded') throw new Error(`作业 ${jobId} 未成功（state=${job.state}${job.reason ? `，reason=${job.reason}` : ''}）`)
    return job
  }
  throw new Error(`作业 ${jobId} 等待 ${WAIT_MAX_ROUNDS} 轮后仍未结束`)
}

async function retireBranch(branch, cwd) {
  const job = await cfJson(['branch', 'retire', branch], cwd)
  await waitJob(job.id, cwd)
  process.stderr.write(`[cf-ephemeral] retired ${branch}\n`)
}

function branchWorktree(job, branch) {
  const worktree = String(job?.result?.worktree || '').trim()
  if (!worktree) throw new Error(`临时分支 ${branch} 未返回工作树路径`)
  return worktree
}

async function cmdPackage() {
  const branch = `${EPHEMERAL_PACKAGE_PREFIX}${Date.now().toString(36)}-${process.pid}`
  let created = false
  try {
    const openJob = await cfJson(['branch', 'new', branch], repoRoot)
    created = true
    const opened = await waitJob(openJob.id, repoRoot)
    if (opened.result?.depsStatus === 'failed') throw new Error(`临时分支 ${branch} 依赖准备失败`)
    const worktree = branchWorktree(opened, branch)

    const result = await runCf(
      ['exec', '--branch', branch, '--', 'node', '.dev-tools/cf-adapter/index.mjs', 'package'],
      worktree,
      { stderr: 'inherit' },
    )
    if (result.code !== 0) throw new Error(`临时分支打包执行失败（退出码 ${result.code}）`)

    let parsed = null
    try {
      parsed = JSON.parse(result.stdout)
    } catch {
      parsed = null
    }
    if (!parsed) throw new Error(`临时分支打包输出不是合法 JSON：${result.stdout.trim() || '(空)'}`)
    if (typeof parsed.zipPath !== 'string' || !parsed.zipPath) throw new Error('临时分支打包输出缺少 zipPath')

    process.stdout.write(`${JSON.stringify({ ...parsed, branch })}\n`)
  } catch (error) {
    if (created) {
      try {
        await retireBranch(branch, repoRoot)
      } catch (retireError) {
        process.stderr.write(`[cf-ephemeral] 退役临时分支 ${branch} 失败：${retireError?.message || retireError}\n`)
      }
    }
    throw error
  }
}

async function cmdPackageCleanup() {
  const targetBranch = String(process.argv[3] || '').trim()
  const retired = []
  if (targetBranch) {
    if (!targetBranch.startsWith(EPHEMERAL_PACKAGE_PREFIX)) {
      throw new Error(`拒绝退役非打包临时分支：${targetBranch}`)
    }
    await retireBranch(targetBranch, repoRoot)
    retired.push(targetBranch)
  } else {
    const status = await cfJson(['status'], repoRoot)
    const branches = Array.isArray(status.branches) ? status.branches : []
    for (const entry of branches) {
      const name = String(entry?.name || '').trim()
      if (!name.startsWith(EPHEMERAL_PACKAGE_PREFIX)) continue
      await retireBranch(name, repoRoot)
      retired.push(name)
    }
  }
  process.stdout.write(`${JSON.stringify({ status: 'ok', retired })}\n`)
}

async function cmdTest() {
  const branch = `${EPHEMERAL_TEST_PREFIX}${Date.now().toString(36)}-${process.pid}`
  const openJob = await cfJson(['branch', 'new', branch], repoRoot)
  const opened = await waitJob(openJob.id, repoRoot)
  const worktree = branchWorktree(opened, branch)
  let exitCode = 1
  try {
    const result = await runCf(
      ['exec', '--branch', branch, '--', 'npm', 'run', 'test'],
      worktree,
      { stdout: 'inherit', stderr: 'inherit' },
    )
    exitCode = result.code
  } finally {
    await retireBranch(branch, repoRoot)
  }
  process.exitCode = exitCode
}

async function main() {
  const sub = process.argv[2]
  switch (sub) {
    case 'package':
      await cmdPackage()
      break
    case 'package-cleanup':
      await cmdPackageCleanup()
      break
    case 'test':
      await cmdTest()
      break
    default:
      throw new Error(`未知子命令：${sub || '(空)'}\n用法：node .dev-tools/cf-adapter/run-ephemeral.mjs <package|package-cleanup|test>`)
  }
}

main().catch(error => {
  process.stderr.write(`[cf-ephemeral] ${error?.message || error}\n`)
  process.exitCode = 1
})
