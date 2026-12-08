// Optional Token Plan quota reading through the official Bailian CLI (`bl`).
// The model API key (sk-sp-) cannot query quota: Aliyun exposes it only through console
// authentication. So the plugin reuses a `bl` the person installed and logged in once
// (`bl auth login --oauth`), and never touches those credentials itself. Without `bl`,
// limits stay context-only — never a made-up number.
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { readdir } from "node:fs/promises";
import { homedir } from "node:os";
import { delimiter, join } from "node:path";

const WINDOW_FIELD = /^per(\d+)(Hour|Day|Week|Month)(Percentage|ResetTime)$/;
const UNIT_HOURS = { Hour: 1, Day: 24, Week: 24 * 7, Month: 24 * 30 };
const KNOWN = ["/opt/homebrew/bin", "/usr/local/bin", "/opt/local/bin", "/usr/bin", join(homedir(), ".local", "bin"), join(homedir(), ".npm-global", "bin")];
const string = (value) => typeof value === "string" ? value : "";
const object = (value) => typeof value === "object" && value !== null && !Array.isArray(value) ? value : {};

// GUI-launched GeckIt gets a minimal PATH; a Node manager's global bin is not on it.
async function findBl(config) {
  const explicit = string(config.blCommand) || string(process.env.GECKIT_QWEN_BL_COMMAND);
  if (explicit !== "") return existsSync(explicit) ? explicit : void 0;
  const dirs = [...(process.env.PATH ?? "").split(delimiter), ...KNOWN];
  for (const base of [join(homedir(), ".local", "share", "fnm", "node-versions"), join(homedir(), ".nvm", "versions", "node")]) {
    for (const version of await readdir(base).catch(() => [])) dirs.push(join(base, version, "installation", "bin"), join(base, version, "bin"));
  }
  const seen = new Set();
  for (const dir of dirs) {
    if (dir === "" || seen.has(dir)) continue;
    seen.add(dir);
    const file = join(dir, "bl");
    if (existsSync(file)) return file;
  }
  return void 0;
}

// The console gateway follows the endpoint region: token-plan.<region>.maas.aliyuncs.com.
function consoleOf(config) {
  const region = string(config.consoleRegion) || /token-plan\.([a-z0-9-]+)\.maas\.aliyuncs\.com/.exec(string(config.baseUrl))?.[1] || "ap-southeast-1";
  const site = string(config.consoleSite) || (region.startsWith("cn-") ? "domestic" : "international");
  return { region, site };
}

// `bl usage token-plan --output json` keeps the API's per* fields as-is; resetTime is Unix ms.
function quotasOf(answer) {
  const said = object(answer);
  if (said["hasQuotaData"] !== true) return [];
  const windows = new Map();
  for (const [field, value] of Object.entries(said)) {
    const match = WINDOW_FIELD.exec(field);
    if (match === null || typeof value !== "number" || !Number.isFinite(value)) continue;
    const [, count, unit, kind] = match;
    const key = `per${count}${unit}`;
    const window = windows.get(key) ?? { key, count: Number(count), unit };
    if (kind === "Percentage") window.percentage = value;
    else window.resetTime = value;
    windows.set(key, window);
  }
  return [...windows.values()]
    .filter((window) => window.percentage !== void 0)
    .sort((one, other) => one.count * UNIT_HOURS[one.unit] - other.count * UNIT_HOURS[other.unit])
    .map((window) => ({
      id: window.key,
      name: window.count === 1 && window.unit === "Month" ? "Monthly quota" : `${window.count}-${window.unit.toLowerCase()} quota`,
      part: Math.min(1, Math.max(0, window.percentage / 100)),
      ...window.resetTime === void 0 ? {} : { resetsAt: window.resetTime },
    }));
}

const runBl = (file, args, env) => new Promise((done) => {
  execFile(file, args, { timeout: 30000, env, windowsHide: true, maxBuffer: 1024 * 1024 }, (error, stdout) => {
    if (error !== null) { done({ error: typeof error.code === "number" ? `exit-${error.code}` : error.code ?? "error" }); return; }
    try { done({ answer: JSON.parse(stdout) }); } catch { done({ error: "bad-json" }); }
  });
});

function quotaReader({ connection, log = () => {}, now = Date.now, every = () => (15 + Math.random() * 15) * 60000, run = runBl } = {}) {
  let quotas;
  let reason;
  let next = 0;
  let reading;
  let messages = 0;
  let checked = -1;
  let checks = 0;
  const read = async (checkId) => {
    const config = await connection();
    if (config.noQuota === true || process.env.GECKIT_QWEN_NO_QUOTA === "1") { reason = "disabled"; return; }
    const file = await findBl(config);
    if (file === void 0) { reason = "bl-not-found"; log("debug", "quota.bl.missing", { checkId }); return; }
    const { region, site } = consoleOf(config);
    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("GECKIT_")));
    log("info", "quota.command.sent", { checkId, command: "usage token-plan", region, site });
    const { answer, error } = await run(file, ["usage", "token-plan", "--output", "json", "--console-site", site, "--console-region", region, "--biz-from", "geckit-claude-qwen", "--timeout", "25"], env);
    if (error !== void 0) { reason = "bl-error"; log("warn", "quota.bl.failed", { checkId, errorKind: error }); return; }
    quotas = quotasOf(answer);
    reason = void 0;
  };
  return {
    async plan() {
      const at = now();
      const messagesSinceCheck = messages - Math.max(0, checked);
      const skip = reading !== void 0 ? "in-flight" : messages === checked ? "no-new-messages" : at < next ? "cooldown" : void 0;
      if (skip !== void 0) log("debug", "quota.check.skipped", { reason: skip, messagesSinceCheck, nextCheckAt: next });
      else {
        const checkId = ++checks;
        const began = at;
        checked = messages;
        log("info", "quota.check.started", { checkId, messagesSinceCheck });
        reading = read(checkId).then(() => {
          log("info", "quota.check.completed", { checkId, quotaCount: quotas?.length ?? 0, durationMs: now() - began, nextCheckAt: next });
        }, (error) => {
          reason = "bl-error";
          log("warn", "quota.check.failed", { checkId, errorKind: error?.name ?? "Error", durationMs: now() - began });
        }).finally(() => {
          next = now() + every();
          reading = void 0;
        });
      }
      await reading;
      return {
        ...quotas === void 0 || quotas.length === 0 ? {} : { quotas },
        ...quotas !== void 0 && quotas.length > 0 || reason === void 0 || reason === "disabled" ? {} : {
          unavailableReason: reason === "bl-not-found"
            ? "Token Plan quotas need the Bailian CLI: npm install -g bailian-cli, then bl auth login --oauth (see the plugin README)."
            : "Bailian CLI could not read the Token Plan quota; the console login may be expired: bl auth login --oauth.",
        },
      };
    },
    sent() { messages += 1; },
  };
}

export { consoleOf, findBl, quotasOf, quotaReader };
