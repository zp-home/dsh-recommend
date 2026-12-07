/**
 * security-checkout.mjs - Safely shallow-checkout an untrusted public GitHub
 * repository without credentials, submodules, or LFS.
 *
 * When a repository is deleted, made private, blocked, empty, or temporarily
 * unreachable, emits a bounded `static-security-unavailable` receipt instead of
 * failing the scheduled scan workflow.
 */
import { execFile as execFileCallback } from 'node:child_process'
import { appendFile, mkdir, rm, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'
import { pathToFileURL } from 'node:url'
import { promisify } from 'node:util'

const execFile = promisify(execFileCallback)
export const VERIFICATION_FORMAT = 'dsh-plugin-verification/v1'
export const UNAVAILABLE_KIND = 'static-security-unavailable'
export const NAME_PATTERN = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/
export const UNAVAILABLE_REASONS = new Set([
  'repository-unavailable',
  'empty-repository',
  'checkout-failed',
])

const DEFAULT_GIT_TIMEOUT_MS = 120_000

/** Classify a git fetch/checkout error into a bounded public reason code. */
export function classifyCheckoutError(detail = '') {
  const text = String(detail ?? '')
  if (/couldn't find remote ref HEAD|remote branch head not found|empty repository/i.test(text)) {
    return 'empty-repository'
  }
  if (/could not read username|terminal prompts disabled|repository not found|repository .* not found|repository access blocked|repository unavailable|returned error:\s*(?:401|403|404|410|451)/i.test(text)) {
    return 'repository-unavailable'
  }
  return 'checkout-failed'
}

/** Build a schema-valid, non-sensitive unavailable receipt (no stderr or paths). */
export function createUnavailableReceipt({ repository, reason = 'checkout-failed', checkedAt = new Date().toISOString() }) {
  if (typeof repository !== 'string' || !NAME_PATTERN.test(repository)) {
    throw new Error(`invalid repository: ${repository}`)
  }
  const safeReason = UNAVAILABLE_REASONS.has(reason) ? reason : 'checkout-failed'
  return {
    format: VERIFICATION_FORMAT,
    kind: UNAVAILABLE_KIND,
    repository,
    checkedAt,
    reason: safeReason,
  }
}

/**
 * Shallow-checkout `HEAD` of a public GitHub repository without credentials.
 * Uses `git init` + `fetch` + detached `checkout` rather than `actions/checkout`
 * so malformed `.gitmodules` entries never run `git submodule foreach`.
 */
export async function checkoutTargetSource({ repository, dest, gitTimeoutMs = DEFAULT_GIT_TIMEOUT_MS }) {
  if (typeof repository !== 'string' || !NAME_PATTERN.test(repository)) {
    throw new Error(`invalid repository: ${repository}`)
  }
  if (typeof dest !== 'string' || dest.length === 0) {
    throw new Error('dest is required')
  }

  const gitOptions = {
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_LFS_SKIP_SMUDGE: '1' },
    timeout: gitTimeoutMs,
    maxBuffer: 4 * 1024 * 1024,
  }

  await rm(dest, { recursive: true, force: true })
  try {
    await execFile('git', ['init', '--quiet', dest], gitOptions)
    await execFile('git', ['-C', dest, 'remote', 'add', 'origin', `https://github.com/${repository}.git`], gitOptions)
    await execFile('git', [
      '-C', dest,
      '-c', 'protocol.version=2',
      '-c', 'credential.helper=',
      '-c', 'http.https://github.com/.extraheader=',
      '-c', 'filter.lfs.smudge=',
      '-c', 'filter.lfs.required=false',
      '-c', 'submodule.recurse=false',
      'fetch', '--depth=1', '--no-tags', '--no-recurse-submodules', 'origin', 'HEAD',
    ], gitOptions)
    await execFile('git', [
      '-C', dest,
      '-c', 'filter.lfs.smudge=',
      '-c', 'filter.lfs.required=false',
      '-c', 'submodule.recurse=false',
      'checkout', '--quiet', '--detach', 'FETCH_HEAD',
    ], gitOptions)
    const { stdout } = await execFile('git', ['-C', dest, 'rev-parse', 'HEAD'], gitOptions)
    return { ok: true, commit: stdout.trim() }
  } catch (error) {
    await rm(dest, { recursive: true, force: true }).catch(() => {})
    if (error && typeof error === 'object' && error.code === 'ENOENT') throw error
    const detail = `${error?.stderr ?? ''}\n${error?.message ?? ''}`
    const reason = classifyCheckoutError(detail)
    return {
      ok: false,
      reason,
      receipt: createUnavailableReceipt({ repository, reason }),
    }
  }
}

function arg(name) {
  const index = process.argv.indexOf(name)
  return index >= 0 ? process.argv[index + 1] : undefined
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const repository = arg('--repository')
  const dest = arg('--dest')
  const failureOut = arg('--failure-out')
  const result = await checkoutTargetSource({ repository, dest })
  const output = process.env.GITHUB_OUTPUT

  if (result.ok) {
    if (output) {
      await appendFile(output, `ok=true\ncommit=${result.commit}\n`, 'utf8')
    }
    console.log(`checked out ${repository}@${result.commit}`)
  } else {
    if (failureOut) {
      await mkdir(dirname(failureOut), { recursive: true })
      await writeFile(failureOut, `${JSON.stringify(result.receipt, null, 2)}\n`, 'utf8')
    }
    if (output) {
      await appendFile(output, `ok=false\nreason=${result.reason}\n`, 'utf8')
    }
    if (process.env.GITHUB_ACTIONS === 'true') {
      console.log(`::warning::Skipping ${repository}: ${result.reason}`)
    }
    console.warn(`unavailable ${repository}: ${result.reason}`)
  }
}
