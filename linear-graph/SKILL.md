---
name: linear-graph
description: Draw or refresh a dependency graph of Linear tickets (their blocking relations) as a claude.ai Artifact page. Use when the user asks to draw, redraw, refresh or update the graph or dependency map of their tickets in a Linear project or milestone, such as one wave of a migration.
---

# Linear graph

Renders the tickets assigned to the user in one Linear project milestone, done ones included and canceled ones left out (with `--team` on the preset, everyone's outside the backlog, each labelled with its owner, so the page suits sharing), plus the open tickets that block them, as a Mermaid graph that shows direct blockers only, with a table of the same tickets and their links below it. Each preset keeps one Artifact, republished in place so its link never changes.

## Run

Run every command from this skill's folder with Bun.

1. `bun graph.ts list` shows the presets: name, page title, milestone prefix and Artifact link.
2. `bun graph.ts render <preset>` reads Linear and writes the page. It prints `HTML <path>` and `ARTIFACT_URL <url or none>`.
3. Publish the page with the Artifact tool:
   - With a link: read the Artifact first (`action: "read"` with that `url`), then publish the `HTML` path with that `url`, so the link stays the same.
   - Without one: publish the `HTML` path with `icon: "chart"` and a one-sentence `description`, then save the new link with `bun graph.ts set-url <preset> <url>`.
4. Give the user the Artifact link.

To graph another project or milestone, add a preset first:

```bash
bun graph.ts add <preset> --project <Linear project id> --milestone "<milestone name prefix>" --title "<page title>" [--team] [--theme <name>]
```

## Notes

- `LINEAR_API_KEY` comes from the environment, else from `~/.claude/.env`.
- `state.json` (the presets and their Artifact links) and `out/` are git-ignored and stay on this machine. `state.example.json` shows the shape.
- Colors: blue for Linear's started states before the team's To Deploy state (in progress, in review), green from To Deploy on and for done tickets, red for the Blocked state, amber for a ticket not yet started whose blockers are all at To Deploy or later (ready to start), and gray for one still waiting on a blocker. A team without a To Deploy state shows all its started states in blue. Done, canceled and duplicate tickets drop out. Without `--team`, a dashed box is someone else's ticket. Those boxes, and every box with `--team`, open with the owner's first name in bold.
- A ticket that waits on most of the milestone, such as a go-live, tangles the graph with its arrows. `bun graph.ts set-no-blocker-arrows <preset> <ticket> ...` draws the named tickets with no arrows from their blockers and in red while any blocker is open; the table still lists their blockers. The command with no tickets draws every arrow again, and `add` keeps the list.
- Tickets with no arrows on the graph stand in one column at its right edge, so they don't spread across the top. The zoom scales the column with the graph.
- Clicking a box opens its ticket in Linear.
- Box titles wrap at 300 px, and hovering a box shows its full title, state and owner. The page draws the graph itself with Mermaid from jsDelivr. The zoom buttons (fit, actual size, in, out), Ctrl or ⌘ with the scroll wheel, and a trackpad pinch zoom it, and dragging pans it; each browser remembers the zoom.
- With more than one owner on the page, an owner dropdown dims everyone else's boxes and arrows and filters the table. Each browser remembers the last choice.
- `--theme <name>` layers `themes/<name>.css` over the default look; the folder is git-ignored and stays on this machine. A theme sets the page tokens (`--bg`, `--surface`, `--fg`, `--muted`, `--line`, `--link`, `--body`, `--display`, `--graph-line`, and `-bg`, `-fg` and `-line` for each of `--progress`, `--shipped`, `--blocked`, `--ready` and `--todo`, which color both the boxes and the state pills) and may add rules of its own. A Google font `@import` goes first.
- Running `add` again for an existing preset updates it and keeps its Artifact link.
- A blocker from outside the milestone drops out once it is done or canceled, and so does someone else's ticket that only waits on the user's tickets.
