// Which Claude sessions belong to this provider.
// Claude Qwen shares ~/.claude/projects with the plain Claude providers, so the transcripts
// alone do not tell whose a session is. Without this registry every Claude Code transcript
// in a registered project showed up as a Qwen conversation. The registry lists the native
// session IDs this provider created, forked or launched; list, search and hidden return
// only those.
import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

function sessionsFile() {
  const xdg = typeof process.env.XDG_CONFIG_HOME === "string" ? process.env.XDG_CONFIG_HOME : "";
  return join(xdg === "" ? join(homedir(), ".config") : xdg, "geckit-claude-qwen", "sessions.json");
}

function ownedSessions(path = sessionsFile()) {
  let loaded;
  let writing = Promise.resolve();
  const load = () => loaded ??= readFile(path, "utf8").then((text) => {
    const ids = JSON.parse(text)?.ids;
    return new Set(Array.isArray(ids) ? ids.filter((id) => typeof id === "string" && id !== "") : []);
  }).catch(() => new Set());
  const save = (ids) => writing = writing.then(async () => {
    await mkdir(dirname(path), { recursive: true });
    const temporary = `${path}.${randomUUID()}.tmp`;
    await writeFile(temporary, `${JSON.stringify({ ids: [...ids] }, null, 1)}\n`);
    await rename(temporary, path);
  }).catch(() => void 0);
  return {
    // A fresh Set read once per provider; later adds keep it current.
    ids: load,
    has: async (id) => (await load()).has(id),
    add: async (id) => {
      const ids = await load();
      if (typeof id !== "string" || id === "" || ids.has(id)) return;
      ids.add(id);
      await save(ids);
    },
    flushed: () => writing
  };
}

export { ownedSessions, sessionsFile };
