# Upload-time pipeline

This describes how an uploaded Excel file becomes a table of fillable, validated
requests, and where to make changes when field behavior needs to change. The
underlying spec/notes this was built from are in [`ruls.txt`](../ruls.txt) — this
doc is the maintained, structured version of that; `ruls.txt` itself is left as-is.

## Flow

```
Excel file
  -> excel-parser.js: raw column extraction + simple deterministic fixes
       (padding, date normalization, whitespace normalization, amount->number)
  -> pipeline.js collectMappingQueue(): resolve every categorical value
       (city, budget type, item, birth country, family classification,
       budget source) against saved mappings, then an exact site option (the Excel text already is a site value);
       there are no built-in Excel→site maps — anything else is asked once and saved.
       Anything still unresolved becomes ONE queue entry per unique value
       (not per row) for the operator to answer once.
  -> operator answers the batched queue (popup.js mapping section) - or skips,
       leaving affected rows `needs-mapping`
  -> pipeline.js buildRow(): pure, synchronous fix + validate per row, using the
       now-resolved mapping cache. No async calls, no per-row prompts.
  -> pipeline.js buildRequests(): row -> one or more fillable "requests"
  -> session.requests is what popup.js/content.js actually iterate and fill
```

Re-uploading (to fix a row): edit the cell in Excel, re-upload the same file.
`rowKey`/`requestId` are scoped to the file (`fileIdOf` = the file name — not size or
a hash, since even a one-character edit changes an xlsx file's saved byte size, and
keying on that would make every fix look like a new file and defeat the merge), so
the pipeline re-parses everything, re-validates the changed row, and merges by key —
rows/requests that already had steps filled keep that progress; the row that changed
gets fresh `fields`/`status` from the new data. Uploading a genuinely different file
that happens to share a name would incorrectly merge against it — an accepted
trade-off given the supported workflow is "edit and re-upload the same file".

## Field table

Source: `extension/shared/pipeline.js`, `FIELD_PIPELINE`. Edit that array to change
any of this — it's the single place fix/validate logic lives.

| Output field | Excel source | Fix | Validate | Step |
|---|---|---|---|---|
| idNumber | תעודת זהות | pad to 9 digits | must be 9 digits | 1 |
| lastName / firstName | שם משפחה / שם פרטי | trim/normalize; empty → `ישראלי` / `ישראל` | required | 1 |
| gender | מגדר | trim/normalize; empty → `זכר` | required | 1 |
| sector | מגזר | empty → `יהודי`; **mapped** (exact site option resolves as-is) | required (resolved) | 1 |
| ministryFileExists | (constant) | always `כן` | – | 1 |
| mutavKnowledge | (constant) | always `כן` | – | 1 |
| maritalStatus | מצב משפחתי | empty → inferred from נפשות (1 → `רווק/ה`, else `נשוי/אה`); **mapped** (exact site option resolves as-is) | required (resolved) | 1 |
| householdSize | נפשות | first number in the cell; empty/0 → inferred from the resolved marital status (married → 2, else 1; both empty → 2) | must be > 0 | 1 |
| holocaustSurvivor | ניצול שואה | explicit כן/לא (yes/no) wins; empty/unrecognized → `כן` for the ניצולי שואה budget, else `לא` | – | 1 |
| birthDate | תאריך לידה | normalize to DD/MM/YYYY; empty → `01/01/2000` | must be a real date | 1 |
| street / building | רחוב / בנין | trim/normalize; no commas (the site refuses them: a part that only repeats the city is dropped, other commas become spaces); both optional (empty → left as-is on the site) | – | 1 |
| citySearch | שם הרשות | empty → the logged-in account's city (`accountCityFromSources`: from the home-page budget sources read via "קרא יתרות", matched to the Settings source lists or to a city name in the source name); unknown → row invalid, never prompted; **mapped** (city), falls back to `getCitySiteSearch` | required (resolved) | 1 |
| settlement | ישוב | only when city is מטה בנימין | required if מטה בנימין | 1 |
| birthCountry | ארץ לידה | empty → `ישראל`; **mapped** (exact site option resolves as-is) | required (resolved) | 1 |
| familyClassification | נפשות (effective) + מצב משפחתי | **mapped**, falls back to `inferFamilyClassification` | required (resolved) | 1 |
| mobilePhone / homePhone | טלפון נייד | `routePhone`: +972/00972/972 prefix → local 0; pad to 10 digits — if `05` → mobile (10 digits); else → home padded to **9** digits, and if that doesn't start with a valid area code (02/03/04/08/09) it becomes the placeholder `020000000` | one of the two has a value | 1 |
| budgetType / budgetLabelIndex | סוג תקציב | **mapped** to CATALOG label index | required (resolved) | 2 |
| item / itemSelector / itemMaxPrice | פריט | empty → `מזון (סופר,מכולת,ספק מזון)` (exact catalog name, in every budget); **mapped** to a catalog item name; max price from catalog-data.js | required (resolved) + must exist in the row's budget | 2 |
| budgetSource | סוג תקציב + שם הרשות | **mapped**, keyed by budget type + city | required (resolved) | 3 |
| amount | סכום סיוע בש"ח | to string | must be > 0 | 3 |
| reason | נימוקים לאישור | trim/normalize; empty → `עזרה` | – | 3 |
| supplier | (constant) | always `אש"ל חב"ד ירושלים` | – | 3 |

**Empty-cell defaults** live in `EMPTY_DEFAULTS` (`extension/shared/config.js`) and apply only
to an EMPTY cell; a non-empty wrong value still goes through mapping/validation. Every field
filled from a default/inference is listed in `fields.defaulted` (and shown on the row in the
side panel). On MUTAV the content script keeps the value the site already shows after the
ID lookup (an existing beneficiary) for those fields, and types the default only into a
field the site left empty. Rows with a name but no ת.ז. are skipped and reported in the log
(`parsed.droppedNoIdRows`).

"**mapped**" fields go through the batched operator-taught mapping store
(`extension/shared/mappings.js`) — view/edit/delete them any time in the extension's
Settings page; the side panel's "🔄 רענן" re-reads the file (same path on disk, via the
stored File System Access handle in `shared/file-handle.js`) and re-runs the whole load -
home page, balances, catalogs, mapping questions - keeping the progress.

### Categories (picklists) for mapped fields

Every mapped field's operator-facing suggestion list is `HARDCODED_SUGGESTIONS[type]`
(a small built-in starting list — empty for `item`/`budgetSource`, since those have no
fixed site enum) unioned with a `categories` list stored in `chrome.storage.local` that
anyone can edit any time in Settings → "קטגוריות". `saveMapping()` automatically adds
whatever site value was just chosen to that stored list, so `item`/`budgetSource`
become real categorical picklists purely through use — the first time an item is
mapped it's free text, every time after that it shows up as a suggestion, for any row.
Built-in values can't be removed from Settings (no ✕ shown for them); only
operator-added ones can.

## Item selectors and price limits

The catalog only renders items after a budget type is picked, and each item is its
own DOM element — there's no single shared selector. Which items exist per budget and
their "מחיר מירבי" (max price) live in the generated
[`catalog-data.js`](../extension/shared/catalog-data.js) (see the "Catalog" section
below). Operators can additionally capture a DOM selector / price override at runtime
via the "לכוד סלקטור" button next to an item mapping in Settings (arms a one-time
click-to-capture on the FormTitan tab, then optionally prompts for the max price);
these are stored in `chrome.storage.local` (`getItemMaxPrice`/`setItemInfo` in
`mappings.js`). Items are normally matched by searching the catalog and clicking the
result rather than by a fixed selector (`content.js`'s `fillCatalogPage`).

Clicking an item always navigates straight to the WhoHowM page, so a click's success
is verified by actually *arriving* there (`waitForWhoHowMPage` checks for the
`whohowm` page type specifically, not just "no longer catalog" — a transient DOM
blip during re-render can otherwise look like a false-positive navigation) rather
than assumed from "an element was found and a click event fired".

**Search first, then click a fixed "first result" index - not any specific item's
own id.** The catalog is rendered by a column repeater (`data-ft-repeat-col` on its
root, e.g. `#s287`), and each item's own DOM id includes a per-render instance suffix
(e.g. `#e290_44`) that's tied to render/layout position - observed in practice to
change between two consecutive fills of the *same* row (the budget being re-clicked
each time re-rendered the item list), and it may also depend on how many columns the
layout renders (viewport width, item count for that budget). Rather than trying to
identify one item among many, `clickCatalogItem` types the item's display text into
the catalog's item search box (`selectors.step2.itemSearch`, default `#e421`) and
then requires a **unique match** before clicking: after the wait it counts the
visible item cards (`visibleRepeaterItems`) and only proceeds if exactly one remains
(or, if several substring-matches appear, exactly one whose caption is an exact match
via `cardHasExactItem`). Zero results means the search found nothing; many results
mean the search didn't narrow down (or silently didn't run) - both fail with a clear
Hebrew reason rather than clicking a guess. If search isn't configured or doesn't work, it falls back
to text-matching the rendered catalog (still layout-independent, just less precise
than a filtered single result), then the captured selector as a last secondary check
(see item-catalog.js), then the item's whole repeater cell
(`ft--st-placeholder`/`repeatPlaceholder`/`droppable`) as a broader fallback - every
attempt is verified the same way (see below).

Both waits the operator flagged are explicit: `searchForItem` waits for the search
box to actually exist (`waitForElement`, since it only renders after the budget is
picked) before typing, then waits `settings.searchWaitMs` after typing for the
filtered results to render before clicking.

`fillCatalogPage` always (re-)clicks the budget label on every fill attempt - an
earlier version tried to skip that click when the item already appeared rendered,
to avoid re-render churn invalidating the item's captured selector, but that
assumption turned out to be wrong for this site (items can appear present
regardless of budget selection) and it ended up skipping the real, working budget
click. Removed; `isVisible()` was still worth hardening to check actual CSS
visibility/display/opacity up the ancestor chain (not just bounding-box dimensions,
which stay non-zero even for `visibility:hidden` elements) since `collectOptionElements`
relies on it elsewhere.

Within the located card, `clickCatalogItem` tries several candidate elements in
order (the `.pointed`/cursor:pointer image wrapper, its `<img>`, then the card
container itself) since it's not certain which one carries FormTitan's navigation
handler - each verified by an actual page transition, with a short per-candidate
wait. The reported failure reason lists exactly which elements were clicked, by
strategy and id (e.g. `search:pointed#e290_0, search:img, search:card#s287-Col1i0`),
so a stalled fill's log pinpoints what to look at next rather than needing to guess.

Clicks are simulated by `dispatchClick`, which fires the full pointer+mouse sequence
(pointerover → pointerdown → mousedown → focus → pointerup → mouseup → click) at the
element's real center coordinates - `(0,0)`-defaulted synthetic events were being
ignored/treated as drags by this drag-and-drop-capable UI. If even this can't drive
the item click (while a manual click works), the remaining gap is `event.isTrusted`,
which no DOM dispatch can fake - that would require driving input via the Chrome
DevTools Protocol (`chrome.debugger` + `Input.dispatchMouseEvent`).

## Waiting for the site (`idLookupWaitMs` / `searchWaitMs`)

Three points depend on how fast the site responds, and each **polls and continues the
moment it's ready** - the configured number is a ceiling on how long to keep watching, not
a fixed pause, so raising it costs nothing on a fast load:

1. **After the ת.ז. search (stage 1)** — `waitForLookupComplete` watches שם משפחה until it
   fills in (existing מוטב) or becomes editable (a new one). Two guards keep it from
   declaring victory too early, which is what a slow lookup used to hit: a ~1.2s grace
   period before the first read (the details fields keep their pre-search state, often
   already editable, for the first instants after the click), and the ready state must hold
   for two consecutive reads so a mid-render frame doesn't look finished. The configured
   `idLookupWaitMs` is floored at 12s in the content script - it's a watch, so a short
   setting only ever cuts a slow lookup off early.
2. **After choosing the budget (stage 2)** — `selectBudget` gives each of its three click
   targets 5s of `waitForCatalogRendered`, then keeps watching for a further 15s after the
   last one. The clicks have all landed by then, so a big catalog that renders slowly is
   just slow, not a failure.
3. **After a lookup search (stage 3, supplier)** — the results table is polled
   (`waitForLookupRows`) up to `max(searchWaitMs × 4, 12s)` instead of being read once after
   a fixed sleep; the deadline is shared across pages so a slow lookup can't multiply into a
   per-page wait. The selected value is likewise polled for ~3s afterwards, since the widget
   saves and re-renders before the field shows it.

Defaults moved with this: `idLookupWaitMs` 4000 → **12000**, `searchWaitMs` 1500 → **3000**,
and Settings accepts up to 30s for both. An operator who had already saved the old values
keeps them (they're merged over the defaults) - except for the stage-1 floor above.

## Budget source (`#e424`): pick from the list, don't search

The "בחירת מקור תקציבי" widget has a search box and a "חיפוש" button, but the button
doesn't filter its list on this form - typing a source name and searching just left the
full (or an empty) list behind, so the fill never found its row. `fillMuiLookupField`
therefore takes a `skipSearch` option (passed for `budgetSource` only, in
`fillWhoHowMPage`): it skips the search box entirely, waits for the widget's own rows to
render, and picks the matching one out of the handful of sources listed. Up to 6 pages
are scanned via the table's next-page control, in case a list doesn't fit on one page.

Rows are matched by `lookupRowScore`: **3** = exact, **2** = one string contains the
other, **1** = fuzzy word overlap, and the best-scoring row wins. The grading matters
because source names differ only in their *prefix* - "אזרחים ותיקים תכנית סיוע חומרי
בני ברק 2026" and "סיוע חירום למשפחות תכנית סיוע חומרי בני ברק 2026" share everything
after it - so a first-hit-wins loose match could file a request against the wrong
budget. If several rows tie at an inexact score, the step fails with the tied names in
its reason instead of clicking a guess; if nothing matches, the reason reports how many
rows were scanned. Both show up in the side panel's fill log.

### Balance guard at fill time

Each row in that widget also shows the source's **"יתרה לניצול"**, so the matched row is
checked against the request's amount before it's selected (`opts.minBalance`). The rule is
the allocator's own (`allocateSources`): a source is never drained below 1 ₪, so covering
an amount needs `balance - amount >= 1`. If it doesn't, the source is *not* selected, the
stage returns `insufficientBalance` and stops right there - no amount, no supplier, and
`allFieldsOk` false means the popup marks stage 3 FAILED and never clicks submit. The
balance and the shortfall are logged in Hebrew in the side panel.

At planning time the same reserve can leave a row short by just that shekel (a 400 ₪ row
from a source holding exactly 400 goes in at 399). That leftover is **not** turned into an
out-of-budget request - a 1 ₪ request would never be filed and only sit in the list. When a
funded row's leftover is no more than the shekels its sources held back, it's dropped and
the request carries `reserveShortfall` (shown in the list as "-1 ₪ נשאר במקור"). A larger
leftover is a real gap and stays out of budget, whole. Sessions planned before this keep
their old 1 ₪ out-of-budget requests on rows already submitted; `planRequests` drops them
on the next file load.

This is the live, last-line check. The planning-time equivalent is `allocateSources`,
which splits/flags requests from the balances snapshot read off the home-page table -
this one catches a snapshot that has gone stale since (another operator spending from the
same source, a fill earlier in the same batch). A balance cell that can't be parsed never
blocks the fill.

### Amount: typed, committed, verified

The amount (`#e305`) is filled last, by `fillAmountField`: focus, type it per keystroke,
then a bubbling `focusout` - the event the site commits the field on (see `retouchField`).
A one-shot value set with a synthetic `blur` is not enough: the page then shows our number
while the form keeps its earlier amount and submits that (seen live as 2200 typed / 1500
saved, 2000 typed / 1000 saved, with the log still reporting the typed amount). After
typing, the field is read back and the fill retried up to 3 times if it shows anything else.

Right before clicking "שלח", `CLICK_NEXT` reads the field once more against the request's
amount (`expectedAmount`). If the site changed it since, it is typed again.

### On-the-fly split at a site cap

If after all that the field still holds a **lower** positive amount than ours, the site is
capping it (for example an item cap raised or lowered since `catalog-data.js`).
`siteCappedAmount` says so, and the request is submitted at that cap. Once it's in,
`splitRequestAtSiteCap` turns the rest into new requests of at most the cap each (same row,
same budget source, ids `${requestId}~cap${k}`). They're inserted into the same request list
right after the current one, so a running batch fills them next. Example: 2200 wanted, site
holds 1500 → 1500 is submitted and a 700 request is added. This works whether the cap shows
at fill time or only in the last check before "שלח". An empty, zero or *higher* amount is
not a cap: then nothing is submitted and stage 3 fails with both amounts in the log.

Marking the capped request done and inserting its remainders is a single save, so a panel
closed mid-way can't leave one without the other. A running batch fills the remainders it
created even when its filter (e.g. "רק שנכשלו") wouldn't match a fresh pending request.

**Re-uploading the same file** (`planRequests`): a row with any submitted request is never
re-planned - all its requests, including on-the-fly remainders and their progress, are kept
verbatim, and its unfilled ones keep their amount reserved from the budget pool. So a split
row comes back as e.g. 1500 (done) + 700 (pending), not 2200, however many times the file is
loaded. (A *different* file name is a different file: loading it asks to confirm and starts
over, re-planning everything - including rows already submitted.)

The supplier lookup still uses the search path - its modal search works.

## Catalog: item existence, prices, and splitting

[`extension/shared/catalog-data.js`](../extension/shared/catalog-data.js) is generated
by [`scripts/gen-catalog-data.mjs`](../scripts/gen-catalog-data.mjs) from the six
[`extension/catalogs/*.txt`](../extension/catalogs) files (one per budget). It maps
`budget label -> { item name: מחיר מירבי }` (price `null` = listed but no limit). Edit
the `.txt` files and re-run `node scripts/gen-catalog-data.mjs` to update it.

**On every file load** (side panel, before any row is validated) the extension asks the site for
each budget's full item list - the same `get/sfmapping` read the site sends when a budget is
chosen (`buildCatalogListRequest`: elemUID `5426e44a…`, the s287 repeater's fixed row/child
GUIDs, budget in the picklist spelling, so של"מ is sent as `שלמ`) - via [`catalog-sync.js`](../extension/shared/catalog-sync.js).
It needs the 🔑 login session and an open site tab. A budget whose answer parses and whose items
all belong to it is stored in `chrome.storage.local.siteCatalogs` and overrides that budget's
built-in list (`setCatalogOverrides`); a budget that fails - or every budget, with no session -
keeps the last fetched (else built-in) list, and the log says so. The log lists only what
changed (added / removed / re-priced items). "🔄 רענן" does the same on demand (e.g. after logging in,
when the file was loaded without a session) as part of re-loading the file.

**From a saved response (repo files):** to refresh a budget straight from the site, save the CATALOG item-list response (DevTools →
Network → the `get/sfmapping` call that lists the items after choosing the budget) and run
`node scripts/import-catalog-response.mjs "<budget>" <response-file>` (budget as in the
`.txt` file name, e.g. `שלמ`). It rewrites that budget's `.txt` and regenerates the data.

It drives three things:
- **Item categories** — `catalogItemNames()` (every distinct item across budgets) feeds
  the item picklist (`HARDCODED_SUGGESTIONS.item`); an Excel item exactly matching a catalog
  name resolves to itself (`exactSiteOption`).
- **Item-in-budget validation** — `buildRow` flags a row `INVALID` (error on the `item`
  field) when the resolved budget is a known catalog budget but the resolved item isn't
  in it (`budgetHasItem`). This is a cross-field check, run after both are resolved.
- **Splitting** — `row.fields.itemMaxPrice` is set from `catalogMaxPrice(budget, item)`,
  and `buildRequests` splits an over-limit amount into chunks of at most that price (see
  below). A `null` price means no limit → no split.

## Request splitting (`buildRequests` / `buildAllRequests`)

`splitAmount(total, maxPrice)` chops a total into chunks no larger than the item's
per-budget limit — e.g. 900 with a 500 limit → `[500, 400]`. `buildRequests(row)` turns
each chunk into its own request with all other fields identical; `requestId` is
`${rowKey}::${chunkIndex}` where `rowKey = fileId::idNumber::excelRow`. Because the split
is deterministic from `(amount, limit)`, re-uploading the same file reproduces identical
requestIds, so `mergeRequestsOnReupload` still matches each chunk and preserves its
per-step progress. `buildAllRequests(rows)` orders every row's primary chunk (`::0`) in
row order first, then appends the overflow chunks (`::1`, `::2`, …) at the end, so a
split "adds the same row again at the end" rather than interleaving. Requests carry
`splitIndex`/`splitCount` for the "חלק k/n" label in the row list.

## Two seams for known future work

- **Transport** (`content.js`): it's a DOM-fill adapter — it receives a `request.fields`
  object (plain data, no DOM handles) via the `FILL_STEP`/`CLICK_NEXT`/etc. message
  contract and manipulates the page. A future GET/POST-based adapter would implement
  the same message contract against the same `fields` shape; `pipeline.js` and
  `popup.js` would not need to change.

## Log download

The log card at the bottom of the side panel has a "⬇ הורד יומן" button that writes the
persisted fill log (oldest line first) as a UTF-8 text file.
