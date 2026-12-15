import './isolate-cache.mjs'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { create } from '../index.mjs'

test('opens the recent Claude tmux transcript from the tail before reading the full history', async () => {
  const config = await mkdtemp(join(tmpdir(), 'geckit-tmux-history-'))
  const previous = process.env.CLAUDE_CONFIG_DIR
  const root = '/work/tmux-fixture'
  const id = 'claude-tail'
  const folder = join(config, 'projects', '-work-tmux-fixture')
  process.env.QWEN_API_KEY = 'test-key'
  const provider = await create()
  process.env.CLAUDE_CONFIG_DIR = config
  const prompt = (uuid, text) => ({ type: 'user', uuid, message: { role: 'user', content: text } })
  const answer = (uuid, text) => ({
    type: 'assistant', uuid, message: { role: 'assistant', content: [{ type: 'text', text }] },
  })
  const turns = Array.from({ length: 40 }, (_, index) => [
    prompt(`question-${index}`, `Question ${index}`),
    answer(`answer-${index}`, `Answer ${index} · ${'é'.repeat(1600)}`),
  ]).flat()

  try {
    await mkdir(folder, { recursive: true })
    await writeFile(join(folder, `${id}.jsonl`), [
      prompt('original', 'The oldest message'),
      { type: 'attachment', data: 'x'.repeat(5 * 1024 * 1024) },
      ...turns,
    ].map(entry => JSON.stringify(entry)).join('\n'))
    const recent = await provider.recent(root, id, 60)
    const full = await provider.read(root, id)
    assert.equal(full.items[0].id, 'original')
    assert.notEqual(recent[0].id, 'original')
    assert.deepEqual(recent.slice(-60), full.items.slice(-60))
  } finally {
    provider.dispose()
    if (previous === undefined) delete process.env.CLAUDE_CONFIG_DIR
    else process.env.CLAUDE_CONFIG_DIR = previous
    await rm(config, { recursive: true, force: true })
  }
})
