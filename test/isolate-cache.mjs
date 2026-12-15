// Tests that call create() must not write or replace the real Qwen settings file.
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
process.env.XDG_CACHE_HOME = mkdtempSync(join(tmpdir(), 'qwen-cache-test-'))
