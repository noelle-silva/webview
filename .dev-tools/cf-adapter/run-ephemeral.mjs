import { spawn } from 'node:child_process'
import path from 'node:path'
import process from 'node:process'
import { fileURLToPath } from 'node:url'

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
const ephemeralBranchPrefix = '000-ephemeral/pkg-'

function cmdQuote(value) {
  const raw = String(value)
  if (!raw) return '""'
  if (!/[\s"^&|<>%]/.test(raw)) return raw
  return `"${raw.replaceAll('%', '%%').replace(/["^]/g, match => `^${match}`)}"`
}

function cliSpec(args) {
  if (process.platform === 'win32') {
    return {
      command: process.env.ComSpec || 'cmd.exe',
      args: ['/d', '/s', '/c', ['eucli-cf.cmd', ...args].map(cmdQuote).join(' ')],
    }
  }
  return { command: 'eucli-cf', args }
}

function spawnCaptured(args, cwd, stdio) {
  return new Promise((resolve, reject) => {
    const spec = cliSpec(args)
    const child = spawn(spec.command, spec.args, { cwd, stdio, shell: false })
    const chunks = []
    if (child.stdout) child.stdout.on('data', chunk => chunks.push(chunk))
    child.on('error', reject)
    child.on('exit', code => resolve({ code: code ?? 0, stdout: Buffer.concat(chunks).toString('utf8') }))
  })
}

async function cfJson(args, cwd) {
  const result = await spawnCaptured(args, cwd, ['ignore', 'pipe', 'inherit'])
  let parsed = null
  try {
    parsed = JSON.parse(result.stdout.trim())
  } catch {
    // 解析失败时统一按下方错误路径上报
  }
  if (result.code !== 0) {
    throw new Error(`eucli-cf ${args.join(' ')} 失败（退出码 ${result.code}）：${parsed?.reason || result.stdout.trim() || '(无输出)'}`)
  }
  if (!parsed) throw new Error(`eucli-cf ${args.join(' ')} 输出不是合法 JSON：${result.stdout.trim() || '(空输出)'}`)
  return parsed
}

async function waitJob(jobId, cwd) {
  let job = null
  for (let round = 0; round < 6; round += 1) {
    job = await cfJson(['wait', jobId, '--timeout', '300'], cwd)
    if (job.state !== 'running') break
  }
  if (job?.state !== 'succeeded') {
    throw new Error(`作业 ${jobId} 未成功结束（state=${job?.state || 'unknown'}）`)
  }
  return job
}

async function retireBranch(branch, cwd) {
  const job = await cfJson(['branch', 'retire', branch], cwd)
  await waitJob(job.id, cwd)
  process.stderr.write(`[cf-ephemeral] retired ${branch}\n`)
}

async function awaitBranchWorktree(jobId, branch) {
  const job = await waitJob(jobId, repoRoot)
  const result = job.result || {}
  if (!result.worktree) throw new Error(`临时分支 ${branch} 未返回工作树路径`)
  if (result.depsStatus === 'failed') throw new Error(`临时分支 ${branch} 依赖准备失败（depsStatus=failed）`)
  return result.worktree
}

async function openBranch(branch) {
  const created = await cfJson(['branch', 'new', branch], repoRoot)
  return await awaitBranchWorktree(created.id, branch)
}

async function execBranch(branch, worktree, command, stdio) {
  return await spawnCaptured(['exec', '--branch', branch, '--', ...command], worktree, stdio)
}

async function cmdPackage() {
  const branch = `000-ephemeral/pkg-${Date.now().toString(36)}-${process.pid}`
  let branchCreated = false
  try {
    const created = await cfJson(['branch', 'new', branch], repoRoot)
    branchCreated = true
    const worktree = await awaitBranchWorktree(created.id, branch)

    const run = await execBranch(branch, worktree, ['node', '.dev-tools/cf-adapter/index.mjs', 'package'], [
      'ignore',
      'pipe',
      'inherit',
    ])
    if (run.code !== 0) throw new Error(`打包子命令失败（退出码 ${run.code}）`)
    let parsed = null
    try {
      parsed = JSON.parse(run.stdout.trim())
    } catch {
      throw new Error(`打包子命令 stdout 不是合法 JSON：${run.stdout.trim() || '(空输出)'}`)
    }
    if (!parsed?.zipPath) throw new Error('打包子命令输出缺少 zipPath')
    process.stdout.write(`${JSON.stringify({ ...parsed, branch })}\n`)
  } catch (error) {
    if (branchCreated) {
      try {
        await retireBranch(branch, repoRoot)
      } catch (retireError) {
        process.stderr.write(`[cf-ephemeral] 退役临时分支 ${branch} 失败: ${retireError?.message || retireError}\n`)
      }
    }
    process.stderr.write(`[cf-ephemeral] package 失败: ${error?.message || error}\n`)
    process.exitCode = 1
  }
}

async function cmdPackageCleanup() {
  const targetBranch = String(process.argv[3] || '').trim()
  const retired = []
  if (targetBranch) {
    if (!targetBranch.startsWith(ephemeralBranchPrefix)) {
      throw new Error(`拒绝退役非临时打包分支：${targetBranch}`)
    }
    await retireBranch(targetBranch, repoRoot)
    retired.push(targetBranch)
  } else {
    const status = await cfJson(['status'], repoRoot)
    for (const item of status.branches || []) {
      const name = String(item?.name || '')
      if (!name.startsWith(ephemeralBranchPrefix)) continue
      await retireBranch(name, repoRoot)
      retired.push(name)
    }
  }
  process.stdout.write(`${JSON.stringify({ status: 'ok', retired })}\n`)
}

async function cmdTest() {
  const branch = `000-ephemeral/test-${Date.now().toString(36)}-${process.pid}`
  const worktree = await openBranch(branch)
  let exitCode = 1
  try {
    const run = await execBranch(branch, worktree, ['npm', 'run', 'test'], ['inherit', 'inherit', 'inherit'])
    exitCode = run.code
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
      process.stderr.write(`未知 run-ephemeral 子命令: ${sub || '(空)'}\n`)
      process.exitCode = 1
  }
}

main().catch(error => {
  process.stderr.write(`[cf-ephemeral] ${error?.message || error}\n`)
  process.exitCode = 1
})
