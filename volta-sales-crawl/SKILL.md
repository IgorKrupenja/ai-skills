---
name: volta-sales-crawl
description: Crawls all Endover Volta apartment buildings (Uus-Volta, Tööstuse 47, Mootori 2, Krulli 10 / Volta Skai), counts sold vs unsold apartments per building and per apartment type, and presents the results as tables. Overall stats are given in two flavours: WITH and WITHOUT Volta Skai (Krulli 10). Saves every flat's status and price on each run, so it can also answer which specific flat sold, got booked or changed (e.g. "which flat sold in UV 10/3?").
allowed-tools: Bash, Read
---

# Volta Sales Crawl Skill

Report **sold vs unsold** apartments across all Endover Volta buildings (overall, per
building, and per apartment type by rooms), WITH and WITHOUT Volta Skai (Krulli 10).

> **Always use the ESTONIAN site** (`endover.ee/volta/<project>/majad/…`, `voltaskai.endover.ee/maja/…`),
> never the English `/en/` pages, for crawls and for ad-hoc look-ups of a flat. Igor has seen
> the English version carry listing errors more than once, from before this skill existed.
> Example: it lists UV 10/2 PH12 twice, sold plus a stray copy "for sale" at €964,900. The
> Estonian page lists it once, as sold.

## How to run

```bash
bun "${SKILLS_DIR:-$HOME/.claude/skills}/volta-sales-crawl/volta.ts"
```

`volta.ts` (Bun, no dependencies, no browser) does the whole job: fetches each
building's public apartment table, parses the **server-rendered HTML**, classifies every
unit, aggregates, diffs against the previous run, prints the markdown report, and appends a
record to `history.ndjson`. **Present its output as-is.** Add `--dry-run` to crawl + report
**without** writing history.

## What it crawls (reference)

Canonical building list (the source of truth is the selection page
<https://endover.ee/volta/volta-residentsid/maja-valik/>):

| Page (`endover.ee/volta/…/?status=all`) | Building(s) |
| ---- | ----------- |
| `volta-residentsid/majad/uus-volta-6-1` | **UV 6/1, 6/2, 6/3**: one **combined** table, split by the `Maja` column (crawled once) |
| `volta-residentsid/majad/uus-volta-8-1` … `8-3` | UV 8/1, 8/2, 8/3 |
| `volta-residentsid/majad/uus-volta-10-2`, `10-3` | UV 10/2, 10/3 |
| `volta-villa/majad/toostuse-47` | Tööstuse 47 (Villa) |
| `volta-hub/majad/mootori-2` | Mootori 2 (Hub) |
| `voltaskai.endover.ee/maja/krulli-10` | Krulli 10 (Skai) |

The endover.ee pages hide sold flats by default, hence `?status=all`. The list lives in `BUILDINGS`
in `volta.ts`; edit there if a building is added/removed.

## How it classifies (reference)

Per row, the **`Hind` (price) column** decides status: `Müüdud` → `sold`; a `€` price →
`available`; exact `Broneeritud` → `booked` (reserved); `Küsi hinda` → `request` (price on
request); blank → `other`. **Unsold = everything not sold** (available + booked + request +
other). Apartment type comes from the rooms column, headed `Tube`, `Ruumid` or `Toad` depending
on the page (`1`–`6`, with `1.5` rounded up, else `Commercial/other`). Hub gives no room count for
12 sold units that used to have one, so they count as `Commercial/other`. The trailing `Broneeri`
button column is a CTA, not a status: only the `Hind` column is read.

A flat number listed **twice in one building** is a site error and is counted once, keeping
the sold row, with a ⚠️ line in the report. The Estonian pages have had no duplicates; the
English UV 10/2 PH12 above was the known case. Footnote stars in flat numbers (`1 *`,
`B30 *`) are stripped.

## Output

Overall (WITH + WITHOUT Skai), per building (UV ascending, then Skai / Hub / Villa), per type
(WITH + WITHOUT Skai), a reconciliation check (per-building total == per-type total == overall),
and a "changes since last run" diff. The diff shows the aggregate deltas, then **every flat that
changed status**, e.g. `UV 10/3 #16 (3-room, 84.5 m², floor 3): available 429 900 € → sold`,
including available → booked and flats that appear in or drop out of the tables. It also flags
**a flat number that now names a different unit** (its floor changed, or its size by over
10%), whatever its status, e.g. `Krulli 10 (Skai) #B4: replaced by a different unit:
commercial/other, 436.9 m², floor 1, price on request → 3-room, 54.7 m², floor 2, available
324 900 €`. Balcony, room-count and smaller size edits are corrections, not shown. History is
`history.ndjson` (append-only, one JSON record per line, next to `volta.ts`).

## Per-flat history (for "which flat…?" questions)

Every record from `2026-09-26T10:08:04Z` onward has `units`, a snapshot of every flat:
`{building: {flat nr: {floor, rooms, m2, balcony, status, price, old_price}}}`. `rooms` is
missing for commercial/other units. `price` and `old_price` (the struck-out pre-discount price)
appear only while a flat is `available`. Answer questions about specific flats from these
snapshots, not from the aggregates. Examples: which flat sold, when #16 sold, what it was last
listed at, whether prices dropped. Older records only have aggregates.

A flat number doesn't always name the same unit, so check floor, rooms and m² before reading one
number's timeline as one flat. On 2026-11-17 Skai renumbered its commercial units (K79, K133,
T2, …), reused B4, B6, B7 and B8 for new flats on floors 2 and 3, and dropped sold #133 and #134
as sold #132 grew from 142.4 to 341.8 m². By 2026-12-24 its commercial T13 had become flat #13.

Hub was renumbered by 2026-12-24, when endover.ee moved to a new site: plain numbers gained a letter
(#13 is now B13; #6, #9 and #11 are K6, K9 and K11), and B7 and B8 became K7 and K8. The new table
also has eight units the old one left out: 44 to 48, K10, S1 and T1.

Records up to `2026-09-26T10:08:04Z` were crawled from the English pages, and later ones from
the Estonian pages. The switch didn't change any saved flat: all 347 matched on every field.
Only records before `10:08` count 13 flats in UV 10/2, because they include the stray PH12.
Timeline of one flat:

```bash
jq -c 'select(.units) | [.ts, .units["UV 10/3"]["16"]]' "$HOME/.claude/skills/volta-sales-crawl/history.ndjson"
```

## Notes

- All pages are **public**: no login, no env vars, no browser.
- If a page layout changes and the parser can't find a rooms + `Hind` header or an `Nr`
  column, `volta.ts` exits with an error naming the URL: fix the parser there.
- Sold flats stay listed, so a building with under 75% of the previous run's flats means a page or its
  default filter changed. `volta.ts` then exits without a report and saves nothing: fix the page's
  URL or the parser.
- This skill used to drive a headless browser; it's now plain HTTP + HTML parsing because the
  apartment tables are fully server-rendered.
