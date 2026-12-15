import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import { createInterface } from "node:readline";
import { mkdir, mkdtemp, open, rm, stat, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import * as claude from "./claude-runtime.mjs";
import { backgroundTasks } from "./background-tasks.mjs";
import { backgroundDiscovery } from "./background-discovery.mjs";
import { findTmux, locateTmux } from "./tmux-binary.mjs";
import { KEY_MISSING, connection as qwenConnection, qwenEnv, qwenModels, writeSettings } from "./qwen-config.mjs";
import { quotaReader } from "./qwen-quota.mjs";
import { ownedSessions } from "./qwen-sessions.mjs";
const FAMILY = "plugin:claude-qwen";
const mirror = (id) => id.startsWith(`${FAMILY}:`) ? id : `${FAMILY}:${id}`;
const native = (id) => id.startsWith(`${FAMILY}:`) ? id.slice(FAMILY.length + 1) : id;
const typingDelay = () => 15 + Math.floor(Math.random() * 31);
const object = (value) => typeof value === "object" && value !== null && !Array.isArray(value) ? value : {};
const string = (value) => typeof value === "string" ? value : "";
const quote = (value) => `'${value.replaceAll("'", "'\\''")}'`;
// settings is the --settings value: a private file path (Qwen launch) or inline JSON (tests).
// Auto mode's safety check runs on Anthropic's servers and never gets through the Qwen gateway:
// Claude Code then stops on an "Auto mode can't check actions" screen that waits for a key and
// is not a question GeckIt can relay, so the session looks hung. Run auto as default instead:
// actions that need the check become ordinary permission questions.
const terminalMode = (mode) => mode === "auto" ? "default" : mode;
const terminalArgs = (options, settings) => [
  "--permission-mode", terminalMode(options.mode),
  "--settings", settings,
  ...options.model === void 0 ? [] : ["--model", options.model],
  ...options.resume ? ["--resume", options.id] : ["--session-id", options.id],
  ...options.resume || options.fork === void 0 ? [] : ["--fork-session", "--resume", options.fork.from, ...options.fork.at === void 0 ? [] : ["--resume-session-at", options.fork.at]],
  ...options.browser === void 0 ? [] : ["--no-chrome", "--plugin-dir", options.browser.pluginDir, "--append-system-prompt", options.browser.rule]
];

const plain = (text) => text.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '').replaceAll('\u00a0', ' ')

function terminalScreen(text) {
  const lines = plain(text).replace(/(Claude Code will automatically (?:deny|block) this request)\s+in\s+\d+:\d{2}(?=,\s+to avoid\b)/g, '$1').split('\n').map((line) => line.trimEnd())
  const bottom = lines.findLastIndex((line) => line !== '')
  const emptyRail = /^ +│$/
  const tail = lines.slice(Math.max(0, bottom - 1), bottom + 1)
  if (tail.length === 2 && tail.every((line) => line.endsWith('│')) && tail.some((line) => emptyRail.test(line))) {
    for (let row = bottom; row >= 0 && lines[row].endsWith('│'); row--) {
      lines[row] = lines[row].slice(0, -1).trimEnd()
    }
  }
  const trust = /Quick safety check:\s*Is this a project you created or one you trust\?/i.test(lines.join('\n')) && /Enter to confirm/i.test(text)
  const trustFocus = lines.some((line) => /^\s*[❯›>]\s*No, exit\s*$/.test(line)) ? 0 : lines.some((line) => /^\s*[❯›>]\s*Yes, I trust this folder\s*$/.test(line)) ? 1 : -1
  const prompt = lines.findLastIndex((line) => /^\s*[❯›>](?:\s|$)/.test(line) && !/^\s*[❯›>]\s*(?:\d+[.)]|\[[ ✓✔xX]\]\s+|(?:Submit|Next|Enable selected)\s*$)/.test(line))
  const selected = lines.findLastIndex((line) => /^\s*[❯›>]\s*(?:\d+[.)]\s+|(?:Submit|Next)\s*$)/.test(line))
  const review = lines.some((line) => line.trim() === 'Review your answers') && /(?:^|\n)\s*(?:[❯›>]\s*)?1[.)]\s+Submit answers\s*\n\s*(?:[❯›>]\s*)?2[.)]\s+Cancel\s*$/.test(lines.join('\n'))
  const hookAt = lines.slice(0, selected).findLastIndex((line) => /^\s*(?:[│┃]\s*)?Hook PreToolUse:\S+ requires confirmation for this command:\s*$/.test(line))
  const hook = hookAt !== -1 && /(?:^|\n)\s*Do you want to proceed\?\s*\n\s*(?:[❯›>]\s*)?1[.)]\s+Yes\s*\n\s*(?:[❯›>]\s*)?2[.)]\s+No\s*(?:\n\s*Esc to cancel[^\n]*)?\s*$/.test(lines.slice(hookAt).join('\n'))
  const mcpAt = lines.findLastIndex((line) => /^\s*\d+ new MCP servers? found in this project\s*$/.test(line));
  const footer = lines.findLastIndex((line) => line.trim() !== '');
  if (mcpAt > prompt && /Space to select\s*·\s*Esc to reject all\s*$/.test(lines[footer] ?? '')) {
    const titleEnd = lines.findIndex((line, at) => at > mcpAt && /^\s*(?:[❯›>]\s*)?\[[ ✓✔xX]\]\s+/.test(line));
    const rows = lines.slice(titleEnd, footer).filter((line) => line.trim() !== '');
    if (titleEnd !== -1 && rows.length > 1 && rows.at(-1).replace(/^\s*[❯›>]\s*/, '').trim() === 'Enable selected' && rows.slice(0, -1).every((line) => /^\s*(?:[❯›>]\s*)?\[[ ✓✔xX]\]\s+\S/.test(line))) {
      const focus = rows.findIndex((line) => /^\s*[❯›>]/.test(line));
      if (focus !== -1) {
        const options = rows.map((line, at) => ({ label: line.replace(/^\s*[❯›>]\s*/, '').trim(), key: at < rows.length - 1 ? 'Space' : 'Enter' }));
        options.push({ label: 'Reject all', key: 'Escape' });
        const title = lines.slice(mcpAt, titleEnd).map((line) => line.trim()).filter(Boolean).join('\n');
        return { kind: 'question', title, options, focus, signature: JSON.stringify({ title, options }), trust, trustFocus, multiple: true };
      }
    }
  }
  if (selected !== -1 && selected > prompt && (hook || review || /Enter to (?:select|confirm)|Esc to (?:cancel|go back)|↑.*↓|up.*down.*select/i.test(lines.slice(selected + 1).join('\n')))) {
    const choice = /^\s*(?:[❯›>]\s*)?(\d+)[.)]\s+(.+)$/
    const groups = []
    for (const [at, line] of lines.entries()) {
      const match = choice.exec(line)
      if (match === null) continue
      const option = { at, number: Number(match[1]), label: match[2].trim() }
      if (option.number !== (groups.at(-1)?.at(-1)?.number ?? 0) + 1) groups.push([])
      if (groups.length === 0) groups.push([])
      groups.at(-1).push(option)
    }
    const group = groups.find((options) => options.some((option) => option.at === selected)) ?? groups.findLast((options) => options.some((option) => option.at < selected && /^\[[ ✓✔xX]\]\s/.test(option.label))) ?? []
    const multiple = group.some((option) => /^\[[ ✓✔xX]\]\s/.test(option.label))
    if (multiple) {
      const submit = lines.findIndex((line, at) => at > (group.findLast((option) => /^\[[ ✓✔xX]\]\s/.test(option.label))?.at ?? selected) && /^\s*(?:[❯›>]\s*)?(?:Submit|Next)\s*$/.test(line))
      if (submit !== -1) {
        const input = group.findLast((option) => option.at < submit)
        if (input !== undefined) input.input = true
        group.push({ at: submit, label: lines[submit].replace(/^\s*[❯›>]\s*/, '').trim() })
        group.sort((one, other) => one.at - other.at)
      }
    }
    const first = group[0]?.at ?? selected
    const border = lines.slice(0, first).findLastIndex((line) => /^\s*[─━-]{3}/.test(line))
    const above = lines.slice(border + 1, first).filter((line) => line.trim() !== '')
    const title = (hook ? lines.slice(hookAt, first) : review ? lines.slice(lines.findLastIndex((line, at) => at < first && line.trim() === 'Review your answers'), first) : above.slice(-6)).map((line) => line.trim()).join('\n').trim() || 'Choose an option'
    const options = group.map(({ number, label, input }) => ({ number, label, ...input ? { input } : {} }))
    const focus = group.findIndex((option) => option.at === selected)
    const signature = JSON.stringify({ title, options })
    return { kind: 'question', title, options, focus, signature, trust, trustFocus, multiple }
  }
  // Git prints `* main...origin/main`; a spinner's dots end its label.
  const busy = lines.some((line) => /^\s*[✻✽✶✳✢·*].*(?:…|\.\.\.(?=\s|[│┃(]|$)|esc to interrupt|ctrl\+c to interrupt|escape to interrupt)/i.test(line))
  const bordered = prompt > 0 && /^\s*[─━-]{3}/.test(lines[prompt - 1]) && /^\s*[─━-]{3}/.test(lines[prompt + 1] ?? '')
  const blockedAt = lines.slice(0, prompt).findLastIndex((line) => /^\s*[●•]?\s*UserPromptSubmit operation blocked by hook:\s*$/.test(line))
  const blocked = bordered && blockedAt !== -1 ? lines.slice(blockedAt, prompt - 1).join('\n').replace(/^\s*[●•]\s*/, '').split('\n\nOriginal prompt:')[0].trim() : undefined
  return { kind: busy ? 'working' : bordered ? 'idle' : 'unknown', trust, trustFocus, ...blocked === undefined ? {} : { blocked } }
}

const bare = (label) => label.replace(/^\[[ ✓✔xX]\]\s+/, '').trim()

// The terminal shows a long AskUserQuestion wrapped and cut to the lines above its options.
// When the transcript holds the pending call whose options are on screen, use its full text.
function questionText(screen, asked) {
  const shown = new Set(screen.options.map((option) => bare(option.label)))
  for (const raw of asked?.questions ?? []) {
    const one = object(raw)
    const options = Array.isArray(one.options) ? one.options.map(object) : []
    const labels = options.map((option) => string(option.label)).filter(Boolean)
    if (string(one.question) === '' || labels.length === 0 || !labels.every((label) => shown.has(label))) continue
    const described = options.filter((option) => string(option.description) !== '').map((option) => `• ${string(option.label)}: ${string(option.description)}`)
    return [string(one.header), string(one.question), ...described.length > 0 ? ['', ...described] : []].filter((line, at) => at > 0 || line !== '').join('\n')
  }
  return screen.title
}

function holdTmux(runtime, options, hear, left, sent = () => {}, log = () => {}) {
  const { claudeCommand, OFF_PLAN, planOnly, claudeState, readClaude, claudeFile } = runtime;
  // The tmux client and server must never carry the Qwen token: a running server keeps its
  // environment, and tmux metadata stays queryable. The pane reads it from the settings file.
  const environment = () => Object.fromEntries(Object.entries(planOnly()).filter(([key]) => !key.startsWith("GECKIT_") && !OFF_PLAN.includes(key)));
  const program = runtime.tmux ?? findTmux;
  const tmux = (args, input) => program().then(({ file, server }) => new Promise((resolve, reject) => {
    const child = execFile(file, [...server, ...args], { env: environment(), windowsHide: true }, (error, stdout, stderr) => {
      if (error !== null) reject(new Error(stderr.trim() || error.message));
      else resolve(stdout.trim());
    });
    if (input !== void 0) child.stdin?.end(input);
  }));
  if (process.platform === "win32" || options.root.startsWith("ssh://")) throw new Error("tmux mode is available for local macOS and Linux projects.");
  const name = `claude-${options.id.slice(0, 8)}-${randomUUID().slice(0, 8)}`;
  const alive = () => tmux(["display-message", "-p", "-t", name, "#{pane_dead}"]).then((dead) => dead !== "1", () => false);
  const state = claudeState(options.root);
  let offset = 0;
  let remainder = Buffer.alloc(0);
  let running = false;
  let ended = false;
  let turn = false;
  let stopping = false;
  let activity = false;
  let failure = "";
  let blocked = false;
  let previousBlock;
  let idle = 0;
  let pending;
  let asked;
  let answering = false;
  let reading = Promise.resolve();
  let poll;
  let polls = 0;
  let starting;
  let trustHandled = false;
  let imagesDirectory;
  let submitting = false;
  const emit = (items = [], gone = [], signals = []) => {
    if (ended) return;
    for (const signal of signals) {
      if (signal.kind === "begun") log("info", "session.turn.begun", { session: options.id });
      if (signal.kind === "ended") log(signal.how === "failed" ? "warn" : "info", "session.turn.ended", { session: options.id, outcome: signal.how });
    }
    hear({ items, gone, signals });
  };
  const tasks = backgroundTasks(options.root, options.id, environment(), (task) => emit([], [], [{ kind: "task", task }]));
  const read = async () => {
    const path = await claudeFile(options.root, options.id);
    if (path === void 0) return;
    tasks.transcript(path);
    const size = (await stat(path)).size;
    if (size < offset) {
      offset = 0;
      remainder = Buffer.alloc(0);
    }
    if (size === offset) return;
    const file = await open(path, "r");
    let bytes;
    try {
      bytes = Buffer.alloc(size - offset);
      const result = await file.read(bytes, 0, bytes.length, offset);
      bytes = bytes.subarray(0, result.bytesRead);
      offset += result.bytesRead;
    } finally {
      await file.close();
    }
    const joined = Buffer.concat([remainder, bytes]);
    const end = joined.lastIndexOf(10);
    if (end < 0) {
      remainder = joined;
      return;
    }
    remainder = joined.subarray(end + 1);
    for (const line of joined.subarray(0, end).toString("utf8").split("\n")) {
      let entry;
      try {
        entry = JSON.parse(line);
      } catch {
        continue;
      }
      await tasks.read(entry);
      if (entry["isSidechain"] === true) continue;
      if (entry["type"] === "system" && entry["subtype"] === "local_command" && entry["commandRun"] !== void 0) activity = true;
      if (entry["isMeta"] === true) continue;
      const type = string(entry["type"]);
      for (const raw of Array.isArray(object(entry["message"])["content"]) ? entry["message"]["content"] : []) {
        const block = object(raw);
        if (type === "assistant" && block["type"] === "tool_use" && block["name"] === "AskUserQuestion") asked = { id: string(block["id"]), questions: Array.isArray(object(block["input"])["questions"]) ? block["input"]["questions"] : [] };
        else if (type === "user" && block["type"] === "tool_result" && asked !== void 0 && block["tool_use_id"] === asked.id) asked = void 0;
      }
      if (type === "cost-state") {
        const cost = entry["totalCostUSD"];
        if (typeof cost === "number") emit([], [], [{ kind: "spend", cost }]);
        continue;
      }
      if (type !== "assistant" && type !== "user" && type !== "system" && type !== "rate_limit_event") continue;
      const parsed = readClaude(state, type === "user" ? { ...entry, tool_use_result: entry["toolUseResult"] } : entry);
      const rejection = parsed.signals.find((signal) => signal.kind === "ended" && signal.how === "blocked") ?? (typeof state.hookBlocked === "string" ? { text: state.hookBlocked } : void 0);
      if (rejection !== void 0) { failure = rejection.text ?? "Blocked by hook."; blocked = true; activity = true; }
      const model = type === "assistant" ? string(object(entry["message"])["model"]) : "";
      if (type === "assistant" && parsed.items.length > 0) activity = true;
      if (!turn && parsed.items.some((item) => item.kind === "theirs")) {
        turn = true;
        emit([], [], [{ kind: "begun" }]);
      }
      if (type === "assistant" && entry["isApiErrorMessage"] === true) {
        failure = string(object(entry["message"])["content"]?.find?.((part) => part.type === "text")?.text) || "Claude Code API request failed.";
        activity = true;
      } else if (model !== "" && model !== "<synthetic>") failure = "";
      emit(parsed.items, parsed.gone, [...parsed.signals.filter((signal) => signal.kind !== "ended" && signal.kind !== "asks"), ...model === "" || model === "<synthetic>" ? [] : [{ kind: "model", model }]]);
    }
  };

  const clearImages = async () => {
    if (imagesDirectory === void 0) return;
    const directory = imagesDirectory;
    imagesDirectory = void 0;
    await rm(directory, { recursive: true, force: true });
  };
  const imagesIn = async (images) => {
    if (images.length === 0) return [];
    imagesDirectory ??= await mkdtemp(join(tmpdir(), "claude-images-"));
    const extensions = { "image/jpeg": ".jpg", "image/png": ".png", "image/gif": ".gif", "image/webp": ".webp" };
    const paths = [];
    for (const image of images) {
      const path = join(imagesDirectory, `${randomUUID()}${extensions[image.media] ?? ".img"}`);
      await writeFile(path, Buffer.from(image.data, "base64"), { mode: 0o600, flag: "wx" });
      paths.push(path);
    }
    return paths;
  };
  const resolveQuestion = () => {
    if (pending === void 0) return;
    emit([], [`card:${pending.id}`], [{ kind: "resolved", ask: pending.id }]);
    pending = void 0;
  };
  const ask = (screen) => {
    // Claude Code may show the dialog before the AskUserQuestion call reaches the transcript:
    // ask again once the full text is known instead of keeping the wrapped screen tail.
    const question = questionText(screen, asked);
    if (pending?.signature === screen.signature && pending.question === question) return;
    resolveQuestion();
    pending = { ...screen, question, id: `terminal:${randomUUID()}` };
    emit([], [], [{ kind: "asks", ask: pending.id, wanted: { kind: "question", question, choices: screen.options.map((option) => option.label) } }]);
  };
  const confirmTrust = async (screen) => {
    if (!screen.trust || trustHandled || screen.trustFocus === -1) return;
    if (screen.trustFocus === 0) {
      await tmux(["send-keys", "-t", name, "Down"]);
      await delay(700);
      screen = terminalScreen(await tmux(["capture-pane", "-p", "-t", name]));
    }
    if (!screen.trust || screen.trustFocus !== 1) return;
    await tmux(["send-keys", "-t", name, "Enter"]);
    trustHandled = true;
  };
  const inspect = async () => {
    if (!running || ended || answering || submitting) return;
    const text = await tmux(["capture-pane", "-p", "-t", name]);
    if (ended) return;
    const screen = terminalScreen(text);
    if (turn && screen.kind === "idle" && screen.blocked !== void 0 && screen.blocked !== previousBlock) {
      failure = screen.blocked;
      blocked = true;
      activity = true;
    }
    if (screen.trust && !trustHandled) {
      await confirmTrust(screen);
      return;
    }
    if (screen.kind === "question") {
      idle = 0;
      activity = true;
      ask(screen);
    } else {
      resolveQuestion();
      if (screen.kind === "working") {
        activity = true;
        if (!turn) { turn = true; emit([], [], [{ kind: "begun" }]); }
      }
      if (turn && screen.kind === "idle" && (activity || stopping) && remainder.length === 0) idle += 1;
      else idle = 0;
      if (idle >= 2) {
        await read();
        if (remainder.length !== 0) { idle = 0; return; }
        if (!await alive()) throw new Error("Claude Code exited.");
        turn = false;
        await clearImages();
        emit([], [], [{ kind: "ended", how: stopping ? "stopped" : blocked ? "blocked" : failure === "" ? "done" : "failed", ...failure === "" ? {} : { text: failure } }]);
        stopping = false;
        activity = false;
        idle = 0;
      }
    }
  };
  const catchUp = () => {
    reading = reading.then(async () => {
      if (submitting) return;
      if (++polls % 4 === 0 && !await alive()) throw new Error("Claude Code exited.");
      await read();
      await tasks.poll();
      await inspect();
    }).catch(async () => {
      if (!running || ended) return;
      if (await alive()) return;
      if (turn) emit([], [], [{ kind: "ended", how: "failed", text: "Claude Code exited." }]);
      void close();
    });
    return reading;
  };
  const start = async (recovering = false) => {
    if (ended || stopping) return;
    const path = await claudeFile(options.root, options.id);
    if (!recovering && path !== void 0) {
      offset = (await stat(path)).size;
      if (offset > 0) {
        const lines = createInterface({ input: createReadStream(path, { end: offset - 1 }), crlfDelay: Infinity });
        try {
          for await (const line of lines) {
            let entry;
            try { entry = JSON.parse(line); } catch { continue; }
            await tasks.read(entry, true);
          }
        } finally { lines.close(); }
        tasks.transcript(path);
        tasks.unconfirmed(true);
        await tasks.poll(true);
        tasks.publish();
      }
    }
    const env = environment();
    const omitted = [...OFF_PLAN, ...Object.keys(planOnly()).filter((key) => key.startsWith("GECKIT_"))];
    const config = env.CLAUDE_CONFIG_DIR ?? join(homedir(), ".claude");
    const settings = runtime.launchSettings === void 0
      ? JSON.stringify({ claudeMdExcludes: [join(config, "GECKIT.md")] })
      : await runtime.launchSettings(options, env);
    const launch = ["exec", "env", ...omitted.flatMap((key) => ["-u", key]), `PATH=${env.PATH ?? ""}`, ...env.CLAUDE_CONFIG_DIR === void 0 ? [] : [`CLAUDE_CONFIG_DIR=${env.CLAUDE_CONFIG_DIR}`], claudeCommand(env), ...terminalArgs(recovering && path !== void 0 ? { ...options, resume: true } : options, settings)].map(quote).join(" ");
    if (ended || stopping) return;
    await tmux(["new-session", "-d", "-s", name, "-x", "140", "-y", "50", "-c", options.root, launch, ";", "set-option", "-p", "-t", name, "remain-on-exit", "on"]);
    if (ended || stopping) { await tmux(["kill-session", "-t", name]).catch(() => void 0); return; }
    running = true;
    log("info", "session.started", { session: options.id, resumed: options.resume === true || recovering && path !== void 0 });
    poll = setInterval(() => { void catchUp(); }, 500);
  };
  const waitForPrompt = async () => {
    for (let attempt = 0; attempt < 600; attempt += 1) {
      if (ended || stopping) throw new Error("Claude Code session ended before input was ready.");
      if (!await alive()) {
        const output = plain(await tmux(["capture-pane", "-p", "-S", "-50", "-t", name]).catch(() => "")).trim().slice(-2000);
        throw new Error(["Claude Code exited before it was ready for input.", output].filter(Boolean).join("\n"));
      }
      if (answering) { attempt = 0; await delay(100); continue; }
      const screen = terminalScreen(await tmux(["capture-pane", "-p", "-t", name]));
      if (screen.trust && !trustHandled) await confirmTrust(screen);
      else if (screen.kind === "question") { attempt = 0; ask(screen); }
      else {
        resolveQuestion();
        if (screen.kind === "idle") return;
      }
      await delay(100);
    }
    const output = plain(await tmux(["capture-pane", "-p", "-S", "-50", "-t", name]).catch(() => "")).trim().slice(-2000);
    throw new Error(["Claude Code did not become ready for input.", output].filter(Boolean).join("\n"));
  };
  const keys = async (text, ready = () => {
    if (ended || stopping) throw new Error("Claude Code session ended before input was sent.");
  }, submit = true, prefix) => {
    const characters = Array.from(text);
    const pasteAt = prefix ?? (characters.length > 80 ? 12 : characters.length);
    for (const character of characters.slice(0, pasteAt)) {
      await ready?.();
      if (character === "\n") {
        await tmux(["send-keys", "-l", "-t", name, "\\"]);
        await tmux(["send-keys", "-t", name, "Enter"]);
      } else {
        await tmux(["send-keys", "-l", "-t", name, character]);
      }
      await delay(typingDelay());
    }
    if (pasteAt < characters.length) {
      const buffer = `geckit-${randomUUID()}`;
      try {
        await ready?.();
        await tmux(["load-buffer", "-b", buffer, "-"], characters.slice(pasteAt).join(""));
        await ready?.();
        await tmux(["paste-buffer", "-p", "-d", "-b", buffer, "-t", name]);
        await delay(100);
      } finally {
        await tmux(["delete-buffer", "-b", buffer]).catch(() => void 0);
      }
    }
    await ready?.();
    if (submit) await tmux(["send-keys", "-t", name, "Enter"]);
  };
  const close = async () => {
    if (ended) return;
    tasks.unconfirmed();
    resolveQuestion();
    ended = true;
    running = false;
    clearInterval(poll);
    await starting?.catch(() => void 0);
    await tmux(["kill-session", "-t", name]).catch(() => void 0);
    await reading;
    await clearImages();
    log("info", "session.closed", { session: options.id });
    left();
  };
  return {
    async inject(text, images = [], before = []) {
      if (ended || !running || !turn || stopping) throw new Error("Claude Code is no longer working. Your message is still queued.");
      if (submitting || answering || pending !== void 0) throw new Error("Answer Claude Code's question before sending this message.");
      submitting = true;
      let typed = false;
      const ready = async () => {
        if (ended || stopping || !turn || !await alive()) throw new Error("Claude Code is no longer working. Your message is still queued.");
        const screen = terminalScreen(await tmux(["capture-pane", "-p", "-t", name]));
        if (screen.kind !== "working") throw new Error(screen.kind === "question" ? "Answer Claude Code's question before sending this message." : "Claude Code is not ready to receive this message. Your message is still queued.");
      };
      try {
        await ready();
        const paths = await imagesIn(images);
        await ready();
        const prompt = [...before, text, ...paths.map((path) => `Image attachment: ${path}`)].join("\n\n");
        typed = true;
        await keys(prompt, ready, true, 0);
        sent("inject");
        idle = 0;
      } catch (error) {
        if (typed && !ended) {
          const screen = terminalScreen(await tmux(["capture-pane", "-p", "-t", name]).catch(() => ""));
          if (screen.kind === "working" || screen.kind === "idle") await tmux(["send-keys", "-t", name, "C-u"]).catch(() => void 0);
        }
        throw error;
      } finally {
        submitting = false;
      }
    },
    send(text, images = [], before = []) {
      if (ended) return;
      submitting = true;
      turn = true;
      emit([], [], [{ kind: "begun" }]);
      stopping = false;
      activity = false;
      failure = "";
      blocked = false;
      state.hookBlocked = void 0;
      idle = 0;
      const sending = imagesIn(images).then(async (paths) => {
        const prompt = [...before, text, ...paths.map((path) => `Image attachment: ${path}`)].join("\n\n");
        for (let attempt = 0; ; attempt += 1) {
          try {
            if (!running && starting === void 0) starting = start();
            await starting;
            await waitForPrompt();
            previousBlock = terminalScreen(await tmux(["capture-pane", "-p", "-t", name])).blocked;
            break;
          } catch (error) {
            if (attempt !== 0 || ended || stopping || !running || await alive()) throw error;
            clearInterval(poll);
            await reading;
            if (ended || stopping) throw error;
            running = false;
            trustHandled = false;
            await tmux(["kill-session", "-t", name]).catch(() => void 0);
            log("warn", "session.start.recovering", { session: options.id, reason: "pane-exited" });
            starting = start(true);
          }
        }
        emit([], [], [{ kind: "doing", what: "sending to Claude Code" }]);
        await keys(prompt, () => {
          if (ended || stopping) throw new Error("Claude Code session ended before input was sent.");
        });
        sent("send");
        emit([], [], [{ kind: "doing", what: "waiting for Claude Code" }]);
      });
      void sending.finally(() => { submitting = false; }).catch((error) => {
        emit([], [], [{ kind: "ended", how: stopping ? "stopped" : "failed", ...stopping ? {} : { text: error.message } }]);
        void close();
      });
    },
    answer(id, answer) {
      if (pending?.id !== id || answering || ended) return;
      answering = true;
      const current = pending;
      void (async () => {
        const screen = terminalScreen(await tmux(["capture-pane", "-p", "-t", name]));
        if (screen.kind !== "question" || screen.signature !== current.signature) {
          resolveQuestion();
          if (screen.kind === "question") ask(screen);
          return;
        }
        let index = screen.options.findIndex((option) => option.label === answer);
        let typed;
        if (index === -1) {
          index = screen.options.findIndex((option) => option.input || /^(?:Type something|Other\b)/i.test(option.label));
          typed = answer;
        }
        if (index === -1) {
          pending = void 0;
          ask(screen);
          return;
        }
        const key = screen.options[index].key;
        if (key !== void 0) {
          const distance = key === "Escape" ? 0 : index - screen.focus;
          if (distance !== 0) {
            await tmux(["send-keys", "-t", name, ...Array.from({ length: Math.abs(distance) }, () => distance < 0 ? "Up" : "Down")]);
            await delay(100);
          }
          if (ended || stopping) return;
          await tmux(["send-keys", "-t", name, key]);
          await delay(100);
          resolveQuestion();
          idle = 0;
          return;
        }
        const distance = index - screen.focus;
        if (distance !== 0) await tmux(["send-keys", "-t", name, ...Array.from({ length: Math.abs(distance) }, () => distance < 0 ? "Up" : "Down")]);
        if (distance !== 0) await delay(100);
        if (typed !== void 0) {
          await tmux(["send-keys", "-t", name, "C-u"]);
          await keys(string(typed), void 0, !screen.multiple);
          if (screen.multiple) {
            await tmux(["send-keys", "-t", name, "Down"]);
            await delay(100);
            await tmux(["send-keys", "-t", name, "Enter"]);
          }
        } else if (!screen.options[index].input && !/^(?:Type something|Other\b)/i.test(screen.options[index].label)) {
          await tmux(["send-keys", "-t", name, "Enter"]);
        }
        pending = void 0;
        idle = 0;
      })().catch((error) => { emit([], [], [{ kind: "ended", how: "failed", text: error.message }]); void close(); }).finally(() => { answering = false; });
    },
    stop() {
      if (ended) return;
      stopping = true;
      resolveQuestion();
      void tmux(["send-keys", "-t", name, "C-c"]).catch(() => void 0);
    },
    end: close
  };
}
const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
const HOUR = 3600000;
const PERIODS = { fiveHour: 5 * HOUR, sevenDay: 7 * 24 * HOUR };

function resetTime(line, now) {
  const match = /Resets\s+(?:([A-Za-z]{3})[a-z]*\.?\s+(\d{1,2}),?\s+(?:at\s+)?)?(\d{1,2})(?::(\d{2}))?\s*([ap]m)/i.exec(line);
  if (match === null) return void 0;
  const [, month, day, hour, minute, half] = match;
  const today = new Date(now);
  const at = new Date(today.getFullYear(), month === void 0 ? today.getMonth() : MONTHS.indexOf(month.toLowerCase()), month === void 0 ? today.getDate() : Number(day), Number(hour) % 12 + (half.toLowerCase() === "pm" ? 12 : 0), Number(minute ?? 0));
  if (month === void 0 && at.getTime() <= now) at.setDate(at.getDate() + 1);
  if (month !== void 0 && at.getTime() < now - 24 * HOUR) at.setFullYear(at.getFullYear() + 1);
  return at.getTime();
}

function usageScreen(text, now = Date.now()) {
  const lines = plain(text).split("\n").map((line) => line.trim());
  const window = (title) => {
    const at = lines.indexOf(title);
    if (at === -1) return void 0;
    const near = lines.slice(at + 1, at + 4);
    const used = near.map((line) => /(\d+(?:\.\d+)?)% used/.exec(line)).find((found) => found !== null);
    const resetsAt = near.map((line) => resetTime(line, now)).find((found) => found !== void 0);
    return used === void 0 || resetsAt === void 0 ? void 0 : { part: Number(used[1]) / 100, resetsAt };
  };
  const fiveHour = window("Current session");
  const sevenDay = window("Current week (all models)");
  if (fiveHour === void 0 && sevenDay === void 0) return void 0;
  return { ...fiveHour === void 0 ? {} : { fiveHour }, ...sevenDay === void 0 ? {} : { sevenDay } };
}

function planNow(plan, now) {
  const shown = {};
  for (const [key, window] of Object.entries(plan)) {
    let resetsAt = window.resetsAt;
    while (resetsAt <= now) resetsAt += PERIODS[key];
    shown[key] = resetsAt === window.resetsAt ? window : { part: 0, resetsAt };
  }
  return shown;
}

function usageReader(runtime, { name = "geckit-claude-usage", folder = join(tmpdir(), "geckit-claude-usage"), every = () => (15 + Math.random() * 15) * 60000, log = () => {} } = {}) {
  const { claudeCommand, OFF_PLAN, planOnly } = runtime;
  const environment = () => Object.fromEntries(Object.entries(planOnly()).filter(([key]) => !key.startsWith("GECKIT_")));
  const program = runtime.tmux ?? findTmux;
  const tmux = (args) => program().then(({ file, server }) => new Promise((resolve, reject) => {
    execFile(file, [...server, ...args], { env: environment(), windowsHide: true }, (error, stdout, stderr) => {
      if (error !== null) reject(new Error(stderr.trim() || error.message));
      else resolve(stdout.trim());
    });
  }));
  const screen = () => tmux(["capture-pane", "-p", "-J", "-t", name]);
  let plan;
  let next = 0;
  let reading;
  let messages = 0;
  let checked = -1;
  let checks = 0;
  const read = async (checkId) => {
    if (await tmux(["has-session", "-t", name]).then(() => true, () => false)) await tmux(["send-keys", "-t", name, "Escape"]);
    else {
      await mkdir(folder, { recursive: true });
      const env = environment();
      const omitted = [...OFF_PLAN, ...Object.keys(planOnly()).filter((key) => key.startsWith("GECKIT_"))];
      const launch = ["exec", "env", ...omitted.flatMap((key) => ["-u", key]), `PATH=${env.PATH ?? ""}`, ...env.CLAUDE_CONFIG_DIR === void 0 ? [] : [`CLAUDE_CONFIG_DIR=${env.CLAUDE_CONFIG_DIR}`], claudeCommand(env)].map(quote).join(" ");
      await tmux(["new-session", "-d", "-s", name, "-x", "140", "-y", "150", "-c", folder, launch]);
    }
    for (let attempt = 0; ; attempt += 1) {
      if (attempt === 300) throw new Error("Claude Code did not become ready for /usage.");
      const shown = terminalScreen(await screen());
      if (shown.trust && shown.trustFocus === 0) await tmux(["send-keys", "-t", name, "Down"]);
      else if (shown.trust && shown.trustFocus === 1) await tmux(["send-keys", "-t", name, "Enter"]);
      else if (shown.kind === "idle") break;
      await delay(shown.trust ? 700 : 100);
    }
    await tmux(["send-keys", "-l", "-t", name, "/usage"]);
    await delay(500);
    await tmux(["send-keys", "-t", name, "Enter"]);
    log("info", "usage.command.sent", { checkId, command: "/usage" });
    try {
      for (let attempt = 0; attempt < 200; attempt += 1) {
        await delay(100);
        if (!/% used/.test(await screen())) continue;
        await delay(1000);
        return usageScreen(await screen());
      }
      return void 0;
    } finally {
      await tmux(["send-keys", "-t", name, "Escape"]).catch(() => void 0);
    }
  };
  return {
    async plan() {
      const now = Date.now();
      const messagesSinceCheck = messages - Math.max(0, checked);
      const reason = reading !== void 0 ? "in-flight" : messages === checked ? "no-new-messages" : now < next ? "cooldown" : void 0;
      if (reason !== void 0) log("debug", "usage.check.skipped", { reason, messagesSinceCheck, nextCheckAt: next });
      else {
        const checkId = ++checks;
        const began = now;
        checked = messages;
        log("info", "usage.check.started", { checkId, messagesSinceCheck });
        let outcome = "unreadable";
        reading = read(checkId).then((found) => {
          if (found !== void 0) { plan = found; outcome = "completed"; }
        }, (error) => {
          outcome = "failed";
          log("warn", "usage.check.error", { checkId, errorKind: error?.name ?? "Error" });
        }).finally(() => {
          next = Date.now() + every();
          log(outcome === "completed" ? "info" : "warn", outcome === "completed" ? "usage.check.completed" : "usage.check.failed", { checkId, outcome, durationMs: Date.now() - began, nextCheckAt: next });
          reading = void 0;
        });
      }
      await reading;
      return plan === void 0 ? void 0 : planNow(plan, Date.now());
    },
    sent(delivery = "send") {
      messages += 1;
      log("info", "message.sent", { delivery, messagesSinceCheck: messages - Math.max(0, checked) });
    },
    heard(said) {
      plan = { ...plan, ...said };
    },
    dispose: () => tmux(["kill-session", "-t", name]).catch(() => void 0)
  };
}

async function create(context = {}) {
  const log = (level, event, fields) => { try { context.log?.write(level, event, fields); } catch {} };
  log("info", "provider.created");
  const refresh = async () => {
    const found = await qwenConnection();
    claude.setQwenEnv(found.apiKey === void 0 ? void 0 : qwenEnv(found));
    return found;
  };
  const found = await refresh().catch(() => void 0);
  // Written at load so "Copy terminal command" (the manifest's resumeCommand) can resume through
  // it even for conversations this provider has not started since GeckIt opened.
  if (found?.apiKey !== void 0) await writeSettings(found, join(claude.planOnly().CLAUDE_CONFIG_DIR ?? join(homedir(), ".claude"), "GECKIT.md")).catch(() => void 0);
  if (process.platform === "darwin" || process.platform === "linux") void findTmux().then(({ server }) => log("info", "tmux.found", { bundled: server.length > 0 }), (error) => log("warn", "tmux.missing", { error: error.message }));
  const discovery = backgroundDiscovery(claude.planOnly());
  // Token Plan quotas come from the official Bailian CLI when it is installed and logged in;
  // without it limits stay context-only. Gated like the upstream usage reader: an initial
  // check, then after a sent message and a randomized 15-30 min cooldown.
  const quota = quotaReader({ connection: qwenConnection, log });
  // Only sessions this provider created, forked or launched; ~/.claude holds every Claude Code transcript.
  const owned = ownedSessions();
  const mine = async (rows) => {
    const ids = await owned.ids();
    return rows.filter((row) => ids.has(native(row.id)));
  };
  let browser;
  const runtime = { ...claude, launchSettings: async (_options, env) => {
    const found = await refresh();
    if (found.apiKey === void 0) throw new Error(KEY_MISSING);
    const path = await writeSettings(found, join(env.CLAUDE_CONFIG_DIR ?? join(homedir(), ".claude"), "GECKIT.md"));
    return path;
  } };
  return {
    id: FAMILY, family: FAMILY,
    name: "Claude Qwen (tmux)", shortName: "Qwen", icon: "terminal", browser: "claude",
    loginCommand: 'security add-generic-password -U -s qwen-token-plan -a "$USER" -w', planName: "", localOnly: true,
    available: true, subscriptionOnly: false, images: true, remoteControl: false, nativeGoals: false, idleMs: 3600000, waitForExit: true,
    instructions: "own", setInstructions: async (_enabled, _names, given) => { browser = given; },
    account: async () => {
      const found = await refresh();
      const program = await claude.claudeProgram().catch(() => void 0);
      return { here: program !== void 0, signedIn: found.apiKey !== void 0, ...found.apiKey === void 0 ? {} : { key: true }, provider: FAMILY };
    },
    program: () => claude.claudeProgram(),
    models: async () => qwenModels(await refresh()),
    limits: async (models) => {
      const found = await refresh();
      return { windows: new Map(models.map((model) => [model, found.contextTokens])), ...await quota.plan() };
    },
    list: async (roots, include) => {
      const rows = [];
      const paths = new Set();
      const ids = await owned.ids();
      const wanted = (id) => ids.has(id) && (include === undefined || include(id));
      for (const root of roots) {
        for (const { below, ...row } of await claude.listClaude(root, wanted).catch(() => [])) {
          const folder = below ?? root;
          const path = await claude.claudeFile(folder, row.id);
          if (path !== undefined) paths.add(path);
          const tasks = include === undefined && path !== undefined ? await discovery.read(folder, row.id, path).catch(() => []) : [];
          rows.push({ ...row, id: mirror(row.id), root: folder, ...(below === undefined ? {} : { project: root }), ...(tasks.length === 0 ? {} : { tasks }) });
        }
      }
      discovery.retain(paths);
      return rows;
    },
    listBackgroundTasks: async (rows) => (await Promise.all(rows.map(async ({ root, id }) => {
      const thread = native(id);
      const path = await claude.claudeFile(root, thread);
      if (path === undefined) return { id, tasks: [] };
      try {
        return { id, tasks: await discovery.read(root, thread, path) };
      } catch {
        return undefined;
      }
    }))).filter((row) => row !== undefined),
    search: async (roots, asked) => (await mine(await claude.searchClaude(roots, asked))).map((row) => ({ ...row, id: mirror(row.id) })),
    hidden: async (from, to, include) => {
      const ids = await owned.ids();
      return (await claude.everyClaude(from, to, (id) => ids.has(id) && include(mirror(id)))).map((row) => ({ ...row, id: mirror(row.id) }));
    },
    create: async () => {
      const id = randomUUID();
      await owned.add(id);
      return mirror(id);
    },
    fork: async (root, id, at) => {
      const thread = native(id);
      const point = await claude.forkPoint(root, thread, at).catch(() => void 0);
      const items = (await claude.readClaudeSession(root, thread).catch(() => void 0))?.items ?? [];
      const upTo = items.findLastIndex((item) => "at" in item && item.at !== void 0 && item.at <= at);
      const forked = randomUUID();
      await owned.add(forked);
      return { id: mirror(forked), fork: { from: mirror(thread), ...point === void 0 ? {} : { at: point } }, begun: false, items: items.slice(0, upTo + 1) };
    },
    has: async (root, id) => await claude.claudeFile(root, native(id)) !== void 0,
    recent: (root, id, count) => claude.readRecentClaudeSession(root, native(id), count),
    read: (root, id) => claude.readClaudeSession(root, native(id)),
    links: (root, id) => claude.readLinks(root, native(id)),
    goal: (root, id) => claude.readGoal(root, native(id)),
    setGoal: async () => void 0,
    clearGoal: async () => void 0,
    rename: async () => {},
    remote: async () => { throw new Error("Claude Qwen (tmux) does not support remote control."); },
    mcp: (root, change) => claude.readMcp(root, change),
    browsers: async (root, pick) => root === void 0 ? void 0 : claude.readBrowsers(root, pick),
    correct: async () => ({ ok: false, error: "Claude Qwen correction is not available." }),
    delete: (root, id) => claude.deleteClaude(root, native(id)),
    // The settings file stays: on a plugin reload the old instance is disposed after the new one
    // has written it, and the terminal resume command needs it while GeckIt is closed.
    dispose: () => { log("info", "provider.disposed"); claude.setQwenEnv(void 0); },
    hold: (options, hear, left) => (void owned.add(native(options.id)), holdTmux(runtime, { ...options, id: native(options.id), ...(options.fork === void 0 ? {} : { fork: { ...options.fork, from: native(options.fork.from) } }), ...(browser === void 0 ? {} : { browser }) }, (heard) => {
      for (const signal of heard.signals) if (signal.kind === "started" && typeof signal.session === "string") void owned.add(native(signal.session));
      hear({ ...heard, signals: heard.signals.map((signal) => signal.kind === "started" ? { ...signal, session: mirror(signal.session) } : signal) });
    }, left, () => quota.sent(), log))
  };
}
export { create, holdTmux, locateTmux, planNow, questionText, terminalArgs, terminalMode, terminalScreen, usageReader, usageScreen };
