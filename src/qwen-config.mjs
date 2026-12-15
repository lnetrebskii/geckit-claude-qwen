// Qwen connection for the Claude Code tmux plugin: where the API key comes from,
// which models the endpoint serves, and the private settings file claude is started with.
// Nothing here depends on a shell function, a user settings file or a machine-specific setup.
import { execFile } from "node:child_process";
import { chmod, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";

const DEFAULTS = {
  baseUrl: "https://token-plan.ap-southeast-1.maas.aliyuncs.com/apps/anthropic",
  model: "qwen4-max",
  smallModel: "qwen3.8-flash",
  contextTokens: 256000,
  keychainService: "qwen-token-plan",
};

// Models the Aliyun token-plan endpoint serves through its Anthropic-compatible API.
const CATALOG = [
  { model: "qwen4-max", label: "Qwen 4 Max", description: "Main model, default" },
  { model: "qwen3.8-max", label: "Qwen 3.8 Max" },
  { model: "qwen3.8-flash", label: "Qwen 3.8 Flash", description: "Fast, for small tasks" },
  { model: "kimi-k2.7-code", label: "Kimi K2.7 Code" },
  { model: "glm-5.3", label: "GLM 5.3" },
  { model: "deepseek-v4-pro-0813", label: "DeepSeek V4 Pro" },
];

const object = (value) => typeof value === "object" && value !== null && !Array.isArray(value) ? value : {};
const string = (value) => typeof value === "string" ? value : "";
const positive = (value, fallback) => Number.isSafeInteger(value) && value > 0 ? value : fallback;

function configFile() {
  const xdg = string(process.env.XDG_CONFIG_HOME);
  return join(xdg === "" ? join(homedir(), ".config") : xdg, "geckit-claude-qwen", "config.json");
}

function cacheDir() {
  const xdg = string(process.env.XDG_CACHE_HOME);
  if (xdg !== "") return join(xdg, "geckit-claude-qwen");
  return process.platform === "darwin"
    ? join(homedir(), "Library", "Caches", "geckit-claude-qwen")
    : join(homedir(), ".cache", "geckit-claude-qwen");
}

const keychainKey = (service) => process.platform === "darwin"
  ? new Promise((done) => execFile("security", ["find-generic-password", "-s", service, "-w"], { timeout: 5000, windowsHide: true }, (error, stdout) => done(error ? "" : stdout.trim())))
  : Promise.resolve("");

async function readConfig() {
  try { return object(JSON.parse(await readFile(configFile(), "utf8"))); } catch { return {}; }
}

// Key sources, in order: the plugin config file, QWEN_API_KEY / ANTHROPIC_AUTH_TOKEN in the
// environment GeckIt was started with, then the macOS keychain item (service configurable).
async function connection() {
  const file = await readConfig();
  const env = process.env;
  const apiKey = string(file.apiKey) || string(env.QWEN_API_KEY) || string(env.ANTHROPIC_AUTH_TOKEN) || await keychainKey(string(file.keychainService) || DEFAULTS.keychainService);
  const listed = Array.isArray(file.models) ? file.models.map(object).filter((one) => string(one.model) !== "") : [];
  const models = listed.length > 0
    ? listed.map((one) => ({ model: string(one.model), label: string(one.label) || string(one.model), ...string(one.description) === "" ? {} : { description: string(one.description) } }))
    : CATALOG;
  return {
    apiKey: apiKey === "" ? void 0 : apiKey,
    baseUrl: string(file.baseUrl) || string(env.QWEN_BASE_URL) || DEFAULTS.baseUrl,
    model: string(file.model) || string(env.CQ_MODEL) || DEFAULTS.model,
    smallModel: string(file.smallModel) || string(env.CQ_SMALL_MODEL) || DEFAULTS.smallModel,
    contextTokens: positive(file.contextTokens, positive(Number(env.CQ_CONTEXT), DEFAULTS.contextTokens)),
    models,
    // Optional Token Plan quota reading through the Bailian CLI (see qwen-quota.mjs).
    ...string(file.blCommand) === "" ? {} : { blCommand: string(file.blCommand) },
    ...file.noQuota === true ? { noQuota: true } : {},
    ...string(file.consoleSite) === "" ? {} : { consoleSite: string(file.consoleSite) },
    ...string(file.consoleRegion) === "" ? {} : { consoleRegion: string(file.consoleRegion) },
  };
}

// Environment claude needs to talk to the Qwen endpoint instead of Anthropic.
function qwenEnv(found) {
  return {
    ANTHROPIC_BASE_URL: found.baseUrl,
    ANTHROPIC_AUTH_TOKEN: found.apiKey,
    ANTHROPIC_MODEL: found.model,
    ANTHROPIC_DEFAULT_OPUS_MODEL: found.model,
    ANTHROPIC_DEFAULT_SONNET_MODEL: found.model,
    ANTHROPIC_DEFAULT_HAIKU_MODEL: found.smallModel,
    ANTHROPIC_SMALL_FAST_MODEL: found.smallModel,
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
    CLAUDE_CODE_MAX_CONTEXT_TOKENS: String(found.contextTokens),
  };
}

function qwenModels(found) {
  return found.models.map((one) => ({
    value: one.model,
    name: one.label,
    ...one.description === void 0 ? {} : { says: one.description },
    ...one.model === found.model ? { isDefault: true } : {},
    contextWindow: found.contextTokens,
  }));
}

// The tmux pane cannot inherit GeckIt's environment (a running tmux server keeps its own),
// and a token in the launch command would stay readable in tmux metadata. So claude reads
// the connection from a private settings file instead: 0700 directory, 0600 file, no argv.
async function writeSettings(found, geckitMd) {
  const directory = cacheDir();
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const path = join(directory, "settings.json");
  const settings = {
    claudeMdExcludes: [geckitMd],
    modelPicker: { replaceBuiltInOptions: true, options: found.models },
    // Auto mode's safety check runs on Anthropic's servers and cannot pass the Qwen gateway;
    // Claude Code then stops on a screen that waits for a key. A user-level defaultMode "auto"
    // outranks `--permission-mode default` and applies to the terminal resume command, so this
    // file sets the default itself. An explicit non-default --permission-mode still wins.
    // disableAutoMode also removes "Yes, and switch to auto mode" from permission questions,
    // which otherwise put a running session back into auto mode.
    permissions: { defaultMode: "default", disableAutoMode: "disable" },
    env: qwenEnv(found),
  };
  await writeFile(path, JSON.stringify(settings), { mode: 0o600 });
  await chmod(path, 0o600);
  return path;
}

const removeSettings = () => rm(join(cacheDir(), "settings.json"), { force: true }).catch(() => void 0);

const KEY_MISSING = 'Qwen API key is not configured. Put {"apiKey":"..."} into ~/.config/geckit-claude-qwen/config.json, or start GeckIt with QWEN_API_KEY set, or on macOS run: security add-generic-password -U -s qwen-token-plan -a "$USER" -w';

export { CATALOG, DEFAULTS, KEY_MISSING, cacheDir, configFile, connection, qwenEnv, qwenModels, removeSettings, writeSettings };
