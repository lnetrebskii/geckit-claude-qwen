import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { chmod, mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { CATALOG, cacheDir, configFile, connection, qwenEnv, qwenModels, removeSettings, writeSettings } from '../src/qwen-config.mjs'
import { create } from '../index.mjs'

const sandbox = async () => {
  const dir = await mkdtemp(join(tmpdir(), 'qwen-config-test-'))
  const saved = {}
  for (const key of ['XDG_CONFIG_HOME', 'XDG_CACHE_HOME', 'QWEN_API_KEY', 'QWEN_BASE_URL', 'ANTHROPIC_AUTH_TOKEN', 'CQ_MODEL', 'CQ_SMALL_MODEL', 'CQ_CONTEXT', 'GECKIT_QWEN_NO_QUOTA', 'GECKIT_QWEN_BL_COMMAND']) {
    saved[key] = process.env[key]
    delete process.env[key]
  }
  process.env.XDG_CONFIG_HOME = join(dir, 'config')
  process.env.XDG_CACHE_HOME = join(dir, 'cache')
  return {
    dir,
    async done() {
      for (const [key, value] of Object.entries(saved)) {
        if (value === undefined) delete process.env[key]
        else process.env[key] = value
      }
      await rm(dir, { recursive: true, force: true })
    },
  }
}

test('connection works from environment alone, without any local setup', async () => {
  const box = await sandbox()
  process.env.QWEN_API_KEY = 'env-key'
  try {
    const found = await connection()
    assert.equal(found.apiKey, 'env-key')
    assert.equal(found.baseUrl, 'https://token-plan.ap-southeast-1.maas.aliyuncs.com/apps/anthropic')
    assert.equal(found.model, 'qwen4-max')
    assert.equal(found.smallModel, 'qwen3.8-flash')
    assert.equal(found.contextTokens, 256000)
    assert.deepEqual(found.models, CATALOG)
    const env = qwenEnv(found)
    assert.equal(env.ANTHROPIC_BASE_URL, found.baseUrl)
    assert.equal(env.ANTHROPIC_AUTH_TOKEN, 'env-key')
    assert.equal(env.ANTHROPIC_MODEL, 'qwen4-max')
    assert.equal(env.ANTHROPIC_DEFAULT_HAIKU_MODEL, 'qwen3.8-flash')
    assert.equal(env.ANTHROPIC_SMALL_FAST_MODEL, 'qwen3.8-flash')
    assert.equal(env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC, '1')
    assert.equal(env.CLAUDE_CODE_MAX_CONTEXT_TOKENS, '256000')
    const models = qwenModels(found)
    assert.equal(models.length, CATALOG.length)
    assert.equal(models.find((one) => one.isDefault === true).value, 'qwen4-max')
    assert(models.every((one) => one.contextWindow === 256000))
  } finally { await box.done() }
})

test('the config file overrides the environment and the catalog', async () => {
  const box = await sandbox()
  process.env.QWEN_API_KEY = 'env-key'
  process.env.CQ_MODEL = 'env-model'
  try {
    await mkdir(join(process.env.XDG_CONFIG_HOME, 'geckit-claude-qwen'), { recursive: true })
    await writeFile(configFile(), JSON.stringify({
      apiKey: 'file-key',
      baseUrl: 'https://example.invalid/apps/anthropic',
      model: 'glm-5.3',
      smallModel: 'qwen3.8-flash',
      contextTokens: 128000,
      models: [{ model: 'm1', label: 'M One', description: 'first' }, { model: 'glm-5.3' }],
    }))
    const found = await connection()
    assert.equal(found.apiKey, 'file-key')
    assert.equal(found.baseUrl, 'https://example.invalid/apps/anthropic')
    assert.equal(found.model, 'glm-5.3')
    assert.equal(found.contextTokens, 128000)
    assert.deepEqual(found.models, [{ model: 'm1', label: 'M One', description: 'first' }, { model: 'glm-5.3', label: 'glm-5.3' }])
    assert.equal(qwenModels(found).find((one) => one.isDefault === true).value, 'glm-5.3')
  } finally { await box.done() }
})

test('no key anywhere resolves to undefined, never a throw', async () => {
  const box = await sandbox()
  try {
    // Point the keychain fallback at an item that cannot exist, so the test never reads a real one.
    await mkdir(join(process.env.XDG_CONFIG_HOME, 'geckit-claude-qwen'), { recursive: true })
    await writeFile(configFile(), JSON.stringify({ keychainService: 'geckit-qwen-test-absent-item' }))
    const found = await connection()
    assert.equal(found.apiKey, undefined)
  } finally { await box.done() }
})

test('settings carry the connection privately and are removed on dispose', async () => {
  const box = await sandbox()
  process.env.QWEN_API_KEY = 'env-key'
  try {
    const found = await connection()
    const path = await writeSettings(found, '/config/GECKIT.md')
    assert.equal(path, join(cacheDir(), 'settings.json'))
    const settings = JSON.parse(await readFile(path, 'utf8'))
    assert.deepEqual(settings.claudeMdExcludes, ['/config/GECKIT.md'])
    assert.equal(settings.modelPicker.replaceBuiltInOptions, true)
    assert.equal(settings.permissions.defaultMode, 'default')
    assert.equal(settings.permissions.disableAutoMode, 'disable')
    assert.deepEqual(settings.modelPicker.options, CATALOG)
    assert.equal(settings.env.ANTHROPIC_AUTH_TOKEN, 'env-key')
    assert.equal((await stat(path)).mode & 0o777, 0o600)
    await removeSettings()
    await assert.rejects(stat(path))
  } finally { await box.done() }
})

test('the provider namespaces sessions and reports the Qwen catalog', async () => {
  const box = await sandbox()
  process.env.QWEN_API_KEY = 'test-key'
  process.env.GECKIT_QWEN_NO_QUOTA = '1'
  process.env.CLAUDE_CONFIG_DIR = join(box.dir, 'claude')
  try {
    const provider = await create()
    // Written at load, for the terminal resume command.
    const settings = join(cacheDir(), 'settings.json')
    assert.equal((await stat(settings)).mode & 0o777, 0o600)
    assert.equal(provider.id, 'plugin:claude-qwen')
    assert.equal(provider.family, 'plugin:claude-qwen')
    assert.equal(provider.subscriptionOnly, false)
    const id = await provider.create()
    assert.match(id, /^plugin:claude-qwen:[0-9a-f-]{36}$/)
    assert.equal(await provider.has('/work/absent', id), false)
    const models = await provider.models()
    assert.deepEqual(models.map((one) => one.value), CATALOG.map((one) => one.model))
    const limits = await provider.limits(['qwen4-max', 'glm-5.3'])
    assert.equal(limits.windows.get('qwen4-max'), 256000)
    assert.equal(limits.windows.get('glm-5.3'), 256000)
    const account = await provider.account()
    assert.equal(account.signedIn, true)
    assert.equal(account.key, true)
    assert.equal(account.provider, 'plugin:claude-qwen')
    provider.dispose()
    // Kept for the terminal resume command and for a reloaded provider.
    await new Promise((resolve) => setTimeout(resolve, 50))
    await stat(settings)
  } finally {
    delete process.env.CLAUDE_CONFIG_DIR
    await box.done()
  }
})

test('the manifest resume command continues a session through the settings file', async () => {
  const box = await sandbox()
  process.env.QWEN_API_KEY = 'env-key'
  const savedHome = process.env.HOME
  try {
    const { resumeCommand } = JSON.parse(await readFile(new URL('../geckit-plugin.json', import.meta.url), 'utf8')).provider
    assert.doesNotMatch(resumeCommand, /env-key/)
    const bin = join(box.dir, 'bin')
    await mkdir(bin, { recursive: true })
    await writeFile(join(bin, 'claude'), '#!/bin/sh\nprintf \'%s\\n\' "$@" > "$FAKE_CLAUDE_ARGS"\n')
    await chmod(join(bin, 'claude'), 0o755)
    // The host substitutes {id} with a single-quoted session ID.
    const line = resumeCommand.replaceAll('{id}', "'session-uuid'")
    const run = async () => {
      const out = join(box.dir, 'args.txt')
      await new Promise((resolve, reject) => execFile('/bin/sh', ['-c', line], { env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, FAKE_CLAUDE_ARGS: out } }, (error) => error ? reject(error) : resolve()))
      return (await readFile(out, 'utf8')).trim().split('\n')
    }
    // XDG_CACHE_HOME set, then the platform default under HOME.
    for (const unsetXdg of [false, true]) {
      if (unsetXdg) {
        delete process.env.XDG_CACHE_HOME
        process.env.HOME = join(box.dir, 'home')
      }
      const settings = await writeSettings(await connection(), '/config/GECKIT.md')
      assert.deepEqual(await run(), ['--settings', settings, '--resume', 'session-uuid'])
    }
  } finally {
    process.env.HOME = savedHome
    await box.done()
  }
})
