# FormTitan API protocol (verified live)

Verified on 2026-12-21 by recording two full manual submissions in the browser (every request
and response of the MUTAV → CATALOG → WhoHowM flow) and then sending the same calls with plain
`fetch`, ending in real, accepted requests. The implementation is `extension/shared/ft-direct.js`.
**No secrets are in this file.**

## What the earlier (guessed) version got wrong

| Assumption | Reality |
|---|---|
| `data.list` key is a random uuid | It is the **binding id of the rule** being run. A random key returns `data: {}` with status success - which is why the old dry run "found nothing". |
| Need our own SMS login to get tokens | The site keeps both tokens in its own `localStorage` (two 704-hex values under obfuscated keys whose length equals the header name's: 21 → `kbgr8jmwl3r1ffbw3nilg`, 22 → `tc4gftmj5twjryy3bxcbqs3n`). Any tab of the logged-in site can send calls. |
| Account id must be scraped from traffic | It is in the page: `<script id="__FT__STATIC__">` JSON → `svParams['ec14481b-…']`, together with the operator's name/phone/email that the final push carries. |
| `guid` (page token) needed | Also in `__FT__STATIC__` (`guid`), but none of the calls we use need it (`guid: null` works). |
| `sfAuthHash` header needed | Not sent by the site on most calls; not needed. |
| `fturl` must match the page | Any site page URL works; we send the home page URL. |

## Calls (base `https://ifcjil.formtitan.com/webprojects/`)

Reads: `POST get/sfmapping`, JSON `{"data":{"list":{<listKey>:{…}},"ruleUID":null,"guid":null,…}}`.
Writes: `POST push/sfmapping`, multipart `elemUID, ruleUID="undefined", actionRuleId, nodeId, state (JSON), list ({<listKey>:{}})`.
Keys use `#-#` in reads/responses and `##` in push `state`; every `param##X` in a push is
accompanied by `prot_X: ""`.

| # | Purpose | listKey | elemUID / extra | Key output |
|---|---|---|---|---|
| 1 | ID lookup | `53147b83-…` | `e2847` | person fields `view:p43#-#p43:eNNN`, contact id `param#-#ce55f641-…` (empty = new person) |
| 2 | Aid this year | `3b3363c3-…` (by contact id) | `e2847` | `pageParam#-#p298:7dfa15c5-…` |
| 3 | Save beneficiary (**write**) | `6b52ea17-…` | push `e238`, rule `4316add2…`/`fd5ea8e4…` | `data[listKey]` = contact id (new id for a new person) |
| 4 | Catalog of a budget | `0a9e856c-…` + child `81aa73d3-…` | `5426e44a-…` | per item: id `a10…`, category, max price, **price row `a3k…`** |
| 5 | Budget source | `f6ca8166-…` (account, date, budget) | `e424`, `processRule:"action"` | source id `a3V…`, text, balance (arrays when several) |
| 6 | Source details | `d9540694-…` (source id, household size) | `954afa2e-…` | plan `a0R…`, type, end date, per-beneficiary cap |
| 7 | Supplier search | `dafc24fa-…` | `e304`, `processRule:"action"` | supplier ids `a11…` + names |
| 8 | Submit (**write**) | `5f404d3c-…` | push `e361`, rule `a55b6b5e…`/`610bb09d…` | `data[listKey]` = request record `a1a…` |

The catalog child param `cd46524a-…` is the household flag: `"false"` (1 person) and `"true"`
(household) return different price rows (`a3k…`) - matching the per-person / per-household caps
in the budget's item sheet. The final push must carry the row that matches the beneficiary.

The site resolves the city from its text (`e229:ft_text`); a new beneficiary needs nothing else.

## Not verified yet
- של"מ: the extra "בחירת אוכלוסיה" dropdown is assumed to be `e1843:ftListValue` (it is sent
  empty for other budgets). Test one של"מ request before a batch.
- מטה בנימין: `e233` (settlement) is sent as text, untested.
- Whether calls work from the extension's service worker with no site tab at all. The background
  run therefore opens its own site tab (not focused) and sends from inside it.

## Several cities at once (dashboard, v1.40)

- Each city logs in on its own (smart-v SMS flow). Right after its verify call - while the
  browser's cookie login is that city's - the home page is fetched once and its `svParams` are
  kept with the city's tokens (`chrome.storage.local.cityAuth`). Every later call of that city
  sends its own tokens and `svParams`, whatever the browser's site tab is logged in as.
- Safety check before a city is kept: `svParams[a5193b3f-…]` (operator id number) must equal
  the city's login id, and no other city may have the same account (`ec14481b-…`).
- **Assumption to verify live:** calls are authorized by the token headers alone, so a later
  login of another city (which replaces the browser cookie) does not end an earlier city's
  session. If it does, the city's calls fail with an auth error and the card asks to log in again.
- Request list for the check: the list call is learned once from the site's own Aid_list page
  (background tab, recorder hook) and replayed per city with every page value swapped for the
  city's (`buildListReplay`).
