#!/usr/bin/env bun
/**
 * Draws the blocking relations between Linear tickets as an HTML page to publish as a claude.ai
 * artifact: a Mermaid graph of the open tickets assigned to you in one project milestone (with --team,
 * everyone's outside the backlog, each labelled with its owner), plus the tickets that block them, and a
 * table of the same tickets with their links.
 *
 *     bun graph.ts list
 *     bun graph.ts add <preset> --project <project id> --milestone <name prefix> --title <page title> [--team]
 *     bun graph.ts render <preset> [--out <file.html>]
 *     bun graph.ts set-url <preset> <artifact url>
 *
 * Presets live in state.json beside this file (git-ignored). LINEAR_API_KEY comes from the
 * environment, else from ~/.claude/.env.
 */

import { parseArgs } from "node:util";

const HERE = import.meta.dir;
const STATE_FILE = `${HERE}/state.json`;
const API = "https://api.linear.app/graphql";

const USAGE = `usage:
  bun graph.ts list
  bun graph.ts add <preset> --project <project id> --milestone <name prefix> --title <page title> [--team]
  bun graph.ts render <preset> [--out <file.html>]
  bun graph.ts set-url <preset> <artifact url>`;

interface Preset {
  projectId: string;
  milestonePrefix: string;
  title: string;
  team?: boolean;
  artifactUrl?: string;
}

interface State {
  presets: Record<string, Preset>;
}

interface Ticket {
  identifier: string;
  title: string;
  url: string;
  state: { name: string; type: string };
  assignee: { isMe: boolean; name: string } | null;
}

type Status = "progress" | "waiting" | "todo";

interface OwnerColor {
  fill: string;
  stroke: string;
  text: string;
}

const OWNER_COLORS: readonly OwnerColor[] = [
  { fill: "#E1F5EE", stroke: "#0F6E56", text: "#04342C" },
  { fill: "#EEEDFE", stroke: "#534AB7", text: "#26215C" },
  { fill: "#FAECE7", stroke: "#993C1D", text: "#4A1B0C" },
  { fill: "#E6F1FB", stroke: "#185FA5", text: "#042C53" },
  { fill: "#FBEAF0", stroke: "#993556", text: "#4B1528" },
  { fill: "#FAEEDA", stroke: "#854F0B", text: "#412402" },
  { fill: "#EAF3DE", stroke: "#3B6D11", text: "#173404" },
];

const UNASSIGNED = "Unassigned";
const UNASSIGNED_COLOR: OwnerColor = { fill: "#F1EFE8", stroke: "#5F5E5A", text: "#2C2C2A" };

const STATUS_LABEL: Record<Status, string> = {
  progress: "In progress",
  waiting: "Blocked",
  todo: "To do",
};

const TICKET_FIELDS = "identifier title url state { name type } assignee { isMe name }";

async function readState(): Promise<State> {
  const file = Bun.file(STATE_FILE);
  return (await file.exists()) ? ((await file.json()) as State) : { presets: {} };
}

async function writeState(state: State): Promise<void> {
  await Bun.write(STATE_FILE, `${JSON.stringify(state, null, 2)}\n`);
}

async function apiKey(): Promise<string> {
  if (Bun.env.LINEAR_API_KEY) return Bun.env.LINEAR_API_KEY;
  const file = Bun.file(`${Bun.env.HOME}/.claude/.env`);
  if (await file.exists()) {
    for (const line of (await file.text()).split("\n")) {
      const match = /^\s*(?:export\s+)?LINEAR_API_KEY\s*=\s*["']?([^"'\s]+)/.exec(line);
      if (match?.[1]) return match[1];
    }
  }
  throw new Error("LINEAR_API_KEY is not set, and ~/.claude/.env has none");
}

async function gql<T>(key: string, query: string, variables: Record<string, unknown>): Promise<T> {
  const response = await fetch(API, {
    method: "POST",
    headers: { Authorization: key, "Content-Type": "application/json" },
    body: JSON.stringify({ query, variables }),
  });
  const body = (await response.json()) as { data?: T; errors?: unknown };
  if (!response.ok || body.errors || !body.data) {
    throw new Error(`Linear answered ${response.status}: ${JSON.stringify(body.errors ?? body)}`);
  }
  return body.data;
}

const isDone = (ticket: Ticket) => ticket.state.type === "completed" || ticket.state.type === "canceled";

function statusOf(ticket: Ticket): Status {
  if (ticket.state.name === "Blocked") return "waiting";
  return ticket.state.type === "started" ? "progress" : "todo";
}

const isMine = (ticket: Ticket) => ticket.assignee?.isMe === true;

async function loadGraph(key: string, preset: Preset) {
  type IssuesPage = {
    viewer: { name: string };
    project: {
      name: string;
      issues: {
        nodes: (Ticket & { projectMilestone: { name: string } | null })[];
        pageInfo: { hasNextPage: boolean; endCursor: string | null };
      };
    };
  };
  const included = new Map<string, Ticket>();
  const assigneeFilter = preset.team ? "" : "assignee: { isMe: { eq: true } }, ";
  let after: string | null = null;
  let projectName: string | undefined;
  let viewerName: string | undefined;
  do {
    const page: IssuesPage = await gql<IssuesPage>(
      key,
      `query($id: String!, $after: String) { viewer { name } project(id: $id) { name issues(first: 100, after: $after, filter: { ${assigneeFilter}state: { type: { nin: ["completed", "canceled"] } } }) { nodes { ${TICKET_FIELDS} projectMilestone { name } } pageInfo { hasNextPage endCursor } } } }`,
      { id: preset.projectId, after },
    );
    projectName = page.project.name;
    viewerName = page.viewer.name;
    for (const ticket of page.project.issues.nodes) {
      if (!ticket.projectMilestone?.name.startsWith(preset.milestonePrefix)) continue;
      if (preset.team && ticket.state.type === "backlog") continue;
      included.set(ticket.identifier, ticket);
    }
    after = page.project.issues.pageInfo.hasNextPage ? page.project.issues.pageInfo.endCursor : null;
  } while (after);

  type Relations = {
    issue: {
      relations: { nodes: { type: string; relatedIssue: Ticket }[] };
      inverseRelations: { nodes: { type: string; issue: Ticket }[] };
    };
  };
  const outside = new Map<string, Ticket>();
  const edges = new Map<string, [string, string]>();
  for (const identifier of included.keys()) {
    const { issue } = await gql<Relations>(
      key,
      `query($id: String!) { issue(id: $id) { relations(first: 100) { nodes { type relatedIssue { ${TICKET_FIELDS} } } } inverseRelations(first: 100) { nodes { type issue { ${TICKET_FIELDS} } } } } }`,
      { id: identifier },
    );
    for (const relation of issue.relations.nodes) {
      const blocked = relation.relatedIssue.identifier;
      if (relation.type === "blocks" && included.has(blocked)) edges.set(`${identifier}>${blocked}`, [identifier, blocked]);
    }
    for (const relation of issue.inverseRelations.nodes) {
      const blocker = relation.issue;
      if (relation.type !== "blocks" || isDone(blocker)) continue;
      if (!included.has(blocker.identifier)) outside.set(blocker.identifier, blocker);
      edges.set(`${blocker.identifier}>${identifier}`, [blocker.identifier, identifier]);
    }
  }
  return {
    projectName: projectName ?? preset.projectId,
    viewerName: viewerName ?? "you",
    tickets: new Map([...included, ...outside]),
    edges: [...edges.values()],
  };
}

function directEdges(edges: [string, string][]): [string, string][] {
  const next = new Map<string, string[]>();
  for (const [from, to] of edges) next.set(from, [...(next.get(from) ?? []), to]);
  const reachesAnotherWay = (from: string, to: string) => {
    const seen = new Set<string>();
    const stack = (next.get(from) ?? []).filter((node) => node !== to);
    while (stack.length > 0) {
      const node = stack.pop() as string;
      if (node === to) return true;
      if (seen.has(node)) continue;
      seen.add(node);
      stack.push(...(next.get(node) ?? []));
    }
    return false;
  };
  return edges.filter(([from, to]) => !reachesAnotherWay(from, to));
}

function layers(nodes: string[], edges: [string, string][]): Map<string, number> {
  const layer = new Map(nodes.map((node) => [node, 0]));
  for (let round = 0; round < nodes.length; round++) {
    let changed = false;
    for (const [from, to] of edges) {
      const candidate = (layer.get(from) ?? 0) + 1;
      if (candidate > (layer.get(to) ?? 0)) {
        layer.set(to, candidate);
        changed = true;
      }
    }
    if (!changed) break;
  }
  return layer;
}

const html = (text: string) =>
  text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;");
const mermaidId = (identifier: string) => identifier.replace(/[^A-Za-z0-9]/g, "_");
const mermaidLabel = (text: string) => text.replaceAll('"', "#quot;");

function renderPage(preset: Preset, graph: Awaited<ReturnType<typeof loadGraph>>): string {
  const reduced = directEdges(graph.edges);
  const layer = layers([...graph.tickets.keys()], reduced);
  const order = [...graph.tickets.values()].sort(
    (a, b) =>
      (layer.get(a.identifier) ?? 0) - (layer.get(b.identifier) ?? 0) ||
      Number(a.identifier.split("-")[1]) - Number(b.identifier.split("-")[1]),
  );
  const blockers = new Map<string, string[]>();
  for (const [from, to] of graph.edges) blockers.set(to, [...(blockers.get(to) ?? []), from]);

  const dashed = (ticket: Ticket) => !preset.team && !isMine(ticket);
  const owner = (ticket: Ticket) =>
    preset.team || dashed(ticket) ? ` (${ticket.assignee?.name.split(" ")[0] ?? "unassigned"})` : "";
  const nodeLabel = (ticket: Ticket) =>
    `${mermaidId(ticket.identifier)}["${mermaidLabel(`${ticket.identifier} · ${ticket.title}${owner(ticket)}`)}"]`;

  const ownerName = (ticket: Ticket) => ticket.assignee?.name ?? UNASSIGNED;
  const counts = new Map<string, number>();
  for (const ticket of order) counts.set(ownerName(ticket), (counts.get(ownerName(ticket)) ?? 0) + 1);
  const people = [...counts.keys()]
    .filter((name) => name !== UNASSIGNED)
    .sort((a, b) => (counts.get(b) ?? 0) - (counts.get(a) ?? 0) || a.localeCompare(b));
  const owners = counts.has(UNASSIGNED) ? [...people, UNASSIGNED] : people;
  const colorOf = (name: string): OwnerColor =>
    name === UNASSIGNED
      ? UNASSIGNED_COLOR
      : (OWNER_COLORS[people.indexOf(name) % OWNER_COLORS.length] ?? UNASSIGNED_COLOR);
  const withState = (status: Status) =>
    order.filter((ticket) => statusOf(ticket) === status).map((ticket) => mermaidId(ticket.identifier));

  const nodeLines = preset.team
    ? [
        ...owners.map((name, index) => {
          const color = colorOf(name);
          return `  classDef owner${index} fill:${color.fill},stroke:${color.stroke},color:${color.text}`;
        }),
        "  classDef started stroke-width:3px",
        "  classDef blocked stroke-dasharray:6 4,stroke-width:2px",
        ...order.map((ticket) => `  ${nodeLabel(ticket)}:::owner${owners.indexOf(ownerName(ticket))}`),
        ...withState("progress").map((id) => `  class ${id} started`),
        ...withState("waiting").map((id) => `  class ${id} blocked`),
      ]
    : [
        "  classDef progress fill:#E1F5EE,stroke:#0F6E56,color:#04342C",
        "  classDef waiting fill:#FAEEDA,stroke:#854F0B,color:#412402",
        "  classDef todo fill:#F1EFE8,stroke:#5F5E5A,color:#2C2C2A",
        "  classDef others stroke-dasharray:6 4",
        ...order.map((ticket) => `  ${nodeLabel(ticket)}:::${statusOf(ticket)}`),
        ...order.filter(dashed).map((ticket) => `  class ${mermaidId(ticket.identifier)} others`),
      ];
  const mermaid = [
    "flowchart TD",
    ...nodeLines,
    ...reduced.map(([from, to]) => `  ${mermaidId(from)} --> ${mermaidId(to)}`),
  ].join("\n");
  const swatch = (name: string) => {
    const color = colorOf(name);
    return `<i style="background: ${color.fill}; border-color: ${color.stroke}"></i>`;
  };
  const legend = preset.team
    ? [
        ...owners.map((name) => `<span>${swatch(name)}${html(name)}</span>`),
        `<span><i class="edge-thick"></i>In progress</span>`,
        `<span><i class="edge-dashed"></i>Blocked</span>`,
        `<span><i class="edge-thin"></i>To do</span>`,
      ].join("")
    : [
        ...(Object.keys(STATUS_LABEL) as Status[]).map(
          (status) => `<span><i class="${status}"></i>${STATUS_LABEL[status]}</span>`,
        ),
        `<span><i class="others"></i>Someone else's ticket</span>`,
      ].join("");
  const scope = preset.team
    ? `Open tickets in ${graph.projectName}, milestone ${preset.milestonePrefix}, outside the backlog, with the tickets that block them. A box's color shows its owner and its border its state.`
    : `Open tickets assigned to ${graph.viewerName} in ${graph.projectName}, milestone ${preset.milestonePrefix}, with the tickets that block them.`;

  const rows = order
    .map((ticket) => {
      const status = statusOf(ticket);
      const waitsOn = (blockers.get(ticket.identifier) ?? [])
        .map((identifier) => graph.tickets.get(identifier))
        .filter((blocker): blocker is Ticket => blocker !== undefined)
        .map((blocker) => `<a href="${html(blocker.url)}">${html(blocker.identifier)}</a>`)
        .join(", ");
      return `<tr><td><a href="${html(ticket.url)}">${html(ticket.identifier)}</a> ${html(ticket.title)}</td><td><span class="pill ${status}">${html(ticket.state.name)}</span></td><td>${preset.team ? `<span class="owner">${swatch(ownerName(ticket))}${html(ownerName(ticket))}</span>` : html(ownerName(ticket))}</td><td>${waitsOn || "Nothing"}</td></tr>`;
    })
    .join("\n");

  const updated = new Intl.DateTimeFormat("en-GB", {
    timeZone: "Europe/Helsinki",
    dateStyle: "medium",
    timeStyle: "short",
  }).format(new Date());

  return `<title>${html(preset.title)}</title>
<meta name="claude:viewport-fit-sides" content="cover">
<link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=Inter:wght@400;500&family=Space+Grotesk:wght@500&display=swap">
<style>
/* One column: header with legend, the graph, then the ticket table */
:root {
  --bg: #f6f7f4; --surface: #ffffff; --fg: #1d221e; --muted: #5b635c; --line: #dce0d9; --link: #0f6e56;
  --progress-bg: #e1f5ee; --progress-fg: #04342c; --progress-line: #0f6e56;
  --waiting-bg: #faeeda; --waiting-fg: #412402; --waiting-line: #854f0b;
  --todo-bg: #f1efe8; --todo-fg: #2c2c2a; --todo-line: #5f5e5a;
  --display: "Space Grotesk", ui-sans-serif, system-ui, sans-serif;
  --body: "Inter", ui-sans-serif, system-ui, sans-serif;
}
@media (prefers-color-scheme: dark) {
  :root:not([data-theme="light"]) { --bg: #131614; --surface: #1b1f1c; --fg: #e6eae5; --muted: #9aa29b; --line: #2d332f; --link: #5dcaa5; color-scheme: dark; }
}
:root[data-theme="dark"] { --bg: #131614; --surface: #1b1f1c; --fg: #e6eae5; --muted: #9aa29b; --line: #2d332f; --link: #5dcaa5; color-scheme: dark; }
body { background: var(--bg); color: var(--fg); font-family: var(--body); font-size: 15px; line-height: 1.55; }
.wrap { max-width: 1120px; margin: 0 auto; display: grid; gap: 24px; padding-block: 28px 48px; padding-left: max(16px, env(safe-area-inset-left, 0px)); padding-right: max(16px, env(safe-area-inset-right, 0px)); }
h1 { font-family: var(--display); font-weight: 500; font-size: 28px; line-height: 1.2; margin: 0; text-wrap: balance; }
.meta { color: var(--muted); margin: 6px 0 0; }
.legend { display: flex; flex-wrap: wrap; gap: 8px 18px; margin-top: 14px; font-size: 13px; color: var(--muted); }
.legend span { display: inline-flex; align-items: center; gap: 6px; }
.legend i { width: 12px; height: 12px; border-radius: 3px; border: 1px solid; }
.legend i.others { border: 1px dashed var(--muted); background: transparent; }
.legend i.edge-thick { border: 3px solid var(--muted); background: transparent; }
.legend i.edge-dashed { border: 2px dashed var(--muted); background: transparent; }
.legend i.edge-thin { border: 1px solid var(--muted); background: transparent; }
.owner { display: inline-flex; align-items: center; gap: 6px; white-space: nowrap; }
.owner i { width: 10px; height: 10px; border-radius: 3px; border: 1px solid; }
.graph { background: var(--surface); border: 1px solid var(--line); border-radius: 12px; padding: 16px; overflow-x: auto; }
.graph pre { margin: 0; }
.table-wrap { overflow-x: auto; }
table { width: 100%; border-collapse: collapse; font-size: 14px; }
th, td { text-align: left; padding: 9px 10px; border-bottom: 1px solid var(--line); vertical-align: top; }
th { font-weight: 500; font-size: 12px; letter-spacing: 0.05em; text-transform: uppercase; color: var(--muted); }
td:first-child { min-width: 260px; }
a { color: var(--link); font-weight: 500; }
.pill { display: inline-block; white-space: nowrap; padding: 1px 9px; border-radius: 999px; font-size: 12px; border: 1px solid; }
.progress { background: var(--progress-bg); color: var(--progress-fg); border-color: var(--progress-line); }
.waiting { background: var(--waiting-bg); color: var(--waiting-fg); border-color: var(--waiting-line); }
.todo { background: var(--todo-bg); color: var(--todo-fg); border-color: var(--todo-line); }
</style>
<main class="wrap">
  <header>
    <h1>${html(preset.title)}</h1>
    <p class="meta">${html(scope)} Arrows point to what waits and show direct blockers only. Updated ${html(updated)}, Helsinki time.</p>
    <div class="legend">${legend}</div>
  </header>
  <section class="graph" aria-label="Dependency graph">
    <pre class="mermaid">
${html(mermaid)}
    </pre>
  </section>
  <section class="table-wrap" aria-label="Tickets">
    <table>
      <thead><tr><th>Ticket</th><th>State</th><th>Owner</th><th>Waits on</th></tr></thead>
      <tbody>
${rows}
      </tbody>
    </table>
  </section>
</main>
`;
}

async function main() {
  const { positionals, values } = parseArgs({
    args: Bun.argv.slice(2),
    allowPositionals: true,
    options: {
      project: { type: "string" },
      milestone: { type: "string" },
      title: { type: "string" },
      team: { type: "boolean" },
      out: { type: "string" },
      help: { type: "boolean", short: "h" },
    },
  });
  const [command, name, url] = positionals;
  if (values.help || !command) {
    console.log(USAGE);
    return;
  }
  const state = await readState();

  if (command === "list") {
    for (const [presetName, preset] of Object.entries(state.presets)) {
      console.log(`${presetName}\t${preset.title}\t${preset.milestonePrefix}\t${preset.artifactUrl ?? "no artifact yet"}`);
    }
    return;
  }
  if (!name) throw new Error(`Name a preset.\n${USAGE}`);

  if (command === "add") {
    if (!values.project || !values.milestone || !values.title) throw new Error(`add needs --project, --milestone and --title.\n${USAGE}`);
    const previous = state.presets[name];
    state.presets[name] = {
      projectId: values.project,
      milestonePrefix: values.milestone,
      title: values.title,
      team: values.team === true,
      ...(previous?.artifactUrl ? { artifactUrl: previous.artifactUrl } : {}),
    };
    await writeState(state);
    console.log(previous ? `Updated ${name}` : `Added ${name}`);
    return;
  }

  const preset = state.presets[name];
  if (!preset) throw new Error(`No preset ${name}. Run: bun graph.ts list`);

  if (command === "set-url") {
    if (!url) throw new Error(`set-url needs the artifact url.\n${USAGE}`);
    preset.artifactUrl = url;
    await writeState(state);
    console.log(`Saved ${url} for ${name}`);
    return;
  }

  if (command === "render") {
    const graph = await loadGraph(await apiKey(), preset);
    const out = values.out ?? `${HERE}/out/${name}.html`;
    await Bun.write(out, renderPage(preset, graph));
    console.log(`HTML ${out}`);
    console.log(`TICKETS ${graph.tickets.size}`);
    console.log(`ARTIFACT_URL ${preset.artifactUrl ?? "none"}`);
    return;
  }

  throw new Error(`Unknown command ${command}.\n${USAGE}`);
}

await main();
