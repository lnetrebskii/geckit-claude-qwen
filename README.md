# Claude Qwen tmux plugin for GeckIt

This plugin starts or resumes ordinary interactive Claude Code in tmux, pointed at Qwen models through the Aliyun MaaS token-plan Anthropic-compatible API. Prompts go through terminal input. Replies and tool progress come from Claude's JSONL session transcript; terminal output is inspected only for working, idle and native approval/question states. The driver mechanics are the same as in [geckit-claude-tmux](https://github.com/anetrebskii/geckit-claude-tmux); this fork changes the launch configuration and the account, not the terminal handling.

Nothing depends on a shell function, a personal settings file or a machine-specific setup. The plugin carries the endpoint, the model catalog and the settings generation itself. The only per-user thing is the API key.

The plugin adds no HTTP hooks or GeckIt system instructions. It excludes the global `GECKIT.md` import for this process and does not install a GeckIt guide. User hooks, project instructions and native permission checks remain active.

## Install

1. Install the `claude` CLI and `tmux` (`brew install tmux` on macOS, `sudo apt install tmux` on Debian/Ubuntu). macOS and Linux only; Windows is not supported.
2. In GeckIt open **Settings > Assistants > Add assistant**, paste `https://github.com/lnetrebskii/geckit-claude-qwen` and press **Add**, then enable **Claude Qwen (tmux)** in the same list.
3. Provide your token-plan API key (below) and choose the assistant in a local project.

## API key

The plugin looks for the key in this order:

1. **Config file** `~/.config/geckit-claude-qwen/config.json` (`XDG_CONFIG_HOME` is honored):
   ```json
   { "apiKey": "sk-..." }
   ```
2. **Environment** GeckIt was started with: `QWEN_API_KEY`, or `ANTHROPIC_AUTH_TOKEN`.
3. **macOS keychain**, service `qwen-token-plan`. Create or update the item once in a terminal (it prompts for the key twice, hidden):
   ```sh
   security add-generic-password -U -s qwen-token-plan -a "$USER" -w
   ```

Without a key the assistant reports signed out and shows the keychain command; sending a message explains the setup instead of starting Claude.

The same config file can override the connection and the catalog:

```json
{
  "apiKey": "sk-...",
  "baseUrl": "https://token-plan.ap-southeast-1.maas.aliyuncs.com/apps/anthropic",
  "model": "qwen4-max",
  "smallModel": "qwen3.8-flash",
  "contextTokens": 256000,
  "keychainService": "qwen-token-plan",
  "models": [
    { "model": "qwen4-max", "label": "Qwen 4 Max", "description": "Main model, default" }
  ]
}
```

`CQ_MODEL`, `CQ_SMALL_MODEL` and `CQ_CONTEXT` in the environment are honored as fallbacks for `model`, `smallModel` and `contextTokens`.

## How Claude is started

The pane cannot inherit GeckIt's environment (a running tmux server keeps its own), and a token in the launch command would stay readable in tmux metadata. So the plugin writes a private settings file — `~/Library/Caches/geckit-claude-qwen/settings.json` on macOS, `~/.cache/geckit-claude-qwen/settings.json` on Linux (`XDG_CACHE_HOME` honored), directory `0700`, file `0600` — and starts `claude --settings <that file>`. The file carries:

- `env`: `ANTHROPIC_BASE_URL`, `ANTHROPIC_AUTH_TOKEN`, `ANTHROPIC_MODEL` and the Opus/Sonnet/Haiku/small-fast model defaults mapped to the Qwen models, `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1`, `CLAUDE_CODE_MAX_CONTEXT_TOKENS` (default 256000);
- `modelPicker`: the catalog below, replacing Claude's built-in options;
- `claudeMdExcludes`: the global `GECKIT.md` of the Claude config dir.

The token never appears in a command line, in tmux metadata or in logs. The file is written when the provider loads and refreshed at each session start. It is kept when the provider is disposed: a reloaded plugin and the terminal resume command use it. Your own `~/.claude` settings, hooks, permissions and authentication files are only read; conversation history lives in the same `~/.claude/projects` as ordinary Claude, so terminal conversations appear in GeckIt and can be resumed here.

Auto mode is not used: the settings file sets `permissions.defaultMode` to `default` and `permissions.disableAutoMode` to `disable` (so permission questions no longer offer "Yes, and switch to auto mode") (it outranks a user-level `defaultMode: "auto"`, also in the terminal resume command) and GeckIt's auto mode is started as `default`, because auto mode's safety check runs on Anthropic's servers and does not get through the Qwen gateway, so Claude Code would stop on an "Auto mode can't check actions in this session" screen that GeckIt cannot answer and the conversation would look hung. In `default` such actions arrive in GeckIt as ordinary permission questions.

## Terminal handover

**Copy terminal command** (and opening a conversation in a terminal) gives `cd <project> && claude --settings <settings file> --resume <session>`. The command continues the conversation against the Qwen endpoint through the same private settings file, so no token lands in the clipboard or shell history. The path is resolved by the shell: `$XDG_CACHE_HOME/geckit-claude-qwen/settings.json`, otherwise `~/Library/Caches/...` on macOS and `~/.cache/...` on Linux. The file persists, so the command also works while GeckIt is closed.

## Models

The catalog reported to GeckIt and written into `modelPicker`:

| Value | Name |
|---|---|
| `qwen4-max` | Qwen 4 Max (default) |
| `qwen3.8-max` | Qwen 3.8 Max |
| `qwen3.8-flash` | Qwen 3.8 Flash (small/fast model) |
| `kimi-k2.7-code` | Kimi K2.7 Code |
| `glm-5.3` | GLM 5.3 |
| `deepseek-v4-pro-0813` | DeepSeek V4 Pro |

Context capacity is reported as the configured `CLAUDE_CODE_MAX_CONTEXT_TOKENS` cap (default 256000) — the window Claude actually works with. No prices are claimed. A `models` array in the config file replaces the catalog.

## Token Plan quotas (optional)

The token-plan API key cannot query the plan's quota: Aliyun exposes usage only through console authentication, and the model endpoint itself reports no plan windows. So the plugin can read the real quotas — the 5-hour, weekly or monthly windows your plan actually meters, with their reset times — through the official [Bailian CLI](https://github.com/modelstudioai/cli) (`bl`), which you install and log in once. The plugin reuses that login and never sees or stores those credentials.

One-time setup in a terminal:

```sh
npm install -g bailian-cli
bl auth login --oauth --console-site international   # ap-southeast-1 endpoint; use domestic for cn-* regions
bl usage token-plan --output json                    # verify: prints per*Percentage / per*ResetTime fields
```

With `bl` installed and logged in, GeckIt's usage display gains the plan's quota windows next to the context sizes. The plugin finds `bl` on the PATH GeckIt gives it, in the usual bin directories and in fnm/nvm global bins, or at an explicit path: `"blCommand": "/abs/path/to/bl"` in the config file, or `GECKIT_QWEN_BL_COMMAND` in the environment. The console site and region are derived from `baseUrl` (`token-plan.<region>.maas.aliyuncs.com`); `"consoleSite"` and `"consoleRegion"` in the config file override them.

Checks are gated like the upstream usage reader: one initial check, then a new check only after a message was sent and a randomized 15–30 minute cooldown passed. A failed check keeps the last successful measurement. Without `bl`, or logged out, limits stay context-only and the usage display says how to enable quotas — nothing breaks and no number is made up. To turn quota reading off entirely: `"noQuota": true` in the config file, or `GECKIT_QWEN_NO_QUOTA=1`.

`bl` is spawned with GeckIt's own `GECKIT_*` variables stripped from its environment; the log carries event names, window counts and error codes only — no credentials, no quota payloads.

## Differences from geckit-claude-tmux

- **Account**: an API key, not a Claude subscription. `subscriptionOnly` is off; there is no `claude auth login`.
- **Limits**: context sizes always, plus the real Token Plan quota windows when the optional Bailian CLI integration is set up (above). No `/usage` tmux session — under a Qwen key it would show Claude's stale subscription cache, not the token plan. API errors, including rate limits, end the turn as `failed` with the error text, as in upstream; `rate_limit_event` lines in the transcript are still parsed by the shared runtime.
- **Sessions**: GeckIt IDs are namespaced `plugin:claude-qwen:<uuid>`; the native Claude session ID is the part after the prefix.
- **Models**: a static catalog instead of asking the CLI, which would answer with Anthropic's built-in list.

Everything else is inherited: typed/pasted prompts, transcript-only replies, native approvals and questions as GeckIt cards, **Send now** injection, background command/helper discovery, Stop with Ctrl+C, one-hour idle shutdown, and Chrome through GeckIt (`--no-chrome` + `--plugin-dir` while the bridge is on).

## Finding tmux

The plugin uses the first `tmux` that runs from the PATH GeckIt gives it, then from `/opt/homebrew/bin`, `/usr/local/bin`, `/opt/local/bin`, `/usr/bin`, Linuxbrew, nix and `~/.local/bin`, on its default server, so `tmux attach` reaches its sessions. `tmux-binaries.json` publishes no downloadable copies, so without a local tmux the conversation says how to install it. `scripts/build-tmux.sh` is kept from upstream; to publish own copies, add the upstream `tmux binaries` workflow (pushing it needs a GitHub token with the `workflow` scope), run it and commit the hashes to `tmux-binaries.json`.

## Logs

An updated GeckIt host passes `context.log` to this library. Its file is `<GeckIt userData>/provider-logs/plugin-claude-qwen.jsonl`, with one `.jsonl.1` backup (2 MiB each). On macOS the installed app uses `~/Library/Application Support/geckit/`. Session lifecycle and turn outcomes omit prompts, replies, tool arguments and credentials.

## Verification

Run `npm ci && npm run build && npm test`. The tests use a fake Claude program inside real tmux; no model account or API key is needed. On a machine with active tmux sessions, set `TMUX_TMPDIR` to a private directory to isolate the test server.

Behavior and verification details of the shared driver: [passive terminal UX](doc/ux/passive-terminal.md).

## Provenance

Forked from [geckit-claude-tmux](https://github.com/anetrebskii/geckit-claude-tmux); see `UPSTREAM.md` and `LICENSE` (FSL-1.1-MIT, inherited). `src/claude-runtime.mjs` is the plugin-owned copy of GeckIt's Claude code with a small Qwen environment overlay; `src/qwen-config.mjs` is the fork's connection module; `src/qwen-quota.mjs` is the optional Bailian CLI quota reader; `src/provider.mjs` is the adapter; `index.mjs` is the built entry GeckIt installs, rebuilt with `npm ci && npm run build` and committed.
