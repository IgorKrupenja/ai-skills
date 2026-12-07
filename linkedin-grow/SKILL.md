---
name: linkedin-grow
description: Sends LinkedIn connection requests (without a note) to matching people on the "People you may know" grow page, filtered by configurable job title keywords.
allowed-tools: Bash, Read
---

# LinkedIn Grow Skill

Send connection requests (without a note) to people in LinkedIn's "People you may know in <location>" modal on the grow page, filtered by configurable job title keywords.

## Browser

Use the skills-kit browser (session `$PLAYWRIGHT_CLI_SESSION` when that is set, else `ai-skills`), which keeps the LinkedIn login,
through `node_modules/skills-kit/src/browser.ts` and `node_modules/skills-kit/src/tab.ts` in the skills folder (the folder above this
skill's folder). Run
`bun <skills dir>/node_modules/skills-kit/src/browser.ts list` first, and if that session isn't open, start it with
`bun <skills dir>/node_modules/skills-kit/src/browser.ts open --headed`. Other chats may be using the same browser,
and plain playwright-cli commands act on whichever tab is current, so work only in a background
tab of your own:

```bash
bun <skills dir>/node_modules/skills-kit/src/tab.ts open li-grow "https://www.linkedin.com/mynetwork/grow/"
bun <skills dir>/node_modules/skills-kit/src/tab.ts run li-grow <<'JS'
async (p, env) => {
  return await p.locator('body').ariaSnapshot();
}
JS
bun <skills dir>/node_modules/skills-kit/src/tab.ts close li-grow
```

`p` is your tab's Playwright Page, and `run` prints what the function returns. Save screenshots
with `await p.screenshot({ path: env.shots + '/li-grow.png' })` and look at them with Read.

## Steps

### 1. Load environment variables

**ALWAYS load environment variables first:**

```bash
source "${SKILLS_DIR:-$HOME/.claude/skills}/.env"
```

Required env vars:

- `$LINKEDIN_GROW_KEYWORDS` - Comma-separated list of keywords to match against a person's job title (case-insensitive). Default: `HR,recruiter,talent,sourcing,hiring,people`
- `$LINKEDIN_GROW_LOCATION` - Location name used to find the correct section heading. Default: `Tallinn Metropolitan Area`

### 2. Open the grow page

Open a new tab for this run at <https://www.linkedin.com/mynetwork/grow/>: step 5 keeps the run's
invite count in it, so if `tab.ts open` says `li-grow` already has a tab, close that one first. If
LinkedIn shows a sign-in page, ask the user to sign in in that tab of the skills-kit browser
window, then load the URL again.

### 3. Count the connections

Before sending any invite, run linkedin-connect's counting script:

```bash
bun <skills dir>/linkedin-connect/connections.ts linkedin-grow
```

It reads the user's LinkedIn connection count in a background tab of its own, appends it to the
run history in `linkedin-connect/connections.ndjson` and prints two lines, such as:

```text
1,518 connections, +37 since 2026-11-15 19:58 (before linkedin-connect, which sent 120)
120 invites sent this week since Monday, so this run may send 70 of the 190 a week
```

Tell the user both right away: they're the start report. The two LinkedIn skills send at most
190 invites a week together, so a few of LinkedIn's weekly limit (about 200) stay for invites the
user sends by hand. If this run may send 0, close your tab, stop and tell the user. Otherwise put
the number in `cap` in step 5's script.

### 4. Open the "People you may know" modal

Look for the section **"People you may know in $LINKEDIN_GROW_LOCATION"**. It loads further down
the page, usually after the first scroll, and its **Show all** link opens a modal with all its
suggestions. LinkedIn picks which "People you may know" sections each page load shows and
sometimes leaves this one out, so this `run` reloads the page up to 5 times until it appears.
Never fall back to another section, such as "based on your recent activity": those aren't tied to
the location, and on 2026-11-30 that sent 195 invites to HR people all over the world. The page
scrolls inside `<main>`, not the window, so `p.mouse.wheel` doesn't move it. Step 5 also uses this
`run` to fetch a fresh batch (put `$LINKEDIN_GROW_LOCATION` in `location`):

```js
async (p, env) => {
  const location = 'Tallinn Metropolitan Area';
  const section = `People you may know in ${location}`;
  const showAll = p.locator(`[aria-label="Show all suggestions for ${section}"]`);
  for (let load = 1; load <= 5; load++) {
    await p.goto('https://www.linkedin.com/mynetwork/grow/', { waitUntil: 'domcontentloaded' });
    await p.waitForTimeout(4000);
    for (let i = 0; i < 6 && !(await showAll.count()); i++) {
      await p.evaluate(() => { const m = document.querySelector('main'); m ? m.scrollTop += 3000 : window.scrollBy(0, 3000); });
      await p.waitForTimeout(1500);
      const more = p.getByRole('button', { name: 'Load more', exact: true });
      if (await more.count()) { await more.first().evaluate(b => b.click()); await p.waitForTimeout(2500); }
    }
    if (await showAll.count()) {
      await showAll.first().evaluate(b => b.click());
      await p.waitForTimeout(3000);
      return `opened: ${section} (page load ${load})`;
    }
  }
  return `no "${section}" section in 5 page loads`;
}
```

If it returns `no "People you may know in ..." section`, stop and tell the user that LinkedIn isn't
showing the section right now, so they should run the skill again later.

### 5. Process the cards

Process all cards with this `run`. The modal is a native HTML `<dialog>` element (not
`role="dialog"`).

```javascript
async (p, env) => {
  const keywords = ['hr','recruiter','talent','sourcing','hiring','people'];
  // Override with env var if set: split $LINKEDIN_GROW_KEYWORDS by comma
  const cap = 190; // what this run may send: the number from step 3's second line

  const atLimit = async () => /invitation limit|weekly limit/i.test(await p.evaluate(() => document.body.innerText));
  const q = s => s.replace(/["\\]/g, '\\$&');
  // The run's invites so far, in the tab's window.name: it survives step 4's reloads, and a new tab
  // starts at 0 (sessionStorage keeps nothing on LinkedIn)
  const total = () => p.evaluate(() => Number(/^liInvitesSent:(\d+)$/.exec(window.name)?.[1] || 0));
  const addSent = () => p.evaluate(() => {
    window.name = `liInvitesSent:${Number(/^liInvitesSent:(\d+)$/.exec(window.name)?.[1] || 0) + 1}`;
  });
  let connected = 0;
  let limitHit = false;
  const failed = [];

  // Get all cards currently in dialog
  const cards = await p.evaluate((kws) => {
    const dialog = document.querySelector('dialog');
    if (!dialog) return [];
    const btns = dialog.querySelectorAll('button[aria-label*="Invite"][aria-label*="to connect"]');
    return Array.from(btns).map(btn => {
      const ariaLabel = btn.getAttribute('aria-label') || '';
      // Walk up to find profile link
      let el = btn;
      let linkText = '';
      for (let i = 0; i < 8; i++) {
        el = el.parentElement;
        if (!el) break;
        const link = el.querySelector('a[href*="linkedin.com/in/"]');
        if (link) { linkText = link.textContent?.toLowerCase() || ''; break; }
      }
      // Word-boundary match, NOT a naive substring: short keywords like "hr"
      // otherwise match inside common words ("hr" in "tHRough") and names
      // ("hr" in "SuBHRajyoti"), sending many off-target invites.
      const matches = kws.some(kw => {
        const esc = kw.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        return new RegExp('\\b' + esc, 'i').test(linkText);
      });
      return { ariaLabel, matches };
    });
  }, keywords);

  // Remember the people whose title didn't match in the page itself, so each counts once
  // however many times this runs on the same modal
  const skipped = await p.evaluate(labels => {
    window.liGrowSkipped ??= new Set();
    labels.forEach(l => window.liGrowSkipped.add(l));
    return window.liGrowSkipped.size;
  }, cards.filter(c => !c.matches).map(c => c.ariaLabel));

  for (const card of cards) {
    if (!card.matches) continue;
    if (await total() >= cap) break;

    const name = card.ariaLabel.slice('Invite '.length, -' to connect'.length);
    const btn = p.locator(`dialog button[aria-label="${q(card.ariaLabel)}"]`).first();
    if (await btn.count() === 0) continue;

    await btn.evaluate(b => b.click());
    await p.waitForTimeout(1200);

    // Check limit
    if (await atLimit()) {
      limitHit = true;
      const d = p.locator('button[aria-label*="Dismiss"], button[aria-label*="Close"]').first();
      if (await d.count() > 0) await d.evaluate(b => b.click());
      break;
    }

    // The Connect click itself sends the invite now; older flows asked first
    const swn = p.locator('button:has-text("Send without a note")').first();
    if (await swn.count() > 0) { await swn.evaluate(b => b.click()); await p.waitForTimeout(800); }

    if (await atLimit()) { limitHit = true; break; }

    // Sent once the card's control turns into "Pending, click to withdraw invitation sent to <name>"
    if (await p.locator(`dialog [aria-label$="invitation sent to ${q(name)}"]`).count()) { connected++; await addSent(); }
    else failed.push(name);
  }

  // Scroll dialog to load more, then click "Load more" if visible
  await p.evaluate(() => {
    const dialog = document.querySelector('dialog');
    const header = dialog?.querySelector('header');
    if (header?.nextElementSibling) header.nextElementSibling.scrollTop += 800;
  });
  await p.waitForTimeout(1500);
  await p.evaluate(() => {
    const dialog = document.querySelector('dialog');
    Array.from(dialog?.querySelectorAll('button') || [])
      .find(b => b.textContent?.trim() === 'Load more')?.click();
  });

  const loaded = await p.evaluate(() => new Set(Array.from(document.querySelector('dialog')
    ?.querySelectorAll('a[href*="linkedin.com/in/"]') || []).map(a => a.href.split('?')[0])).size);
  const runTotal = await total();
  return { connected, total: runTotal, capped: runTotal >= cap, failed, skipped, limitHit, loaded };
}
```

Run this script again and again (it reads the cards afresh each time) until `limitHit` or
`capped` is true. `connected` counts the invites whose card turned into **Pending**, `total` is
how many invites this run has sent so far, `capped: true` means it reached `cap` (this week's 190
are used up),
`failed` lists anyone whose invite didn't go through (take a screenshot and say why in the
report), `skipped` is the running count of people in this modal whose title didn't match, and
`loaded` is how many people the modal holds.

When three runs in a row send nothing and `loaded` stays the same, the modal won't load more,
even when LinkedIn has more suggestions. Run step 4 again: it reloads the page and opens a fresh
modal, usually with about 12 new people. Keep going batch by batch until step 4 doesn't find the
section, a whole batch sends nothing, the limit is hit or the run is capped.

#### Keyword matching

Match keywords **case-insensitively** against the profile link's full text content (which includes both name and title). The link text format is typically: `NAME NAME TITLE`.

Match on a **leading word boundary** (`\b` + keyword), **never** a naive substring (`includes`). Short keywords like `hr` otherwise match inside ordinary words and names: `hr` is a substring of "t**hr**ough" (extremely common in headlines: "…driving success **through** data…") and of names like "Su**bhr**ajyoti Patra", which sends large numbers of off-target invites. A leading word boundary still catches "**HR** Specialist", "**HR**BP", "**Talent** Acquisition", "**People** Operations", plurals, etc.

#### Detecting the weekly limit

After each connection attempt, check `document.body.innerText` for text matching `/invitation limit|weekly limit/i`. If found, stop immediately.

### 6. Report summary

When done (limit hit, run capped or no batches left), close your tab. Save the total invites sent
(the last `total`) to the run history, even when it's 0, then commit the history and push it:

```bash
bun <skills dir>/linkedin-connect/connections.ts linkedin-grow --sent <total sent>
git -C <skills dir> commit -m "Log a linkedin-grow run: <total sent> invites sent" -- linkedin-connect/connections.ndjson
git -C <skills dir> push
```

If the push is refused because `origin` moved, run `git -C <skills dir> pull --rebase` and push
again. Then report:

- The connection count at the start (step 3's line)
- Total connections sent
- Total people skipped (title did not match): the last `skipped` of each batch, added up
- Whether the weekly limit was hit
- Whether the run stopped at `cap`, with this week's 190 used up
- Whether the run stopped because LinkedIn didn't show the location's section
- Anyone in `failed`, and any errors or unexpected behaviour

## Notes

- Do **not** click "Add a note": always use "Send without a note".
- Do **not** interact with "Pending", "Message", "Follow", or "View profile" buttons.
- The two LinkedIn skills stop at 190 invites a week together (`WEEKLY_CAP` in linkedin-connect's
  `connections.ts`, weeks from Monday): LinkedIn's weekly limit is about 200, and the user sends
  a few invites by hand.
- The people are shown inside a **modal dialog** opened by "Show all", not on a separate page.
- The modal is a native HTML `<dialog>` element. Use `document.querySelector('dialog')`, **not** `[role="dialog"]`.
- Connect buttons inside the modal: `button[aria-label*="Invite"][aria-label*="to connect"]`.
- The scrollable content container is `dialog > div > header + div` (the sibling of `<header>` inside the dialog).
- If a Connect button opens a dropdown with "Connect" as one of the options, select "Connect" from the dropdown, then send without a note.
- Clicking **Connect** in the modal sends the invite straight away (November 2026), with no "Send without a note" prompt, so the script counts an invite as sent by its card turning into **Pending**.
- Click with `locator.evaluate(b => b.click())`, never `locator.click()`. After about 90 invites the grow page stops rendering: Playwright's clicks then time out waiting for the button, and screenshots hang on "waiting for fonts to load", but clicks made inside the page still work.
- Take a screenshot if something unexpected happens.
