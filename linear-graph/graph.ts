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
 *     bun graph.ts set-no-blocker-arrows <preset> [<ticket> ...]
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
  bun graph.ts add <preset> --project <project id> --milestone <name prefix> --title <page title> [--team] [--theme <name>]
  bun graph.ts render <preset> [--out <file.html>]
  bun graph.ts set-url <preset> <artifact url>
  bun graph.ts set-no-blocker-arrows <preset> [<ticket> ...]`;

interface Preset {
  projectId: string;
  milestonePrefix: string;
  title: string;
  team?: boolean;
  theme?: string;
  artifactUrl?: string;
  noBlockerArrows?: string[];
}

interface State {
  presets: Record<string, Preset>;
}

interface Ticket {
  identifier: string;
  title: string;
  url: string;
  state: { name: string; type: string; position: number; team: { key: string } };
  assignee: { isMe: boolean; name: string } | null;
}

type Status = "progress" | "shipped" | "blocked" | "ready" | "todo";

const STATUS_LABEL: Record<Status, string> = {
  progress: "In progress",
  shipped: "To deploy or later",
  blocked: "Blocked",
  ready: "Ready to start",
  todo: "To do, waiting",
};

const SHIPPED_FROM_STATE = "To Deploy";
const WRAP_WIDTH = 300;

const TICKET_FIELDS = "identifier title url state { name type position team { key } } assignee { isMe name }";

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

const DROPPED_TYPES = ["canceled", "duplicate"];
const DONE_TYPES = ["completed", ...DROPPED_TYPES];
const isDone = (ticket: Ticket) => DONE_TYPES.includes(ticket.state.type);

function statusOf(ticket: Ticket, shippedFrom: ReadonlyMap<string, number>): Exclude<Status, "ready"> {
  if (ticket.state.name === "Blocked") return "blocked";
  if (ticket.state.type === "completed") return "shipped";
  if (ticket.state.type !== "started") return "todo";
  const pivot = shippedFrom.get(ticket.state.team.key);
  return pivot !== undefined && ticket.state.position >= pivot ? "shipped" : "progress";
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
      `query($id: String!, $after: String) { viewer { name } project(id: $id) { name issues(first: 100, after: $after, filter: { ${assigneeFilter}state: { type: { nin: ${JSON.stringify(DROPPED_TYPES)} } } }) { nodes { ${TICKET_FIELDS} projectMilestone { name } } pageInfo { hasNextPage endCursor } } } }`,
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
  const tickets = new Map([...included, ...outside]);
  type Teams = { teams: { nodes: { key: string; states: { nodes: { name: string; position: number }[] } }[] } };
  const { teams } = await gql<Teams>(
    key,
    `query($keys: [String!]) { teams(filter: { key: { in: $keys } }) { nodes { key states { nodes { name position } } } } }`,
    { keys: [...new Set([...tickets.values()].map((ticket) => ticket.state.team.key))] },
  );
  const shippedFrom = new Map<string, number>();
  for (const team of teams.nodes) {
    const pivot = team.states.nodes.find((state) => state.name === SHIPPED_FROM_STATE);
    if (pivot) shippedFrom.set(team.key, pivot.position);
  }
  return {
    projectName: projectName ?? preset.projectId,
    viewerName: viewerName ?? "you",
    tickets,
    edges: [...edges.values()],
    shippedFrom,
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

function renderPage(preset: Preset, graph: Awaited<ReturnType<typeof loadGraph>>, themeCss: string): string {
  const quiet = new Set(preset.noBlockerArrows ?? []);
  const reduced = directEdges(graph.edges);
  const drawn = directEdges(graph.edges.filter(([, to]) => !quiet.has(to)));
  const layer = layers([...graph.tickets.keys()], reduced);
  const order = [...graph.tickets.values()].sort(
    (a, b) =>
      (layer.get(a.identifier) ?? 0) - (layer.get(b.identifier) ?? 0) ||
      Number(a.identifier.split("-")[1]) - Number(b.identifier.split("-")[1]),
  );
  const blockers = new Map<string, string[]>();
  for (const [from, to] of graph.edges) blockers.set(to, [...(blockers.get(to) ?? []), from]);

  const baseStatus = (ticket: Ticket) => statusOf(ticket, graph.shippedFrom);
  const status = (ticket: Ticket): Status => {
    const base = baseStatus(ticket);
    if (base !== "todo") return base;
    const waiting = (blockers.get(ticket.identifier) ?? []).some((identifier) => {
      const blocker = graph.tickets.get(identifier);
      return blocker !== undefined && baseStatus(blocker) !== "shipped";
    });
    if (!waiting) return "ready";
    return quiet.has(ticket.identifier) ? "blocked" : "todo";
  };
  const dashed = (ticket: Ticket) => !preset.team && !isMine(ticket);
  const ownerLine = (ticket: Ticket) =>
    preset.team || dashed(ticket)
      ? `<b>${mermaidLabel(ticket.assignee?.name.split(" ")[0] ?? "Unassigned")}</b><br/>`
      : "";
  const flowchart = (tickets: Ticket[], links: string[]) =>
    [
      `%%{init: {"layout": "elk", "flowchart": {"wrappingWidth": ${WRAP_WIDTH}, "curve": "linear"}}}%%`,
      "flowchart TD",
      ...(Object.keys(STATUS_LABEL) as Status[]).map((status) => `  classDef ${status} stroke-width:1px`),
      "  classDef others stroke-dasharray:6 4",
      ...tickets.map(
        (ticket) =>
          `  ${mermaidId(ticket.identifier)}["${ownerLine(ticket)}${mermaidLabel(`${ticket.identifier} · ${ticket.title}`)}"]:::${status(ticket)}`,
      ),
      ...tickets.filter(dashed).map((ticket) => `  class ${mermaidId(ticket.identifier)} others`),
      ...links,
      ...tickets.map((ticket) => `  click ${mermaidId(ticket.identifier)} href "${ticket.url}" _blank`),
    ].join("\n");
  const linked = new Set(drawn.flat());
  const unlinked = order.filter((ticket) => !linked.has(ticket.identifier));
  const column = linked.size > 0 && unlinked.length > 0 ? unlinked : [];
  const mermaid = flowchart(
    order.filter((ticket) => !column.includes(ticket)),
    drawn.map(([from, to]) => `  ${mermaidId(from)} --> ${mermaidId(to)}`),
  );
  const side =
    column.length > 0
      ? flowchart(
          column,
          column.slice(1).map((ticket, index) => `  ${mermaidId(column[index]?.identifier ?? "")} ~~~ ${mermaidId(ticket.identifier)}`),
        )
      : "";
  const scope = preset.team
    ? `Tickets in ${graph.projectName}, milestone ${preset.milestonePrefix}, done ones included and the backlog left out, with the open tickets that block them. Each box opens with its owner's name.`
    : `Tickets assigned to ${graph.viewerName} in ${graph.projectName}, milestone ${preset.milestonePrefix}, done ones included, with the open tickets that block them.`;

  const ownerOf = (ticket: Ticket) => ticket.assignee?.name ?? "Unassigned";
  const ticketCounts = new Map<string, number>();
  for (const ticket of order) ticketCounts.set(ownerOf(ticket), (ticketCounts.get(ownerOf(ticket)) ?? 0) + 1);
  const owners = [...ticketCounts.keys()].sort(
    (a, b) =>
      Number(a === "Unassigned") - Number(b === "Unassigned") ||
      (ticketCounts.get(b) ?? 0) - (ticketCounts.get(a) ?? 0) ||
      a.localeCompare(b),
  );
  const filterData = JSON.stringify({
    owners: Object.fromEntries(order.map((ticket) => [mermaidId(ticket.identifier), ownerOf(ticket)])),
    tips: Object.fromEntries(
      order.map((ticket) => [
        mermaidId(ticket.identifier),
        `${ticket.identifier} · ${ticket.title}\n${ticket.state.name} · ${ownerOf(ticket)}`,
      ]),
    ),
    edges: drawn.map(([from, to]) => [mermaidId(from), mermaidId(to)]),
    source: mermaid,
    side,
  }).replaceAll("<", "\\u003c");
  const ownerFilter =
    owners.length > 1
      ? `<label class="filter">Owner <select id="owner-filter"><option value="">Everyone</option>${owners.map((owner) => `<option value="${html(owner)}">${html(owner)}</option>`).join("")}</select></label>`
      : "";
  const sizeSwitch = `<div class="zoom" role="group" aria-label="Zoom">Zoom <button type="button" id="zoom-out" aria-label="Zoom out">−</button><button type="button" id="zoom-fit">Fit</button><button type="button" id="zoom-actual">Actual</button><button type="button" id="zoom-in" aria-label="Zoom in">+</button><span id="zoom-level" class="zoom-level"></span></div>`;

  const rows = order
    .map((ticket) => {
      const pill = status(ticket);
      const waitsOn = (blockers.get(ticket.identifier) ?? [])
        .map((identifier) => graph.tickets.get(identifier))
        .filter((blocker): blocker is Ticket => blocker !== undefined)
        .map((blocker) => `<a href="${html(blocker.url)}" target="_blank" rel="noopener">${html(blocker.identifier)}</a>`)
        .join(", ");
      return `<tr data-owner="${html(ownerOf(ticket))}"><td><a href="${html(ticket.url)}" target="_blank" rel="noopener">${html(ticket.identifier)}</a> ${html(ticket.title)}</td><td><span class="pill ${pill}">${html(ticket.state.name)}</span></td><td>${html(ownerOf(ticket))}</td><td>${waitsOn || "Nothing"}</td></tr>`;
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
@layer defaults {
:root {
  --bg: #f6f7f4; --surface: #ffffff; --fg: #1d221e; --muted: #5b635c; --line: #dce0d9; --link: #0f6e56;
  --progress-bg: #e6f1fb; --progress-fg: #042c53; --progress-line: #185fa5;
  --shipped-bg: #eaf3de; --shipped-fg: #173404; --shipped-line: #3b6d11;
  --blocked-bg: #fcebeb; --blocked-fg: #501313; --blocked-line: #a32d2d;
  --ready-bg: #faeeda; --ready-fg: #412402; --ready-line: #854f0b;
  --todo-bg: #f1efe8; --todo-fg: #2c2c2a; --todo-line: #5f5e5a;
  --graph-line: #5f6368;
  --display: "Space Grotesk", ui-sans-serif, system-ui, sans-serif;
  --body: "Inter", ui-sans-serif, system-ui, sans-serif;
}
@media (prefers-color-scheme: dark) {
  :root:not([data-theme="light"]) { --bg: #131614; --surface: #1b1f1c; --fg: #e6eae5; --muted: #9aa29b; --line: #2d332f; --link: #5dcaa5; --graph-line: #9aa29b; color-scheme: dark; }
}
:root[data-theme="dark"] { --bg: #131614; --surface: #1b1f1c; --fg: #e6eae5; --muted: #9aa29b; --line: #2d332f; --link: #5dcaa5; --graph-line: #9aa29b; color-scheme: dark; }
body { background: var(--bg); color: var(--fg); font-family: var(--body); font-size: 15px; line-height: 1.55; }
.wrap { max-width: 1440px; margin: 0 auto; display: grid; gap: 24px; padding-block: 28px 48px; padding-left: max(16px, env(safe-area-inset-left, 0px)); padding-right: max(16px, env(safe-area-inset-right, 0px)); }
h1 { font-family: var(--display); font-weight: 500; font-size: 28px; line-height: 1.2; margin: 0; text-wrap: balance; }
.meta { color: var(--muted); margin: 6px 0 0; }
.legend { display: flex; flex-wrap: wrap; gap: 8px 18px; margin-top: 14px; font-size: 13px; color: var(--muted); }
.legend span { display: inline-flex; align-items: center; gap: 6px; }
.legend i { width: 12px; height: 12px; border-radius: 3px; border: 1px solid; }
.legend i.others { border: 1px dashed var(--muted); background: transparent; }
.controls { display: flex; flex-wrap: wrap; gap: 10px 24px; margin-top: 14px; }
.filter { display: inline-flex; align-items: center; gap: 8px; font-size: 13px; color: var(--muted); }
.filter select { font: inherit; color: var(--fg); background: var(--surface); border: 1px solid var(--line); border-radius: 8px; padding: 4px 8px; }
.graph g.node, .graph path.flowchart-link { transition: opacity 0.15s; }
.graph .dimmed { opacity: 0.2; }
.graph { background: var(--surface); border: 1px solid var(--line); border-radius: 12px; padding: 16px; overflow-x: auto; cursor: grab; display: flex; align-items: flex-start; }
.graph.panning { cursor: grabbing; user-select: none; }
.graph svg { display: block; flex: none; }
.graph pre, .graph-status { margin: 0; }
.graph-status { color: var(--muted); }
.zoom { display: inline-flex; align-items: center; gap: 6px; font-size: 13px; color: var(--muted); }
.zoom button { font: inherit; min-width: 36px; height: 32px; padding: 0 10px; color: var(--fg); background: var(--surface); border: 1px solid var(--line); border-radius: 8px; cursor: pointer; }
.zoom button:focus-visible { outline: 2px solid var(--link); outline-offset: 2px; }
.zoom-level { min-width: 44px; font-variant-numeric: tabular-nums; }
.table-wrap { overflow-x: auto; }
table { width: 100%; border-collapse: collapse; font-size: 14px; }
th, td { text-align: left; padding: 9px 10px; border-bottom: 1px solid var(--line); vertical-align: top; }
th { font-weight: 500; font-size: 12px; letter-spacing: 0.05em; text-transform: uppercase; color: var(--muted); }
td:first-child { min-width: 260px; }
a { color: var(--link); font-weight: 500; }
.pill { display: inline-flex; align-items: center; white-space: nowrap; padding: 1px 9px; border-radius: 999px; font-size: 12px; line-height: 1.4; border: 1px solid; }
td:nth-child(3) { white-space: nowrap; }
.progress { background: var(--progress-bg); color: var(--progress-fg); border-color: var(--progress-line); }
.shipped { background: var(--shipped-bg); color: var(--shipped-fg); border-color: var(--shipped-line); }
.blocked { background: var(--blocked-bg); color: var(--blocked-fg); border-color: var(--blocked-line); }
.ready { background: var(--ready-bg); color: var(--ready-fg); border-color: var(--ready-line); }
.todo { background: var(--todo-bg); color: var(--todo-fg); border-color: var(--todo-line); }
.graph g.node.progress :is(rect, polygon, circle, path) { fill: var(--progress-bg) !important; stroke: var(--progress-line) !important; }
.graph g.node.progress :is(.nodeLabel, text) { color: var(--progress-fg) !important; fill: var(--progress-fg) !important; }
.graph g.node.shipped :is(rect, polygon, circle, path) { fill: var(--shipped-bg) !important; stroke: var(--shipped-line) !important; }
.graph g.node.shipped :is(.nodeLabel, text) { color: var(--shipped-fg) !important; fill: var(--shipped-fg) !important; }
.graph g.node.blocked :is(rect, polygon, circle, path) { fill: var(--blocked-bg) !important; stroke: var(--blocked-line) !important; }
.graph g.node.blocked :is(.nodeLabel, text) { color: var(--blocked-fg) !important; fill: var(--blocked-fg) !important; }
.graph g.node.ready :is(rect, polygon, circle, path) { fill: var(--ready-bg) !important; stroke: var(--ready-line) !important; }
.graph g.node.ready :is(.nodeLabel, text) { color: var(--ready-fg) !important; fill: var(--ready-fg) !important; }
.graph g.node.todo :is(rect, polygon, circle, path) { fill: var(--todo-bg) !important; stroke: var(--todo-line) !important; }
.graph g.node.todo :is(.nodeLabel, text) { color: var(--todo-fg) !important; fill: var(--todo-fg) !important; }
.graph .flowchart-link { stroke: var(--graph-line) !important; }
.graph :is(.marker, marker path) { fill: var(--graph-line) !important; stroke: var(--graph-line) !important; }
}
</style>${themeCss ? `\n<style>\n${themeCss.trim()}\n</style>` : ""}
<main class="wrap">
  <header>
    <h1>${html(preset.title)}</h1>
    <p class="meta">${html(scope)} Arrows point to what waits and show direct blockers only.${column.length > 0 ? " Tickets with no arrows stand in the column on the right." : ""}${order.some((ticket) => quiet.has(ticket.identifier)) ? " A red box with no arrows into it waits on the tickets the table lists for it." : ""} Updated ${html(updated)}, Helsinki time.</p>
    <div class="legend">${(Object.keys(STATUS_LABEL) as Status[]).map((status) => `<span><i class="${status}"></i>${STATUS_LABEL[status]}</span>`).join("")}${preset.team ? "" : `<span><i class="others"></i>Someone else's ticket</span>`}</div>
    <div class="controls">${ownerFilter}${sizeSwitch}</div>
  </header>
  <section class="graph" aria-label="Dependency graph"><p class="graph-status">Drawing the graph</p></section>
  <section class="table-wrap" aria-label="Tickets">
    <table>
      <thead><tr><th>Ticket</th><th>State</th><th>Owner</th><th>Waits on</th></tr></thead>
      <tbody>
${rows}
      </tbody>
    </table>
  </section>
</main>
<script type="application/json" id="graph-data">${filterData}</script>
<script src="https://cdn.jsdelivr.net/npm/mermaid@11.17.2/dist/mermaid.min.js"></script>
<script>
const graph = document.querySelector(".graph");
const data = JSON.parse(document.getElementById("graph-data").textContent);
const select = document.getElementById("owner-filter");
const level = document.getElementById("zoom-level");
const STORAGE_KEY = "linear-graph-owner";
const SIZE_KEY = "linear-graph-size";
const openInNewTab = () =>
  graph.querySelectorAll("a:not([target])").forEach((link) => {
    link.setAttribute("target", "_blank");
    link.setAttribute("rel", "noopener");
  });
const nodeIdOf = (node) => {
  const start = node.id.indexOf("flowchart-");
  const end = node.id.lastIndexOf("-");
  return start === -1 || end <= start ? undefined : node.id.slice(start + "flowchart-".length, end);
};
const showOwner = () => {
  const owner = select ? select.value : "";
  graph.querySelectorAll("g.node").forEach((node) => {
    const id = nodeIdOf(node);
    node.classList.toggle("dimmed", owner !== "" && id !== undefined && data.owners[id] !== owner);
  });
  data.edges.forEach(([from, to]) => {
    const keep = owner === "" || data.owners[from] === owner || data.owners[to] === owner;
    graph
      .querySelectorAll('[id*="L_' + from + "_" + to + '_"], [id*="L-' + from + "-" + to + '-"]')
      .forEach((edge) => edge.classList.toggle("dimmed", !keep));
  });
  document.querySelectorAll("tbody tr[data-owner]").forEach((row) => {
    row.hidden = owner !== "" && row.dataset.owner !== owner;
  });
};
if (select) {
  try {
    const saved = localStorage.getItem(STORAGE_KEY);
    if (saved && [...select.options].some((option) => option.value === saved)) select.value = saved;
  } catch {}
  select.addEventListener("change", () => {
    try {
      localStorage.setItem(STORAGE_KEY, select.value);
    } catch {}
    showOwner();
  });
}
const addTips = () =>
  graph.querySelectorAll("g.node").forEach((node) => {
    const id = nodeIdOf(node);
    if (id === undefined || !data.tips[id] || node.querySelector(":scope > title")) return;
    const tip = document.createElementNS("http://www.w3.org/2000/svg", "title");
    tip.textContent = data.tips[id];
    node.prepend(tip);
  });
const ZOOM_MIN = 0.2;
const ZOOM_MAX = 3;
let zoom = "fit";
try {
  const savedSize = localStorage.getItem(SIZE_KEY);
  if (savedSize === "fit" || savedSize === "actual") zoom = savedSize;
  else if (savedSize && Number.isFinite(Number(savedSize))) zoom = Math.min(ZOOM_MAX, Math.max(ZOOM_MIN, Number(savedSize)));
} catch {}
const COLUMN_GAP = 64;
const naturalWidth = (svg) => (svg.viewBox && svg.viewBox.baseVal ? svg.viewBox.baseVal.width : 0);
const drawings = () => [...graph.querySelectorAll(":scope > svg")];
const naturalTotal = () => {
  const list = drawings();
  return list.reduce((sum, svg) => sum + naturalWidth(svg), 0) + Math.max(0, list.length - 1) * COLUMN_GAP;
};
const fitScale = () => {
  const style = getComputedStyle(graph);
  const room = graph.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight);
  const width = naturalTotal();
  return width > 0 ? Math.min(1, room / width) : 1;
};
const scaleOf = () => (zoom === "fit" ? fitScale() : zoom === "actual" ? 1 : zoom);
const currentScale = () => (drawings().length > 0 ? scaleOf() : 1);
const applyZoom = () => {
  const list = drawings();
  if (list.length === 0 || !naturalWidth(list[0])) return;
  const scale = scaleOf();
  list.forEach((svg, index) => {
    svg.style.maxWidth = "none";
    svg.style.width = Math.round(naturalWidth(svg) * scale) + "px";
    svg.style.height = "auto";
    svg.style.marginLeft = index === 0 ? "" : Math.round(COLUMN_GAP * scale) + "px";
  });
  level.textContent = Math.round(scale * 100) + "%";
};
const saveZoom = () => {
  try {
    localStorage.setItem(SIZE_KEY, String(zoom));
  } catch {}
};
const zoomTo = (next, x, y) => {
  const svg = graph.querySelector("svg");
  if (!svg) return;
  const box = graph.getBoundingClientRect();
  const atX = x === undefined ? box.left + graph.clientWidth / 2 : x;
  const atY = y === undefined ? (Math.max(box.top, 0) + Math.min(box.bottom, innerHeight)) / 2 : y;
  const before = svg.getBoundingClientRect();
  const fx = (atX - before.left) / before.width;
  const fy = (atY - before.top) / before.height;
  zoom = Math.min(ZOOM_MAX, Math.max(ZOOM_MIN, next));
  applyZoom();
  saveZoom();
  const after = svg.getBoundingClientRect();
  graph.scrollLeft += after.left + fx * after.width - atX;
  window.scrollBy(0, after.top + fy * after.height - atY);
};
document.getElementById("zoom-in").addEventListener("click", () => zoomTo(currentScale() * 1.25));
document.getElementById("zoom-out").addEventListener("click", () => zoomTo(currentScale() / 1.25));
document.getElementById("zoom-actual").addEventListener("click", () => zoomTo(1));
document.getElementById("zoom-fit").addEventListener("click", () => {
  zoom = "fit";
  graph.scrollLeft = 0;
  applyZoom();
  saveZoom();
});
graph.addEventListener(
  "wheel",
  (event) => {
    if (!event.ctrlKey && !event.metaKey) return;
    event.preventDefault();
    const step = event.deltaMode === 1 ? event.deltaY * 33 : event.deltaY;
    zoomTo(currentScale() * Math.exp(-step * 0.0025), event.clientX, event.clientY);
  },
  { passive: false },
);
let gestureScale = 1;
graph.addEventListener("gesturestart", (event) => {
  event.preventDefault();
  gestureScale = currentScale();
});
graph.addEventListener("gesturechange", (event) => {
  event.preventDefault();
  zoomTo(gestureScale * event.scale, event.clientX, event.clientY);
});
let drag = null;
graph.addEventListener("pointerdown", (event) => {
  if (event.button !== 0 || event.pointerType !== "mouse" || event.target.closest("a, button, select")) return;
  drag = { x: event.clientX, y: event.clientY };
  graph.setPointerCapture(event.pointerId);
  graph.classList.add("panning");
});
graph.addEventListener("pointermove", (event) => {
  if (!drag) return;
  graph.scrollLeft -= event.clientX - drag.x;
  window.scrollBy(0, drag.y - event.clientY);
  drag = { x: event.clientX, y: event.clientY };
});
const endDrag = () => {
  drag = null;
  graph.classList.remove("panning");
};
graph.addEventListener("pointerup", endDrag);
graph.addEventListener("pointercancel", endDrag);
new ResizeObserver(() => {
  if (zoom === "fit") applyZoom();
}).observe(graph);
const drawGraph = async () => {
  if (!window.mermaid) {
    const source = document.createElement("pre");
    source.textContent = data.source;
    graph.replaceChildren(source);
    return;
  }
  try {
    await document.fonts.ready;
  } catch {}
  try {
    const elk = await import("https://cdn.jsdelivr.net/npm/@mermaid-js/layout-elk@0.2.3/dist/mermaid-layout-elk.esm.min.mjs");
    window.mermaid.registerLayoutLoaders(elk.default);
  } catch {}
  window.mermaid.initialize({
    startOnLoad: false,
    securityLevel: "antiscript",
    theme: getComputedStyle(document.documentElement).colorScheme.includes("dark") ? "dark" : "neutral",
    fontFamily: getComputedStyle(document.body).fontFamily,
  });
  try {
    const drawn = await window.mermaid.render("dependency-graph", data.source);
    const column = data.side ? await window.mermaid.render("dependency-column", data.side) : null;
    graph.innerHTML = drawn.svg + (column ? column.svg : "");
    if (drawn.bindFunctions) drawn.bindFunctions(graph);
    if (column && column.bindFunctions) column.bindFunctions(graph);
  } catch (error) {
    const status = document.createElement("p");
    status.className = "graph-status";
    status.textContent = "The graph could not be drawn: " + (error && error.message ? error.message : error);
    graph.replaceChildren(status);
  }
};
const refresh = () => {
  openInNewTab();
  addTips();
  showOwner();
  applyZoom();
};
new MutationObserver(refresh).observe(graph, { childList: true, subtree: true });
drawGraph();
</script>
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
      theme: { type: "string" },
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
    const theme = values.theme ?? previous?.theme;
    state.presets[name] = {
      projectId: values.project,
      milestonePrefix: values.milestone,
      title: values.title,
      team: values.team === true,
      ...(theme ? { theme } : {}),
      ...(previous?.artifactUrl ? { artifactUrl: previous.artifactUrl } : {}),
      ...(previous?.noBlockerArrows ? { noBlockerArrows: previous.noBlockerArrows } : {}),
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

  if (command === "set-no-blocker-arrows") {
    const tickets = positionals.slice(2);
    if (tickets.length > 0) preset.noBlockerArrows = tickets;
    else delete preset.noBlockerArrows;
    await writeState(state);
    console.log(
      tickets.length > 0 ? `${name} draws ${tickets.join(", ")} with no arrows from their blockers` : `${name} draws every arrow`,
    );
    return;
  }

  if (command === "render") {
    const graph = await loadGraph(await apiKey(), preset);
    const out = values.out ?? `${HERE}/out/${name}.html`;
    const themeFile = preset.theme ? Bun.file(`${HERE}/themes/${preset.theme}.css`) : undefined;
    if (themeFile && !(await themeFile.exists())) throw new Error(`No theme file themes/${preset.theme}.css`);
    await Bun.write(out, renderPage(preset, graph, themeFile ? await themeFile.text() : ""));
    console.log(`HTML ${out}`);
    console.log(`TICKETS ${graph.tickets.size}`);
    console.log(`ARTIFACT_URL ${preset.artifactUrl ?? "none"}`);
    return;
  }

  throw new Error(`Unknown command ${command}.\n${USAGE}`);
}

await main();
