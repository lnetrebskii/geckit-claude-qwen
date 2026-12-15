import './isolate-cache.mjs'
import assert from 'node:assert/strict'
import { appendFile, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import test from 'node:test'
import { backgroundDiscovery } from '../src/background-discovery.mjs'
import { create } from '../index.mjs'
import { ACTIVITY_WINDOW, backgroundTasks } from '../src/background-tasks.mjs'

const base = Date.parse('2026-11-05T16:54:00Z')
const entry = (time, type, data) => ({ timestamp: new Date(time).toISOString(), type, ...data })
const launch = (time, id) => entry(time, 'user', { toolUseResult: { isAsync: true, agentId: id }, message: { content: [] } })
const done = (time, id, status = 'completed') => entry(time, 'user', { message: { content: `<task-notification><task-id>${id}</task-id><status>${status}</status></task-notification>` } })
const tool = (time, name, id = 'use') => entry(time, 'assistant', { isSidechain: true, message: { content: [{ type: 'tool_use', id, name, input: {} }] } })
const lines = (entries) => entries.map(JSON.stringify).join('\n') + '\n'

test('discovers resumed helpers after an old completion; independently reconciles restart, stale, stop and error', async () => {
  const folder = await mkdtemp('/private/tmp/discovery-')
  let now = base
  const path = join(folder, 'parent.jsonl')
  const helper = (id) => join(folder, 'parent', 'subagents', `agent-${id}.jsonl`)
  try {
    await mkdir(join(folder, 'parent', 'subagents'), { recursive: true })
    await writeFile(path, lines([launch(base - 10000, 'one'), done(base - 9000, 'one'), launch(base - 10000, 'two')]))
    await writeFile(helper('one'), lines([tool(base - 1000, 'mcp__claude-in-chrome__computer')]))
    await writeFile(helper('two'), lines([tool(base - 2000, 'Bash')]))
    const discovery = backgroundDiscovery({}, () => now)
    let tasks = await discovery.read(folder, 'parent', path)
    assert.equal(tasks.length, 2)
    assert.equal(tasks[0].status, 'running', 'new child activity resumes the completed ID')
    assert.equal(tasks[0].ended, undefined)
    assert.equal(tasks[0].activity, 'browser')
    assert.equal(tasks[0].activityTool, 'mcp__claude-in-chrome__computer')
    assert.equal(tasks[1].status, 'running')
    await appendFile(path, lines([done(base + 1, 'two', 'failed')]))
    tasks = await discovery.read(folder, 'parent', path)
    assert.equal(tasks[0].status, 'running')
    assert.equal(tasks[1].status, 'failed')
    await appendFile(helper('one'), lines([tool(base + 2, 'AskUserQuestion')]))
    now = base + 2
    tasks = await discovery.read(folder, 'parent', path)
    assert.equal(tasks[0].status, 'asks')
    now += ACTIVITY_WINDOW + 1
    tasks = await discovery.read(folder, 'parent', path)
    assert.equal(tasks[0].status, 'unknown', 'silence never proves completion or stop')
    const restarted = backgroundDiscovery({}, () => now)
    assert.deepEqual(await restarted.read(folder, 'parent', path), tasks, 'restart recovers the same facts without launching Claude')
    await appendFile(path, lines([done(now, 'one', 'stopped'), launch(base - 10000, 'one')]))
    tasks = await discovery.read(folder, 'parent', path)
    assert.equal(tasks[0].status, 'stopped', 'stale launch does not resurrect stopped helper')
    assert.equal(tasks[1].status, 'failed')
    await appendFile(helper('one'), lines([tool(base - 500, 'Bash')]))
    assert.equal((await discovery.read(folder, 'parent', path))[0].status, 'stopped')
  } finally { await rm(folder, { recursive: true, force: true }) }
})

test('partial records, missing telemetry and process-like shell markers never claim active or stopped helpers', async () => {
  const folder = await mkdtemp('/private/tmp/discovery-partial-')
  const path = join(folder, 'parent.jsonl')
  try {
    await writeFile(path, lines([launch(base - ACTIVITY_WINDOW - 1, 'missing')]) + JSON.stringify(launch(base, 'partial')))
    const discovery = backgroundDiscovery({}, () => base)
    let tasks = await discovery.read(folder, 'parent', path)
    assert.deepEqual(tasks.map((t) => t.status), ['unknown'])
    await appendFile(path, '\n')
    tasks = await discovery.read(folder, 'parent', path)
    assert.equal(tasks.length, 2)
    assert.equal(tasks[1].status, 'running', 'fresh launch is evidence of native acceptance')
    await writeFile(path, lines([launch(base - ACTIVITY_WINDOW - 1, 'replaced')]))
    tasks = await discovery.read(folder, 'parent', path)
    assert.deepEqual(tasks.map((t) => t.id), ['replaced'], 'truncated parent resets parser')
    assert.equal(tasks[0].status, 'unknown')
  } finally { await rm(folder, { recursive: true, force: true }) }
})

test('a newer native async launch resumes the same helper ID, but replay does not', async () => {
  const folder = await mkdtemp('/private/tmp/discovery-resume-')
  const path = join(folder, 'parent.jsonl')
  try {
    const discovery = backgroundDiscovery({}, () => base)
    await writeFile(path, lines([launch(base - 10000, 'one'), done(base - 9000, 'one'), launch(base - 10000, 'one')]))
    assert.equal((await discovery.read(folder, 'parent', path))[0].status, 'completed')
    await appendFile(path, lines([launch(base, 'one')]))
    const task = (await discovery.read(folder, 'parent', path))[0]
    assert.equal(task.status, 'running')
    assert.equal(task.ended, undefined)
    assert.equal(task.observedAt, base)
  } finally { await rm(folder, { recursive: true, force: true }) }
})

test('ignores an old successful TaskStop result after newer helper evidence', async () => {
  const tasks = backgroundTasks('/fixture', 'parent', {}, () => {}, () => base)
  await tasks.read(launch(base, 'one'))
  await tasks.read(entry(base - 1000, 'assistant', { message: { content: [{ type: 'tool_use', id: 'stop-old', name: 'TaskStop', input: { task_id: 'one' } }] } }))
  await tasks.read(entry(base - 999, 'user', { toolUseResult: { task_id: 'one', message: 'Successfully stopped task: one' }, message: { content: [{ type: 'tool_result', tool_use_id: 'stop-old', content: '' }] } }))
  assert.equal(tasks.snapshot()[0].status, 'running')
  assert.equal(tasks.snapshot()[0].observedAt, base)
})

test('coalesces concurrent discovery without skipping chunks or returning incomplete children', async () => {
  const folder = await mkdtemp('/private/tmp/discovery-concurrent-')
  const path = join(folder, 'parent.jsonl')
  try {
    const filler = JSON.stringify({ type: 'ignored', padding: 'a'.repeat(1000) }) + '\n'
    await writeFile(path, lines([launch(base, 'first')]) + filler.repeat(75) + lines([launch(base, 'middle')]) + filler.repeat(75) + lines([launch(base, 'last')]))
    const discovery = backgroundDiscovery({}, () => base)
    const rows = await Promise.all(Array.from({ length: 4 }, () => discovery.read(folder, 'parent', path)))
    for (const tasks of rows) assert.deepEqual(tasks.map((task) => task.id), ['first', 'middle', 'last'])
    await appendFile(path, lines([done(base + 1, 'middle')]))
    assert.equal((await discovery.read(folder, 'parent', path))[1].status, 'completed')
  } finally { await rm(folder, { recursive: true, force: true }) }
})

test('one notice that ends several shell tasks stops every one of them', async () => {
  const folder = await mkdtemp('/private/tmp/discovery-orphans-')
  const path = join(folder, 'parent.jsonl')
  const shell = (time, id) => entry(time, 'user', { toolUseResult: { backgroundTaskId: id }, message: { content: [] } })
  const orphans = entry(base, 'user', { message: { content: '<task-notification>\n<task-id>one</task-id>\n<task-id>two</task-id>\n<task-id>three</task-id>\n<task-id>__orphan_summary__:shell</task-id>\n<status>stopped</status>\n<summary>3 background shell command tasks didn\'t finish before the previous session ended.</summary>\n</task-notification>' } })
  try {
    await writeFile(path, lines([shell(base - 3000, 'one'), shell(base - 2000, 'two'), shell(base - 1000, 'three'), orphans]))
    const tasks = await backgroundDiscovery({}, () => base).read(folder, 'parent', path)
    assert.deepEqual(tasks.map((t) => [t.id, t.status, t.ended]), [['one', 'stopped', base], ['two', 'stopped', base], ['three', 'stopped', base]])
  } finally { await rm(folder, { recursive: true, force: true }) }
})


test('serves eligible summaries before discovery and supports older hosts in the same bundle', async () => {
  const config = await mkdtemp('/private/tmp/discovery-list-')
  const previous = process.env.CLAUDE_CONFIG_DIR
  const previousXdg = process.env.XDG_CONFIG_HOME
  process.env.CLAUDE_CONFIG_DIR = config
  process.env.XDG_CONFIG_HOME = join(config, 'xdg')
  const project = '/work/test'
  const files = join(config, 'projects', '-work-test')
  const asked = entry(base, 'user', { cwd: project, message: { content: 'Fixture conversation' } })
  try {
    await mkdir(files, { recursive: true })
    await mkdir(join(config, 'xdg', 'geckit-claude-qwen'), { recursive: true })
    await writeFile(join(config, 'xdg', 'geckit-claude-qwen', 'sessions.json'), JSON.stringify({ ids: ['owned', 'external'] }))
    await writeFile(join(files, 'owned.jsonl'), lines([asked, launch(base + 1, 'one'), done(base + 2, 'one')]))
    await writeFile(join(files, 'external.jsonl'), lines([asked]))
    process.env.QWEN_API_KEY = 'test-key'
    const plugin = await create()
    const summaries = await plugin.list([project], id => id === 'owned')
    assert.deepEqual(summaries.map(row => [row.id, row.tasks]), [['plugin:claude-qwen:owned', undefined]])
    const discovered = await plugin.listBackgroundTasks(summaries)
    assert.deepEqual(discovered.map(row => [row.id, row.tasks.map(task => task.status)]), [['plugin:claude-qwen:owned', ['completed']]])
    const inline = await plugin.list([project])
    assert.deepEqual(inline.map(row => row.id).sort(), ['plugin:claude-qwen:external', 'plugin:claude-qwen:owned'])
    assert.deepEqual(inline.find(row => row.id === 'plugin:claude-qwen:owned').tasks, discovered[0].tasks)
  } finally {
    if (previous === undefined) delete process.env.CLAUDE_CONFIG_DIR
    else process.env.CLAUDE_CONFIG_DIR = previous
    if (previousXdg === undefined) delete process.env.XDG_CONFIG_HOME
    else process.env.XDG_CONFIG_HOME = previousXdg
    await rm(config, { recursive: true, force: true })
  }
})

test('lists, searches and reveals only the sessions Claude Qwen created, not every Claude Code transcript', async () => {
  const config = await mkdtemp('/private/tmp/discovery-owned-')
  const previous = process.env.CLAUDE_CONFIG_DIR
  const previousXdg = process.env.XDG_CONFIG_HOME
  process.env.CLAUDE_CONFIG_DIR = config
  process.env.XDG_CONFIG_HOME = join(config, 'xdg')
  const project = '/work/shared'
  const files = join(config, 'projects', '-work-shared')
  const asked = entry(base, 'user', { cwd: project, message: { content: 'Shared fixture words' } })
  try {
    await mkdir(files, { recursive: true })
    await writeFile(join(files, 'plain-claude.jsonl'), lines([asked]))
    process.env.QWEN_API_KEY = 'test-key'
    const plugin = await create()
    assert.deepEqual(await plugin.list([project]), [])
    assert.deepEqual(await plugin.search([project], 'shared fixture'), [])
    assert.deepEqual(await plugin.hidden(0, Number.MAX_SAFE_INTEGER, () => true), [])

    const made = await plugin.create()
    assert.match(made, /^plugin:claude-qwen:/)
    const mine = made.slice('plugin:claude-qwen:'.length)
    await writeFile(join(files, `${mine}.jsonl`), lines([asked]))
    assert.deepEqual((await plugin.list([project])).map(row => row.id), [made])
    assert.deepEqual((await plugin.search([project], 'shared fixture')).map(row => row.id), [made])

    const again = await create()
    assert.deepEqual((await again.list([project])).map(row => row.id), [made], 'the registry survives a provider restart')
    again.dispose()
    plugin.dispose()
  } finally {
    if (previous === undefined) delete process.env.CLAUDE_CONFIG_DIR
    else process.env.CLAUDE_CONFIG_DIR = previous
    if (previousXdg === undefined) delete process.env.XDG_CONFIG_HOME
    else process.env.XDG_CONFIG_HOME = previousXdg
    await rm(config, { recursive: true, force: true })
  }
})
