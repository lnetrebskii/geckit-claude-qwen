# Runtime provenance

`src/claude-runtime.mjs` is copied from https://github.com/anetrebskii/geckit at commit `09b5b12` plus the plugin independence change in that checkout, on 2026-10-09: account, models, the session file reader and native history, MCP and browser lists. GeckIt maintainers regenerate it with `node client/scripts/export-claude-runtime.mjs` from the GeckIt checkout; it replaces this file. Otherwise edit the copy directly. Nothing fetches upstream at install or runtime.

# Fork provenance

This repository is forked from https://github.com/anetrebskii/geckit-claude-tmux at commit `8138d10` (2026-12-08). The terminal driver, transcript reading, background-task discovery, tmux location and tests are inherited unchanged except where the Qwen launch requires it. Fork-owned changes:

- `src/qwen-config.mjs` (new): key sources (config file, environment, macOS keychain), the model catalog, and the private `--settings` file carrying the Qwen endpoint environment.
- `src/qwen-quota.mjs` (new): optional Token Plan quota reading through the official Bailian CLI (`bl usage token-plan --output json`), gated like the upstream usage reader (initial check, then sent message + randomized 15–30 min cooldown); graceful context-only fallback without `bl`.
- `src/qwen-sessions.mjs` (new): registry of the session IDs this provider created, forked or launched (`$XDG_CONFIG_HOME/geckit-claude-qwen/sessions.json`, default `~/.config/...`). `~/.claude/projects` is shared with the plain Claude providers, so `list`, `search` and `hidden` return only registered sessions; without it every Claude Code transcript showed up as a Qwen conversation.
- `src/claude-runtime.mjs`: `setQwenEnv` overlay applied in `planOnly()` so direct claude spawns (version, MCP, browsers) start authenticated against the Qwen endpoint.
- `src/provider.mjs`: `plugin:claude-qwen` identity and session-ID namespacing; `launchSettings` hook in `holdTmux` (tests keep the inline-JSON fallback); API-key account instead of `claude auth status`; static models instead of `claudeModels`; no `/usage` plan session — `limits` merges the optional quota reader instead; settings file written at load and kept on dispose (for the terminal resume command and plugin reloads); permission mode `auto` is launched as `default`, because auto mode's server-side check cannot pass the Qwen gateway and its blocking screen is not a relayable question.
- `geckit-plugin.json`: `resumeCommand` resumes through the private settings file (path resolved by the shell per platform).
- `geckit-plugin.json`, `package.json`, `README.md`, tests: identity and expectations.
- `.github/workflows/tmux.yml` removed: this fork publishes no tmux binaries, and pushing workflows needs a GitHub token with the `workflow` scope. `scripts/build-tmux.sh` and the empty `tmux-binaries.json` are kept.

The license (FSL-1.1-MIT) is inherited from upstream.
