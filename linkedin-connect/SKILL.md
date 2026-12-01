---
name: linkedin-connect
description: Automates sending LinkedIn connection requests (without a note) to recruiters and HR professionals found via a search query, page by page, until the weekly limit is hit.
allowed-tools: Bash, Read
---

# LinkedIn Connect Skill

Automatically send connection requests (without a note) to people in LinkedIn search results, page by page, until LinkedIn's weekly invitation limit is reached.

## Browser

Use this repo's own browser (playwright-cli session `ai-skills`), which keeps the LinkedIn login,
through `node_modules/skills-kit/src/browser.ts` and `node_modules/skills-kit/src/tab.ts` in the skills folder (the folder above this
skill's folder). Run
`bun <skills dir>/node_modules/skills-kit/src/browser.ts list` first, and if `ai-skills` isn't open, start it with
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

Open your tab at `$LINKEDIN_CONNECT_URL`. If LinkedIn shows a sign-in page instead of results,
ask the user to sign in in that tab of the `ai-skills` browser window, then load the URL again.

### 2. Count the connections

Before sending any invite, run:

```bash
bun <skills dir>/linkedin-connect/connections.ts linkedin-connect
```

It reads the user's LinkedIn connection count in a background tab of its own, appends it to the
run history in `linkedin-connect/connections.ndjson` and prints one line, such as
`1,518 connections, +37 since 2026-11-15 20:29 (before linkedin-grow, which sent 92)`. Tell the
user that line right away: it's the start report.

### 3. Process the pages

Run this script once per page, again and again, until it returns `limit: true`, `done: true` or
`searchLimit: true`.
It clicks only controls labelled exactly **Connect** (search results render them as links,
`a[aria-label="Invite <name> to connect"]`), so Pending, Message and Follow are never touched. It
sends each invite without a note, stops at the weekly limit, and then moves to the next page:

```js
async (p, env) => {
  const limitRe = /invitation limit|weekly limit/i;
  const atLimit = async () => limitRe.test(await p.evaluate(() => document.body.innerText));
  const q = s => s.replace(/["\\]/g, '\\$&');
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
    const name = label.slice('Invite '.length, -' to connect'.length);
    await p.locator(`main [aria-label="${q(label)}"]`).first().click();
    await p.waitForTimeout(1200);
    if (await atLimit()) { limit = true; break; }
    const send = p.locator('dialog, [role="dialog"]').getByRole('button', { name: 'Send without a note' });
    if (await send.count() && await send.first().isEnabled()) { await send.first().click(); await p.waitForTimeout(800); }
    if (await atLimit()) { limit = true; break; }
    if (await p.locator(`main [aria-label$="invitation sent to ${q(name)}"]`).count()) { sent++; continue; }
    skipped.push(name);
    const dismiss = p.locator('dialog, [role="dialog"]').getByRole('button', { name: 'Dismiss' });
    if (await dismiss.count()) await dismiss.first().click();
  }
  const next = p.getByRole('button', { name: 'Next', exact: true });
  const done = !(await next.count()) || !(await next.first().isEnabled());
  if (!limit && !done && !searchLimit) {
    const u = new URL(p.url());
    u.searchParams.set('page', String(page + 1));
    await p.goto(u.toString(), { waitUntil: 'domcontentloaded' });
  }
  return { page, sent, skipped, limit, done, searchLimit };
}
```

A person counts as sent once their control turns into **Pending**. `skipped` lists anyone whose
invite didn't go through (for example LinkedIn asked for their email): take a screenshot when
that happens and say why in the report. When LinkedIn asks for their email, **Send without a note**
stays disabled, so the script leaves it alone and dismisses the dialog.

`searchLimit: true` means LinkedIn's monthly search limit is hit. Page 1 then says "You've hit
your monthly search limit" and names only its first 3 results, and every later page shows only
"LinkedIn Member" results with a **View** button and no **Connect**, so there's nothing left to
click. Stop there, tell the user the limit resets on the 1st of the month, and offer
linkedin-grow: its "People you may know" page isn't a search, so it still works.

### 4. Report summary

When done (limit hit or last page processed), close your tab. Save the total invites sent to the
run history, even when it's 0, then commit the history and push it:

```bash
bun <skills dir>/linkedin-connect/connections.ts linkedin-connect --sent <total sent>
git -C <skills dir> commit -m "Log a linkedin-connect run: <total sent> invites sent" -- linkedin-connect/connections.ndjson
git -C <skills dir> push
```

If the push is refused because `origin` moved, run `git -C <skills dir> pull --rebase` and push
again. Then report:

- The connection count at the start (step 2's line)
- Total connections sent
- Page number where the limit was hit (if applicable)
- Whether the monthly search limit stopped the run
- Any errors or skipped people

## Notes

- Do **not** click "Add a note": always use "Send without a note".
- Do **not** interact with "Pending", "Message", "Follow", or "View profile" controls.
- LinkedIn's weekly invitation limit was about 200 in November 2026 (195 invites on Saturday
  2026-11-28, and it had reset by Monday 2026-11-30). The limit popup or toast is the signal to
  stop. linkedin-grow counts against the same limit, so don't offer it as a way past this one.
- Take a screenshot if something unexpected happens.
