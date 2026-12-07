#!/usr/bin/env bun
/**
 * Keep a history of the LinkedIn skills' runs: the user's connection count before each run and the
 * invites the run sent.
 *
 * linkedin-connect and linkedin-grow run this before they send any invite. It reads the count off
 * LinkedIn's connections page in a background tab of the skills-kit browser (skills-kit's tab.ts),
 * prints it with the change since the previous count, and appends a line to connections.ndjson
 * next to this script: the time, the skill about to run and the count. It also prints how many
 * invites the skills sent this week and how many the run may still send, as the two send at most
 * WEEKLY_CAP a week together. When the run ends, they run it again with --sent, which adds the
 * invites the run sent to that line. The file holds only counts, so it's committed, and every
 * machine shares the history.
 *
 *     bun connections.ts linkedin-connect            # count, print, and append to connections.ndjson
 *     bun connections.ts linkedin-connect --sent 92  # after the run: save the invites it sent
 *     bun connections.ts linkedin-connect --dry-run  # either of the above, without writing
 */

import { appendFile } from "node:fs/promises"; // Bun.write can't append
import { parseArgs } from "node:util";
import type { Page } from "playwright-core";
import { SESSION } from "skills-kit/browser";

const HISTORY = `${import.meta.dir}/connections.ndjson`;
const TAB = `${import.meta.dir}/../node_modules/skills-kit/src/tab.ts`;
const PAGE = "https://www.linkedin.com/mynetwork/invite-connect/connections/";
const SKILLS = ["linkedin-connect", "linkedin-grow"];
/** How long after its count --sent still takes a line for the run that just ended. */
const RUN_HOURS = 12;
/**
 * The most invites the skills send in a week (from Monday), both together: LinkedIn's weekly limit
 * was about 200 in November 2026, and the user sends a few invites by hand.
 */
const WEEKLY_CAP = 190;

/**
 * A line of connections.ndjson, one run. `connections` is the count before the run, missing only
 * when it couldn't be read. `sent` is the invites the run sent, missing until --sent saves it.
 */
type Entry = { ts: string; skill: string; connections?: number; sent?: number };
/** What readLine returns. */
type Read = { line: string | null; url: string };

function die(message: string): never {
  console.error(message);
  process.exit(1);
}

/**
 * Runs in the tab, sent as source text, so it must stay self-contained: the page's
 * "1,481 connections" line, which takes a few seconds to render, or null after 20 s.
 */
async function readLine(p: Page): Promise<Read> {
  for (let i = 0; i < 20; i++) {
    const text = await p.locator("body").innerText().catch(() => "");
    const line = text.split("\n").map(l => l.trim()).find(l => /^\d[\d,.\s]*connections?$/i.test(l));
    if (line) return { line, url: p.url() };
    await p.waitForTimeout(1000);
  }
  return { line: null, url: p.url() };
}

/** The connection count, read in a tab opened for this call only. Throws when it can't be read. */
async function readCount(): Promise<number> {
  const tag = `li-count-${Math.random().toString(36).slice(2, 8)}`;
  const opened = await Bun.$`${process.execPath} ${TAB} open ${tag} ${PAGE}`.quiet().nothrow();
  if (opened.exitCode !== 0) throw new Error(`couldn't open LinkedIn in the ${SESSION} browser: ${opened.stderr.toString().trim()}`);
  try {
    const ran = await Bun.$`${process.execPath} ${TAB} run ${tag} < ${new Response(readLine.toString())}`.quiet().nothrow();
    if (ran.exitCode !== 0) throw new Error(`reading the connections page failed: ${ran.stderr.toString().trim()}`);
    const { line, url } = JSON.parse(ran.stdout.toString()) as Read;
    if (line) return Number(line.replace(/\D/g, ""));
    throw new Error(/login|authwall|checkpoint|signup/.test(url)
      ? `LinkedIn asks to sign in (${url}): have the user sign in to LinkedIn in the ${SESSION} browser window, then run this again.`
      : `no "<number> connections" line on ${url}: LinkedIn may have changed the page.`);
  } finally {
    await Bun.$`${process.execPath} ${TAB} close ${tag}`.quiet().nothrow();
  }
}

/** connections.ndjson's lines, in file order, which a merge can leave out of time order. */
async function history(): Promise<string[]> {
  const file = Bun.file(HISTORY);
  if (!(await file.exists())) return [];
  return (await file.text()).split("\n").filter(l => l.trim());
}

/** The index of the latest entry by time that passes `keep`, or -1 when none does. */
function latest(entries: Entry[], keep: (e: Entry) => boolean): number {
  let found = -1;
  let ts = "";
  for (const [i, e] of entries.entries()) {
    if (keep(e) && e.ts >= ts) {
      found = i;
      ts = e.ts;
    }
  }
  return found;
}

/** Monday 00:00 local time of the week `now` falls in. */
function weekStart(now: Date): Date {
  const day = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  day.setDate(day.getDate() - ((day.getDay() + 6) % 7)); // getDay() is 0 on Sunday
  return day;
}

/** Origin's history, so runs pushed from another machine count too. Empty when it can't be read. */
async function upstream(): Promise<Entry[]> {
  const dir = import.meta.dir;
  await Bun.$`git -C ${dir} fetch -q`.quiet().nothrow();
  const shown = await Bun.$`git -C ${dir} show ${"@{upstream}:linkedin-connect/connections.ndjson"}`.quiet().nothrow();
  if (shown.exitCode !== 0) return [];
  return shown.stdout.toString().split("\n").filter(l => l.trim()).map(l => JSON.parse(l) as Entry);
}

/** The invites both skills sent since Monday, by this checkout's history and origin's. */
async function sentThisWeek(entries: Entry[]): Promise<number> {
  const runs = new Map<string, Entry>();
  // The same run can be in both, and only one may have its `sent` yet
  for (const e of [...entries, ...(await upstream())]) {
    if (runs.get(e.ts)?.sent === undefined) runs.set(e.ts, e);
  }
  const start = weekStart(new Date()).getTime();
  let sent = 0;
  for (const e of runs.values()) if (Date.parse(e.ts) >= start) sent += e.sent ?? 0;
  return sent;
}

const fmt = (n: number) => n.toLocaleString("en-US");
/** An ISO timestamp as local date and time, like 2026-11-17 19:30. */
const when = (ts: string) => new Date(ts).toLocaleString("sv-SE").slice(0, 16);

/** The line for the user: the count and the change since the previous count. */
function report(connections: number, before: Entry | undefined): string {
  const head = `${fmt(connections)} connections`;
  if (before?.connections === undefined) return `${head} (the first count in the history)`;
  const diff = connections - before.connections;
  const change = diff === 0 ? "no change" : `${diff > 0 ? "+" : "-"}${fmt(Math.abs(diff))}`;
  const sent = before.sent === undefined ? "" : `, which sent ${fmt(before.sent)}`;
  return `${head}, ${change} since ${when(before.ts)} (before ${before.skill}${sent})`;
}

/** Before a run: count the connections, append the count, and print the start report. */
async function saveCount(skill: string, entries: Entry[], dry: boolean) {
  let connections: number;
  try {
    connections = await readCount();
  } catch (e) {
    die(e instanceof Error ? e.message : String(e));
  }
  const before = entries[latest(entries, e => e.connections !== undefined)];
  const entry: Entry = { ts: new Date().toISOString(), skill, connections };
  if (!dry) await appendFile(HISTORY, `${JSON.stringify(entry)}\n`);
  console.log(report(connections, before) + (dry ? " (dry run, not saved)" : ""));
  const week = await sentThisWeek(entries);
  const left = Math.max(0, WEEKLY_CAP - week);
  console.log(`${fmt(week)} invites sent this week since Monday, so this run may send ${fmt(left)} of the ${WEEKLY_CAP} a week`);
}

/** After a run: add the invites it sent to the line its count started. */
async function saveSent(skill: string, arg: string, lines: string[], entries: Entry[], dry: boolean) {
  if (!/^\d+$/.test(arg)) die(`--sent takes the number of invites the run sent, not "${arg}"`);
  const sent = Number(arg);
  const note = dry ? " (dry run, not saved)" : "";
  const i = latest(entries, e => e.skill === skill);
  const run = entries[i];
  if (run && run.sent === undefined && Date.now() - Date.parse(run.ts) < RUN_HOURS * 3_600_000) {
    lines[i] = JSON.stringify({ ...run, sent });
    if (!dry) await Bun.write(HISTORY, `${lines.join("\n")}\n`);
    console.log(`Saved ${fmt(sent)} invites sent to the ${skill} run of ${when(run.ts)}${note}`);
    return;
  }
  // The count failed at the start of this run, so its invites get a line of their own
  const entry: Entry = { ts: new Date().toISOString(), skill, sent };
  if (!dry) await appendFile(HISTORY, `${JSON.stringify(entry)}\n`);
  console.log(`Saved ${fmt(sent)} invites sent on a line of their own, as this ${skill} run has no count${note}`);
}

const { values, positionals } = parseArgs({
  args: Bun.argv.slice(2),
  options: { sent: { type: "string" }, "dry-run": { type: "boolean" } },
  allowPositionals: true,
});
const name = positionals[0];
if (!name || !SKILLS.includes(name)) die(`usage: bun connections.ts <${SKILLS.join(" | ")}> [--sent <invites>] [--dry-run]`);
const dry = values["dry-run"] ?? false;
const lines = await history();
const entries = lines.map(l => JSON.parse(l) as Entry);
if (values.sent === undefined) await saveCount(name, entries, dry);
else await saveSent(name, values.sent, lines, entries, dry);
