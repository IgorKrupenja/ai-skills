---
name: linkedin-connect
description: Automates sending LinkedIn connection requests (without a note) to recruiters and HR professionals found via a search query, page by page, until the week's 190 are sent or the weekly limit is hit.
allowed-tools: Bash, Read
---

# LinkedIn Connect Skill

Automatically send connection requests (without a note) to people in LinkedIn search results, page by page, until the week's 190 are sent or LinkedIn's weekly invitation limit is reached.

## Browser

Use the skills-kit browser (session `$PLAYWRIGHT_CLI_SESSION` when that is set, else `ai-skills`), which keeps the LinkedIn login,
through `node_modules/skills-kit/src/browser.ts` and `node_modules/skills-kit/src/tab.ts` in the skills folder (the folder above this
skill's folder). Run
`bun <skills dir>/node_modules/skills-kit/src/browser.ts list` first, and if that session isn't open, start it with
`bun <skills dir>/node_modules/skills-kit/src/browser.ts open --headed`. Other chats may be using the same browser,
and plain playwright-cli commands act on whichever tab is current, so work only in a background
tab of your own:

```bash
bun <skills dir>/node_modules/skills-kit/src/tab.ts open li-connect "<url>"
bun <skills dir>/node_modules/skills-kit/src/tab.ts run li-connect <<'JS'
async (p, env) => {
  return await p.locator('body').ariaSnapshot();
}
JS
bun <skills dir>/node_modules/skills-kit/src/tab.ts close li-connect
```

`p` is your tab's Playwright Page, and `run` prints what the function returns. Save screenshots
with `await p.screenshot({ path: env.shots + '/li-connect.png' })` and look at them with Read.

## Steps

### 1. Open the search results

**ALWAYS load environment variables first:**

```bash
set -a && source "${SKILLS_DIR:-$HOME/.claude/skills}/.env" && set +a
```

Required env vars:

- `$LINKEDIN_CONNECT_URL` - LinkedIn people search URL to use (see `.env.example` for default)

Open a new tab for this run at `$LINKEDIN_CONNECT_URL`: step 3 keeps the run's invite count in
it, so if `tab.ts open` says `li-connect` already has a tab, close that one first. If LinkedIn
shows a sign-in page instead of results, ask the user to sign in in that tab of the skills-kit
browser window, then load the URL again.

### 2. Count the connections

Before sending any invite, run:

```bash
bun <skills dir>/linkedin-connect/connections.ts linkedin-connect
```

It reads the user's LinkedIn connection count in a background tab of its own, appends it to the
run history in `linkedin-connect/connections.ndjson` and prints two lines, such as:

```text
1,518 connections, +37 since 2026-11-15 20:29 (before linkedin-grow, which sent 92)
92 invites sent this week since Monday, so this run may send 98 of the 190 a week
```

Tell the user both right away: they're the start report. The two LinkedIn skills send at most
190 invites a week together, so a few of LinkedIn's weekly limit (about 200) stay for invites the
user sends by hand. If this run may send 0, close your tab, stop and tell the user. Otherwise put
the number in `cap` in step 3's script.

### 3. Process the pages

Run this script once per page, again and again, until it returns `limit: true`, `done: true`,
`searchLimit: true` or `capped: true`.
It clicks only controls labelled exactly **Connect** (search results render them as links,
`a[aria-label="Invite <name> to connect"]`), so Pending, Message and Follow are never touched. It
sends each invite without a note, stops at the weekly limit or at `cap`, and then moves to the
next page:

```js
async (p, env) => {
  const cap = 190; // what this run may send: the number from step 2's second line
  const limitRe = /invitation limit|weekly limit/i;
  const atLimit = async () => limitRe.test(await p.evaluate(() => document.body.innerText));
  const q = s => s.replace(/["\\]/g, '\\$&');
  // The run's invites so far, in the tab's window.name: it survives page loads, and a new tab starts
  // at 0 (sessionStorage keeps nothing on LinkedIn)
  const total = () => p.evaluate(() => Number(/^liInvitesSent:(\d+)$/.exec(window.name)?.[1] || 0));
  const addSent = () => p.evaluate(() => {
    window.name = `liInvitesSent:${Number(/^liInvitesSent:(\d+)$/.exec(window.name)?.[1] || 0) + 1}`;
  });
  await p.waitForTimeout(2500);
  const page = Number(new URL(p.url()).searchParams.get('page') || 1);
  const results = await p.evaluate(() => document.querySelector('main')?.innerText || '');
  const searchLimit = /monthly search limit/i.test(await p.evaluate(() => document.body.innerText))
    || (/^LinkedIn Member\s*$/m.test(results) && !/•\s*(1st|2nd|3rd)/.test(results));
  const labels = await p.$$eval('main [aria-label^="Invite "][aria-label$=" to connect"]',
    els => els.filter(e => e.innerText.trim() === 'Connect').map(e => e.getAttribute('aria-label')));
  let sent = 0, limit = false;
  const skipped = [];
  for (const label of labels) {
    if (await total() >= cap) break;
    const name = label.slice('Invite '.length, -' to connect'.length);
    await p.locator(`main [aria-label="${q(label)}"]`).first().click();
    await p.waitForTimeout(1200);
    if (await atLimit()) { limit = true; break; }
    const send = p.locator('dialog, [role="dialog"]').getByRole('button', { name: 'Send without a note' });
    if (await send.count() && await send.first().isEnabled()) { await send.first().click(); await p.waitForTimeout(800); }
    if (await atLimit()) { limit = true; break; }
    if (await p.locator(`main [aria-label$="invitation sent to ${q(name)}"]`).count()) { sent++; await addSent(); continue; }
    skipped.push(name);
    const dismiss = p.locator('dialog, [role="dialog"]').getByRole('button', { name: 'Dismiss' });
    if (await dismiss.count()) await dismiss.first().click();
  }
  const runTotal = await total();
  const capped = runTotal >= cap;
  const next = p.getByRole('button', { name: 'Next', exact: true });
  const done = !(await next.count()) || !(await next.first().isEnabled());
  if (!limit && !done && !searchLimit && !capped) {
    const u = new URL(p.url());
    u.searchParams.set('page', String(page + 1));
    await p.goto(u.toString(), { waitUntil: 'domcontentloaded' });
  }
  return { page, sent, total: runTotal, skipped, limit, done, searchLimit, capped };
}
```

A person counts as sent once their control turns into **Pending**. `skipped` lists anyone whose
invite didn't go through (for example LinkedIn asked for their email): take a screenshot when
that happens and say why in the report. When LinkedIn asks for their email, **Send without a note**
stays disabled, so the script leaves it alone and dismisses the dialog.

`total` is how many invites this run has sent so far, and `capped: true` means it reached `cap`,
so this week's 190 are used up. Stop there.

`searchLimit: true` means LinkedIn's monthly search limit is hit. Page 1 then says "You've hit
your monthly search limit" and names only its first 3 results, and every later page shows only
"LinkedIn Member" results with a **View** button and no **Connect**, so there's nothing left to
click. Stop there, tell the user the limit resets on the 1st of the month, and offer
linkedin-grow: its "People you may know" page isn't a search, so it still works.

### 4. Report summary

When done (limit hit, run capped or last page processed), close your tab. Save the total invites
sent (the last `total`) to the run history, even when it's 0, then commit the history and push it:

```bash
bun <skills dir>/linkedin-connect/connections.ts linkedin-connect --sent <total sent>
git -C <skills dir> commit -m "Log a linkedin-connect run: <total sent> invites sent" -- linkedin-connect/connections.ndjson
git -C <skills dir> push
```

If the push is refused because `origin` moved, run `git -C <skills dir> pull --rebase` and push
again. Then report:

- The connection count at the start (step 2's line)
- Total connections sent
- Page number where the limit or the cap was hit (if applicable)
- Whether the run stopped at `cap`, with this week's 190 used up
- Whether the monthly search limit stopped the run
- Any errors or skipped people

## Notes

- Do **not** click "Add a note": always use "Send without a note".
- Do **not** interact with "Pending", "Message", "Follow", or "View profile" controls.
- LinkedIn's weekly invitation limit was about 200 in November 2026: runs stopped at 194, 195
  and 196 invites. It resets weekly, not over a rolling 7 days (196 went through on Monday
  2026-11-30, two days after Saturday's 195), sometime between Saturday afternoon and Monday
  midday. The user sends a few invites by hand, so the two skills stop at 190 a week together
  (`WEEKLY_CAP` in `connections.ts`, weeks from Monday). The limit popup or toast is the signal
  to stop. linkedin-grow counts against the same limit and cap, so don't offer it as a way past
  either. If LinkedIn's limit stops a run before `cap`, say so in the report: LinkedIn's week may
  start on another day.
- Take a screenshot if something unexpected happens.
