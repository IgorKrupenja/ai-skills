#!/usr/bin/env bun
/**
 * Copy the user's claude.ai memory into Claude Code.
 *
 * claude.ai keeps what it remembers from the user's chats as Markdown files (Settings > Your
 * Claude > Claude's memory), which Claude Code can't read. This reads them through the API that
 * settings page uses, in a background tab of the skills-kit browser (skills-kit's tab.ts), where
 * the user is signed in to claude.ai, and mirrors them into ~/.claude/claude-ai-memory/: changed
 * files are rewritten, and files deleted on claude.ai are deleted here too. It also writes
 * ~/.claude/rules/claude-ai-memory.md, which Claude Code loads in every session: the files about
 * the user themselves (claude.ai's "You" category) in full, and an index of the others with their
 * descriptions, so a session reads one only when it bears on the task.
 *
 * A launchd agent runs this daily at 17:30, or on wake if the Mac slept through that time. When
 * the skills-kit browser isn't open, a run opens it in the background and closes it at the end.
 * The agent's runs show a macOS notification when they fail, since nobody reads its log.
 *
 *     bun sync.ts              # sync now
 *     bun sync.ts --dry-run    # print the rules file, write nothing
 *     bun sync.ts --install    # install or update the daily launchd agent, which runs this copy
 *     bun sync.ts --uninstall  # unload and remove the agent
 */

import { parseArgs } from "node:util";
import type { Page } from "playwright-core";
import { SESSION } from "skills-kit/browser";

const KIT = `${import.meta.dir}/../node_modules/skills-kit/src`;
const HOME = Bun.env.HOME ?? "";
/** The copy of the memory files. The sync owns this folder: it deletes what claude.ai no longer has. */
const DIR = `${HOME}/.claude/claude-ai-memory`;
const RULES = `${HOME}/.claude/rules/claude-ai-memory.md`;
/** The page the tab opens: any claude.ai page lets it call the API, and this one is light. */
const PAGE = "https://claude.ai/api/organizations";
const LABEL = "com.igorkrupenja.ai-skills.claude-memory";
const AGENT = `${HOME}/Library/LaunchAgents/${LABEL}.plist`;
const LOG = `${HOME}/Library/Logs/claude-memory.log`;

const { values: opts } = parseArgs({
  args: Bun.argv.slice(2),
  options: {
    "dry-run": { type: "boolean" },
    install: { type: "boolean" },
    uninstall: { type: "boolean" },
    notify: { type: "boolean" }, // the launchd agent's runs
  },
});

/** A memory file: its path on claude.ai, how claude.ai's settings list it, and its Markdown. */
type Memory = { path: string; category: string; group: string; name: string; description: string; content: string };
/** What readMemories returns: the memory files, or the API call that failed and its HTTP status. */
type Read = { memories?: Memory[]; failed?: string; status?: number };

function log(message: string): void {
  console.log(`[${new Date().toLocaleString("sv-SE").slice(0, 16)}] ${message}`);
}

/** Say why the run failed: in the log, and in a macOS notification for the agent's runs. */
function fail(message: string): never {
  log(`failed: ${message}`);
  if (opts.notify) {
    const text = JSON.stringify(message.slice(0, 200));
    Bun.spawnSync(["osascript", "-e", `display notification ${text} with title "claude-memory sync failed"`]);
  }
  process.exit(1);
}

/** Run one of skills-kit's scripts (browser.ts, tab.ts) on the skills-kit browser. */
const kit = (script: string, args: string[], stdin = "") =>
  Bun.$`${process.execPath} ${KIT}/${script} ${args} < ${new Response(stdin)}`.quiet().nothrow();

async function browserOpen(): Promise<boolean> {
  const listed = await kit("browser.ts", ["list", "--json"]);
  try {
    const { browsers } = JSON.parse(listed.stdout.toString()) as { browsers: { name: string; status: string }[] };
    return browsers.some(b => b.name === SESSION && b.status === "open");
  } catch {
    return false;
  }
}

/**
 * Runs in the tab, sent as source text, so it must stay self-contained: every memory file of the
 * user's claude.ai organization, the one claude.ai last had open when the account has several.
 */
async function readMemories(p: Page): Promise<Read> {
  const active = (await p.context().cookies("https://claude.ai")).find(c => c.name === "lastActiveOrg")?.value;
  return p.evaluate(async active => {
    const api = async (path: string, body?: object) => {
      const init = body ? { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) } : {};
      const r = await fetch(`/api${path}`, init);
      return { status: r.status, json: r.ok ? ((await r.json()) as unknown) : null };
    };
    const orgs = await api("/organizations");
    if (!orgs.json) return { failed: "GET /api/organizations", status: orgs.status };
    const chats = (orgs.json as { uuid: string; capabilities?: string[] }[]).filter(o => o.capabilities?.includes("chat"));
    const org = (chats.find(o => o.uuid === active) ?? chats[0])?.uuid;
    if (!org) return { failed: "finding a claude.ai organization with chats" };
    const list = await api(`/organizations/${org}/melange/list`, {});
    if (!list.json) return { failed: "listing the memory files", status: list.status };
    type Listed = { path: string; category_id: string; display_name: string; display_path_segments: string[]; description: string };
    const memories = [];
    for (const f of (list.json as { data: Listed[] }).data) {
      const read = await api(`/organizations/${org}/melange/read`, { path: f.path });
      if (!read.json) return { failed: `reading ${f.path}`, status: read.status };
      memories.push({
        path: f.path,
        category: f.category_id,
        group: f.display_path_segments.slice(0, -1).join(" / "),
        name: f.display_name,
        description: f.description,
        content: (read.json as { content: string }).content,
      });
    }
    return { memories };
  }, active);
}

/** The memory files, read in a tab opened for this call only. Throws when they can't be read. */
async function readMemory(): Promise<Memory[]> {
  const tag = `claude-memory-${Math.random().toString(36).slice(2, 8)}`;
  const opened = await kit("tab.ts", ["open", tag, PAGE]);
  if (opened.exitCode !== 0) throw new Error(`couldn't open claude.ai in the ${SESSION} browser: ${opened.stderr.toString().trim()}`);
  try {
    const ran = await kit("tab.ts", ["run", tag], readMemories.toString());
    if (ran.exitCode !== 0) throw new Error(`reading the memory failed: ${ran.stderr.toString().trim()}`);
    const read = JSON.parse(ran.stdout.toString()) as Read;
    if (read.status === 401 || read.status === 403) {
      throw new Error(`claude.ai refused ${read.failed} (HTTP ${read.status}): sign in to claude.ai in the ${SESSION} browser window, then sync again`);
    }
    if (!read.memories) throw new Error(`${read.failed} failed${read.status ? ` (HTTP ${read.status})` : ""}`);
    return read.memories;
  } finally {
    await kit("tab.ts", ["close", tag]);
  }
}

/** A path from claude.ai that stays inside DIR: like /topics/career.md, with no . or .. parts. */
const safePath = (path: string) => /^(\/[\w. -]+)+\.md$/.test(path) && !path.split("/").some(s => s === "." || s === "..");
const body = (m: Memory) => m.content.replace(/^---\n[\s\S]*?\n---\n/, "").trim();

/** The rules file: the files about the user in full, then an index of the others. */
function render(memories: Memory[]): string {
  const about = memories.filter(m => m.category === "you");
  const groups = Map.groupBy(memories.filter(m => m.category !== "you"), m => m.group || "Other");
  const index = [...groups].map(([group, files]) =>
    [`### ${group}`, "", ...files.map(m => `- ${m.name} (\`${m.path.slice(1)}\`): ${m.description}`)].join("\n"));
  return `# Memory from claude.ai

What Claude on claude.ai remembers about the user from their chats there. The claude-memory skill
in ai-skills copies it here daily at 17:30, so change it on claude.ai: each sync overwrites it.

## About the user

${about.map(m => `### ${m.name}\n\n${body(m)}`).join("\n\n")}

## More memory files

Each file is in \`${DIR}/\`. Read the ones that bear on the task.

${index.join("\n\n")}
`;
}

/** Write the files that changed or are new, and delete the ones claude.ai no longer has. */
async function mirror(memories: Memory[]): Promise<{ written: number; removed: number }> {
  let written = 0;
  for (const m of memories) {
    const path = `${DIR}${m.path}`;
    const file = Bun.file(path);
    if ((await file.exists()) && (await file.text()) === m.content) continue;
    await Bun.write(path, m.content);
    written++;
  }
  const keep = new Set(memories.map(m => m.path.slice(1)));
  const present = await Array.fromAsync(new Bun.Glob("**/*.md").scan({ cwd: DIR })).catch(() => [] as string[]);
  const stale = present.filter(rel => !keep.has(rel));
  await Promise.all(stale.map(rel => Bun.file(`${DIR}/${rel}`).delete()));
  return { written, removed: stale.length };
}

async function sync(): Promise<void> {
  const started = !(await browserOpen());
  if (started) {
    const opened = await kit("browser.ts", ["open", "--headed"]);
    if (opened.exitCode !== 0) fail(`couldn't open the ${SESSION} browser: ${opened.stderr.toString().trim()}`);
  }
  let memories: Memory[];
  try {
    memories = await readMemory();
  } catch (e) {
    if (started) await kit("browser.ts", ["close"]);
    fail(e instanceof Error ? e.message : String(e));
  }
  if (started) await kit("browser.ts", ["close"]);

  // An empty list is likelier a hiccup than a memory the user wiped, so keep the copy
  if (!memories.length) fail("claude.ai listed no memory files, so the copy stays as it was");
  const odd = memories.find(m => !safePath(m.path));
  if (odd) fail(`claude.ai gave a memory file an unexpected path, ${JSON.stringify(odd.path)}, so nothing was written`);
  memories.sort((a, b) => a.path.localeCompare(b.path));
  const rules = render(memories);
  if (opts["dry-run"]) {
    console.log(rules);
    return;
  }

  const { written, removed } = await mirror(memories);
  const file = Bun.file(RULES);
  const rulesChanged = !(await file.exists()) || (await file.text()) !== rules;
  if (rulesChanged) await Bun.write(RULES, rules);
  log(written || removed || rulesChanged
    ? `memory updated: ${written} files written, ${removed} removed, ${memories.length} in all`
    : `memory unchanged: ${memories.length} files`);
}

const sh = (s: string) => `'${s.replaceAll("'", `'\\''`)}'`;
const xml = (s: string) => s.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");

/** The agent: run this copy of sync.ts daily at 17:30, or on wake if the Mac was asleep then. */
function plist(): string {
  // bash runs the command, as in the dotfiles repo's agents: macOS repeats its "can run in the
  // background" notification whenever an agent's unsigned program changes, and never for
  // Apple-signed bash. The working folder gets tab.ts's .playwright-cli/ folder. The agent keeps the
  // PLAYWRIGHT_CLI_SESSION the install ran with, so its runs use the same browser as the install.
  const session = Bun.env.PLAYWRIGHT_CLI_SESSION;
  const environment = session
    ? `	<key>EnvironmentVariables</key>
	<dict>
		<key>PLAYWRIGHT_CLI_SESSION</key>
		<string>${xml(session)}</string>
	</dict>
`
    : "";
  const command = `exec ${sh(process.execPath)} ${sh(import.meta.path)} --notify >> ${sh(LOG)} 2>&1`;
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<!-- Written by ${xml(import.meta.path)} --install, which also updates it. -->
<plist version="1.0">
<dict>
	<key>Label</key>
	<string>${LABEL}</string>
	<key>ProgramArguments</key>
	<array>
		<string>/bin/bash</string>
		<string>-c</string>
		<string>${xml(command)}</string>
	</array>
	<key>WorkingDirectory</key>
	<string>${xml(import.meta.dir)}</string>
${environment}	<key>StartCalendarInterval</key>
	<dict>
		<key>Hour</key>
		<integer>17</integer>
		<key>Minute</key>
		<integer>30</integer>
	</dict>
</dict>
</plist>
`;
}

const domain = () => `gui/${process.getuid?.() ?? ""}`;

async function install(): Promise<void> {
  // A worktree goes away, and the agent's copy of sync.ts with it
  const dirs = await Bun.$`git -C ${import.meta.dir} rev-parse --path-format=absolute --git-dir --git-common-dir`.quiet().nothrow();
  const [gitDir, commonDir] = dirs.stdout.toString().trim().split("\n");
  if (gitDir !== commonDir) fail(`${import.meta.dir} is in a git worktree: install from the checkout Claude Code loads skills from`);
  await Bun.write(AGENT, plist());
  await Bun.$`launchctl bootout ${domain()} ${AGENT}`.quiet().nothrow(); // bootstrap fails for a loaded agent
  const loaded = await Bun.$`launchctl bootstrap ${domain()} ${AGENT}`.quiet().nothrow();
  if (loaded.exitCode !== 0) fail(`launchctl bootstrap failed: ${loaded.stderr.toString().trim()}`);
  log(`installed ${AGENT}: runs ${import.meta.path} daily at 17:30, logging to ${LOG}`);
}

async function uninstall(): Promise<void> {
  await Bun.$`launchctl bootout ${domain()} ${AGENT}`.quiet().nothrow();
  await Bun.file(AGENT).delete().catch(() => {}); // throws when the agent isn't installed
  log(`removed ${AGENT}`);
}

if (opts.install) await install();
else if (opts.uninstall) await uninstall();
else await sync();
