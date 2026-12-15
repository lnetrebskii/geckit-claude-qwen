import './isolate-cache.mjs'
import assert from 'node:assert/strict'
import { chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { consoleOf, findBl, quotasOf, quotaReader } from '../src/qwen-quota.mjs'
import { configFile } from '../src/qwen-config.mjs'
import { create } from '../index.mjs'

// What `bl usage token-plan --output json` prints: the API's per* fields as-is, resetTime in Unix ms.
const FIXTURE = {
  per5HourPercentage: 42.5, per5HourResetTime: 1800000000000,
  per1WeekPercentage: 10, per1WeekResetTime: 1800003600000,
  per1MonthPercentage: 90, per1MonthResetTime: 1800086400000,
  hasQuotaData: true,
}
const QUOTAS = [
  { id: 'per5Hour', name: '5-hour quota', part: 0.425, resetsAt: 1800000000000 },
  { id: 'per1Week', name: '1-week quota', part: 0.1, resetsAt: 1800003600000 },
  { id: 'per1Month', name: 'Monthly quota', part: 0.9, resetsAt: 1800086400000 },
]

const box = async () => {
  const dir = await mkdtemp(join(tmpdir(), 'qwen-quota-test-'))
  const bl = join(dir, 'bl')
  await writeFile(bl, '')
  const saved = process.env.GECKIT_QWEN_NO_QUOTA
  delete process.env.GECKIT_QWEN_NO_QUOTA
  return {
    dir, bl,
    async done() {
      if (saved === undefined) delete process.env.GECKIT_QWEN_NO_QUOTA
      else process.env.GECKIT_QWEN_NO_QUOTA = saved
      await rm(dir, { recursive: true, force: true })
    },
  }
}

test('flat per* fields become quotas sorted by window length', () => {
  assert.deepEqual(quotasOf(FIXTURE), QUOTAS)
  assert.deepEqual(quotasOf({ hasQuotaData: false }), [])
  assert.deepEqual(quotasOf({}), [])
  assert.deepEqual(quotasOf({ per1MonthPercentage: 150, per1MonthResetTime: 'soon', hasQuotaData: true }), [{ id: 'per1Month', name: 'Monthly quota', part: 1 }])
  assert.deepEqual(quotasOf({ per2DayPercentage: 0, hasQuotaData: true }), [{ id: 'per2Day', name: '2-day quota', part: 0 }])
})

test('the console site and region follow the endpoint, with overrides', () => {
  assert.deepEqual(consoleOf({ baseUrl: 'https://token-plan.ap-southeast-1.maas.aliyuncs.com/apps/anthropic' }), { region: 'ap-southeast-1', site: 'international' })
  assert.deepEqual(consoleOf({ baseUrl: 'https://token-plan.cn-beijing.maas.aliyuncs.com/apps/anthropic' }), { region: 'cn-beijing', site: 'domestic' })
  assert.deepEqual(consoleOf({ baseUrl: 'https://example.invalid', consoleSite: 'domestic', consoleRegion: 'cn-hangzhou' }), { region: 'cn-hangzhou', site: 'domestic' })
})

test('checks are gated: once initially, then after a sent message and the cooldown', async () => {
  const b = await box()
  let clock = 1000
  let calls = 0
  let seen
  try {
    const reader = quotaReader({
      connection: async () => ({ blCommand: b.bl, baseUrl: 'https://token-plan.ap-southeast-1.maas.aliyuncs.com/apps/anthropic' }),
      now: () => clock,
      every: () => 1000,
      run: async (file, args) => { calls += 1; seen = { file, args }; return { answer: FIXTURE } },
    })
    const first = await reader.plan()
    assert.equal(calls, 1)
    assert.deepEqual(first.quotas, QUOTAS)
    assert.equal(seen.file, b.bl)
    for (const arg of ['usage', 'token-plan', '--output', 'json', '--console-site', 'international', '--console-region', 'ap-southeast-1']) assert(seen.args.includes(arg))
    await reader.plan()
    assert.equal(calls, 1, 'no new message: no new check')
    reader.sent()
    await reader.plan()
    assert.equal(calls, 1, 'cooldown holds even after a message')
    clock += 1001
    await reader.plan()
    assert.equal(calls, 2, 'message plus elapsed cooldown: a new check')
  } finally { await b.done() }
})

test('a failed check keeps the last measurement and explains how to fix it', async () => {
  const b = await box()
  let clock = 1000
  let fail = false
  try {
    const reader = quotaReader({
      connection: async () => ({ blCommand: b.bl }),
      now: () => clock,
      every: () => 1000,
      run: async () => fail ? { error: 'exit-3' } : { answer: FIXTURE },
    })
    assert.deepEqual((await reader.plan()).quotas, QUOTAS)
    fail = true
    reader.sent()
    clock += 1001
    const after = await reader.plan()
    assert.deepEqual(after.quotas, QUOTAS, 'the last successful measurement survives')
    // The host shows unavailableReason only when there are no quota rows; kept rows speak for themselves.
    assert.equal(after.unavailableReason, undefined)
  } finally { await b.done() }
})

test('no bl means context-only limits with an install hint, never an error', async () => {
  const b = await box()
  try {
    const reader = quotaReader({ connection: async () => ({ blCommand: join(b.dir, 'absent-bl') }) })
    const plan = await reader.plan()
    assert.equal(plan.quotas, undefined)
    assert.match(plan.unavailableReason, /npm install -g bailian-cli/)
    assert.equal(await findBl({ blCommand: b.bl }), b.bl)
    assert.equal(await findBl({ blCommand: join(b.dir, 'absent-bl') }), undefined)
  } finally { await b.done() }
})

test('quota reading can be turned off by config or environment', async () => {
  const b = await box()
  let calls = 0
  const run = async () => { calls += 1; return { answer: FIXTURE } }
  try {
    const off = quotaReader({ connection: async () => ({ blCommand: b.bl, noQuota: true }), run })
    assert.deepEqual(await off.plan(), {})
    process.env.GECKIT_QWEN_NO_QUOTA = '1'
    const envOff = quotaReader({ connection: async () => ({ blCommand: b.bl }), run })
    assert.deepEqual(await envOff.plan(), {})
    assert.equal(calls, 0)
  } finally { await b.done() }
})

test('the real spawn path parses bl stdout and strips GeckIt variables from its env', async () => {
  const b = await box()
  const saved = process.env.GECKIT_QUOTA_TEST_MARK
  process.env.GECKIT_QUOTA_TEST_MARK = 'present'
  try {
    const script = join(b.dir, 'fake-bl.mjs')
    await writeFile(script, '#!/usr/bin/env node\nprocess.stdout.write(JSON.stringify({ per1MonthPercentage: process.env.GECKIT_QUOTA_TEST_MARK === undefined ? 50 : 10, hasQuotaData: true }))\n')
    await chmod(script, 0o755)
    const reader = quotaReader({ connection: async () => ({ blCommand: script }) })
    const plan = await reader.plan()
    assert.deepEqual(plan.quotas, [{ id: 'per1Month', name: 'Monthly quota', part: 0.5 }])
    const failing = join(b.dir, 'failing-bl.mjs')
    await writeFile(failing, '#!/usr/bin/env node\nprocess.stderr.write(JSON.stringify({ error: { code: 3, message: "No console access token found." } }))\nprocess.exit(3)\n')
    await chmod(failing, 0o755)
    const sad = quotaReader({ connection: async () => ({ blCommand: failing }) })
    const plan2 = await sad.plan()
    assert.equal(plan2.quotas, undefined)
    assert.match(plan2.unavailableReason, /bl auth login --oauth/)
  } finally {
    if (saved === undefined) delete process.env.GECKIT_QUOTA_TEST_MARK
    else process.env.GECKIT_QUOTA_TEST_MARK = saved
    await b.done()
  }
})

test('the provider reports Token Plan quotas through limits when bl answers', async () => {
  const b = await box()
  const saved = {}
  for (const key of ['XDG_CONFIG_HOME', 'QWEN_API_KEY', 'GECKIT_QWEN_NO_QUOTA']) {
    saved[key] = process.env[key]
    delete process.env[key]
  }
  process.env.XDG_CONFIG_HOME = join(b.dir, 'config')
  process.env.QWEN_API_KEY = 'test-key'
  try {
    const script = join(b.dir, 'fake-bl.mjs')
    await writeFile(script, `#!/usr/bin/env node\nprocess.stdout.write(${JSON.stringify(JSON.stringify(FIXTURE))})\n`)
    await chmod(script, 0o755)
    await mkdir(join(process.env.XDG_CONFIG_HOME, 'geckit-claude-qwen'), { recursive: true })
    await writeFile(configFile(), JSON.stringify({ blCommand: script }))
    const provider = await create()
    const limits = await provider.limits(['qwen4-max'])
    assert.equal(limits.windows.get('qwen4-max'), 256000)
    assert.deepEqual(limits.quotas, QUOTAS)
    assert.equal(limits.unavailableReason, undefined)
    provider.dispose()
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
    await b.done()
  }
})
