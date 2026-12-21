/**
 * Upload-time pipeline: raw Excel row -> validated, site-ready row -> fillable requests.
 *
 * This is the single place to edit when a field's fix (normalize/map) or validate
 * behavior needs to change. See docs/PIPELINE.md for the full field table and the
 * reasoning behind the `rowKey`/`requestId` split.
 */
import { normalizeText, normalizeCity, normalizeIdNumber, normalizeBirthDate, isValidBirthDate } from './utils.js';
import { getCitySiteSearch, isMatehBinyamin, CONSTANTS, SHALAM_LABEL_INDEX, EMPTY_DEFAULTS as D } from './config.js';
import { resolveMapping, mappingKey, MAP_TYPES, getSuggestions, getItemMaxPrice, getAllMappings } from './mappings.js';
import { isCatalogBudget, budgetHasItem, catalogMaxPrice } from './catalog-data.js';
import {
  inferFamilyClassification,
  routePhone,
  resolveHolocaust,
  effectiveHouseholdSize,
  inferMaritalFromSize,
} from './inference.js';

export const ROW_STATUS = {
  READY: 'ready',
  NEEDS_MAPPING: 'needs-mapping',
  INVALID: 'invalid',
  // Money that no budget source in the row's list could fund (see allocateSources).
  OUT_OF_BUDGET: 'out-of-budget',
};
export const STEP_STATUS = { PENDING: 'pending', FILLED: 'filled', FAILED: 'failed' };

function required(reason) {
  return (value) => (value ? null : reason);
}

/** Excel text, or `fallback` when the cell is empty. */
function orDefault(value, fallback) {
  return normalizeText(value) || fallback;
}

// Source values (Excel text with the empty-cell default applied) for the categorical fields.
// Shared by `source` and `inferFallback`, so a defaulted value resolves exactly like a typed one.
const sectorSource = (raw) => orDefault(raw.sector, D.sector);
const maritalSource = (raw) =>
  normalizeText(raw.maritalStatus) || inferMaritalFromSize(raw.maritalStatus, raw.householdSize, D.maritalStatus);
const birthCountrySource = (raw) => orDefault(raw.birthCountry, D.birthCountry);
const householdOf = (raw, fields) => effectiveHouseholdSize(raw.householdSize, fields?.maritalStatus, D.householdSize);

/**
 * Which site-visible fields were filled from a default/inference because the Excel cell was
 * empty. The content script prefers the site's own value for these (an existing beneficiary
 * found by the ID lookup) and only types the default into a field the site left empty.
 */
function defaultedFieldsOf(raw, fields) {
  const empty = (v) => !normalizeText(v);
  const d = {};
  if (empty(raw.lastName)) d.lastName = true;
  if (empty(raw.firstName)) d.firstName = true;
  if (empty(raw.gender)) d.gender = true;
  if (empty(raw.sector)) d.sector = true;
  if (empty(raw.maritalStatus)) d.maritalStatus = true;
  if (householdOf(raw, fields).defaulted) d.householdSize = true;
  if (d.maritalStatus || d.householdSize) d.familyClassification = true;
  if (empty(raw.birthCountry)) d.birthCountry = true;
  if (empty(raw.birthDate)) d.birthDate = true;
  if (empty(raw.item)) d.item = true;
  if (empty(raw.justification)) d.reason = true;
  return d;
}

/** Hebrew labels for the "filled from default" note shown on a row. */
export const DEFAULTED_LABELS = {
  lastName: 'שם משפחה',
  firstName: 'שם פרטי',
  gender: 'מגדר',
  sector: 'מגזר',
  maritalStatus: 'מצב משפחתי',
  householdSize: 'נפשות',
  familyClassification: 'סיווג משפחה',
  holocaustSurvivor: 'ניצול שואה',
  birthCountry: 'ארץ לידה',
  birthDate: 'תאריך לידה',
  item: 'פריט',
  reason: 'נימוק',
  city: 'עיר',
};

function defaultOutputAs(field) {
  // mapType fields without a custom outputAs just want the plain site value,
  // not the {siteValue, labelIndex, selector} entry passed in as outputSource.
  return (outputSource) => ({ [field.key]: field.mapType ? outputSource.siteValue : outputSource });
}

/**
 * Identifies which uploaded file a row came from, so re-uploading a genuinely
 * different file never merges into a previous file's progress. Deliberately just
 * the file name (not size/hash): the supported "fix a row" workflow is editing a
 * cell and re-uploading the *same* file, which almost always changes the saved
 * file's byte size (xlsx re-compression) even for a one-character edit - keying
 * on size would treat every fix as a new file and defeat the merge entirely.
 */
/** An address cell without commas (the site refuses them), minus a part that is only the city. */
export function addressText(value, raw = {}) {
  const parts = String(value ?? '').split(/[,،]/).map(normalizeText).filter(Boolean);
  const places = new Set([raw.city, raw.settlement].map(normalizeText).filter(Boolean));
  const kept = parts.length > 1 ? parts.filter((p, i) => i === 0 || !places.has(p)) : parts;
  return normalizeText(kept.join(' '));
}

export function fileIdOf(fileName) {
  return normalizeText(fileName).toLowerCase();
}

export function rowKeyOf(fileId, rawRow) {
  return `${fileId}::${rawRow.idNumber || 'noid'}::${rawRow.excelRow}`;
}

/**
 * One entry per output field. `fix` runs for plain fields; `mapType` fields are
 * resolved ahead of time via collectMappingQueue()'s resolved-value cache instead
 * (never awaited here - buildRow() is pure and synchronous).
 */
const FIELD_PIPELINE = [
  { key: 'idNumber', step: 1, fix: (raw) => normalizeIdNumber(raw.idNumber), validate: (v) => (/^\d{9}$/.test(v) ? null : 'ת.ז. לא תקינה (נדרשות 9 ספרות)') },
  // Empty cells get the EMPTY_DEFAULTS value (config.js) - see defaultedFieldsOf for how the
  // fill prefers the site's own value for an existing beneficiary.
  { key: 'lastName', step: 1, fix: (raw) => orDefault(raw.lastName, D.lastName), validate: required('שם משפחה חסר') },
  { key: 'firstName', step: 1, fix: (raw) => orDefault(raw.firstName, D.firstName), validate: required('שם פרטי חסר') },
  { key: 'gender', step: 1, fix: (raw) => orDefault(raw.gender, D.gender), validate: required('מגדר חסר') },
  {
    key: 'sector',
    step: 1,
    // Categorical: an exact site option resolves as-is; any other wording is asked once and
    // saved as a mapping (no built-in variant guessing).
    mapType: MAP_TYPES.sector,
    source: sectorSource,
    validate: required('מגזר לא נפתר'),
  },
  { key: 'ministryFileExists', step: 1, fix: () => 'כן' },
  { key: 'mutavKnowledge', step: 1, fix: () => 'כן' },
  {
    key: 'maritalStatus',
    step: 1,
    // Categorical: an exact site option resolves as-is; any other wording is asked once.
    mapType: MAP_TYPES.maritalStatus,
    // Empty cell: inferred from household size (1 -> רווק/ה, else נשוי/אה).
    source: maritalSource,
    validate: required('מצב משפחתי לא נפתר'),
  },
  // Empty/0/non-numeric: inferred from the resolved marital status (married -> 2, else 1).
  { key: 'householdSize', step: 1, fix: (raw, fields) => householdOf(raw, fields).value, validate: (v) => (Number(v) > 0 ? null : 'מספר נפשות לא תקין') },
  // Placeholder - the final value depends on the resolved budget, so it's set after the loop
  // in buildRow (resolveHolocaust).
  { key: 'holocaustSurvivor', step: 1, fix: (raw) => normalizeText(raw.holocaustSurvivor) },
  {
    key: 'birthDate',
    step: 1,
    fix: (raw) => normalizeBirthDate(raw.birthDate) || D.birthDate,
    validate: (v) => (isValidBirthDate(v) ? null : 'תאריך לידה לא תקין'),
  },
  // The site refuses a comma in any address field ("רחוב אין להזין פסיק בשדות כתובת"). A part
  // that only repeats the city ("מבוא הדס, בית אל") is dropped; other commas become spaces.
  { key: 'street', step: 1, fix: (raw) => addressText(raw.street, raw) },
  { key: 'building', step: 1, fix: (raw) => addressText(raw.building, raw) },
  {
    key: 'citySearch',
    step: 1,
    mapType: MAP_TYPES.city,
    // An empty cell is filled with the account's city before the pipeline runs (fillEmptyCity).
    // If that city couldn't be determined, the row is flagged - never prompted/saved as a
    // mapping for "", which would silently apply one city to every future empty cell.
    skipIfEmpty: true,
    source: (raw) => raw.city,
    context: (raw) => ({ city: raw.city }),
    fallback: (raw, settings) => getCitySiteSearch(settings?.cities || {}, raw.city),
    validate: (v, raw) =>
      v ? null
      : normalizeText(raw.city) ? 'עיר לא נפתרה'
      : 'עיר חסרה באקסל ועיר החשבון לא זוהתה – התחבר ולחץ "🔄 רענן" (או מלא את העיר באקסל)',
  },
  {
    key: 'settlement',
    step: 1,
    // Decided on the RESOLVED city (citySearch), so a mapped spelling of מטה בנימין counts.
    fix: (raw, fields) => (isMatehBinyamin(fields.citySearch) ? normalizeText(raw.settlement) : ''),
    outputAs: (value, raw, fields) => ({ settlement: value, needsSettlement: isMatehBinyamin(fields.citySearch) }),
    validate: (value, raw, fields) => (isMatehBinyamin(fields.citySearch) && !value ? 'ישוב חסר (מטה בנימין)' : null),
  },
  {
    key: 'birthCountry',
    step: 1,
    mapType: MAP_TYPES.birthCountry,
    source: birthCountrySource,
    validate: required('ארץ לידה לא נפתרה'),
  },
  {
    key: 'familyClassification',
    step: 1,
    mapType: MAP_TYPES.familyClassification,
    // Tuple mapping: keyed on householdSize + the RESOLVED marital status, so it's computed
    // after maritalStatus is canonicalized (dependsOn defers it until then). Keying on the
    // resolved value means "נשואה" and "נשוי/אה" share one tuple, not two.
    dependsOn: ['maritalStatus'],
    // Uses the EFFECTIVE household size (empty/0 inferred from marital status).
    source: (raw, fields) => `${householdOf(raw, fields).value}::${normalizeText(fields?.maritalStatus)}`,
    context: (raw, fields) => ({ householdSize: householdOf(raw, fields).value, maritalStatus: fields?.maritalStatus }),
    inferFallback: (raw, fields) => inferFamilyClassification(householdOf(raw, fields).value, fields?.maritalStatus),
    // "זוג ללא ילדים" is only valid for a married couple of exactly 2 - flag any row
    // that resolved to it otherwise (a wrong mapping or bad source data).
    validate: (value, raw, fields) => {
      if (!value) return 'סיווג משפחה לא נפתר';
      if (value.includes('זוג ללא ילדים')) {
        const size = Number(fields?.householdSize) || 0;
        const married = /נשוי|ידוע/.test(normalizeText(fields?.maritalStatus));
        if (size !== 2 || !married) {
          return 'סיווג "זוג ללא ילדים" מחייב מצב משפחתי נשוי/אה וגודל משפחה 2';
        }
      }
      return null;
    },
  },
  {
    key: 'phone',
    step: 1,
    fix: (raw) => routePhone(raw.phone),
    outputAs: (route) => ({ [route.field]: route.value }),
    validate: (route) => (route?.value ? null : 'טלפון לא תקין'),
  },
  {
    key: 'budgetType',
    step: 2,
    mapType: MAP_TYPES.budgetType,
    source: (raw) => raw.budgetType,
    outputAs: (entry) => ({ budgetLabelIndex: entry?.labelIndex, budgetSiteValue: entry?.siteValue }),
    validate: required('סוג תקציב לא נפתר'),
  },
  {
    key: 'item',
    step: 2,
    mapType: MAP_TYPES.item,
    source: (raw) => orDefault(raw.item, D.item),
    outputAs: (entry) => ({ itemSelector: entry?.selector, itemSiteValue: entry?.siteValue, itemMaxPrice: entry?.maxPrice ?? null }),
    validate: required('פריט לא נפתר'),
  },
  {
    key: 'budgetSource',
    step: 3,
    mapType: MAP_TYPES.budgetSource,
    // Config-only: never prompted during upload. Resolved from the Settings-configured list
    // for (resolved budget label, city). Keyed on fields.budgetSiteValue, which the earlier
    // budgetType field has already set by the time this field runs.
    configOnly: true,
    source: (raw, fields) => fields?.budgetSiteValue || '',
    context: (raw, fields) => ({ budgetLabel: fields?.budgetSiteValue, city: raw.city }),
    // If the raw city doesn't match a configured combo, also try the operator's resolved
    // city (citySearch) - so a mapped city variant (e.g. "עיריית בני ברק" -> "בני ברק")
    // still finds its budget-source list.
    altContexts: (raw, fields) =>
      fields?.citySearch && fields.citySearch !== raw.city
        ? [{ budgetLabel: fields?.budgetSiteValue, city: fields.citySearch }]
        : [],
    // Resolves to an ordered priority list; the single per-request budgetSourceSearch is
    // assigned later by the allocator/request-builder, not here.
    outputAs: (entry) => ({ budgetSourceList: entry?.siteValues ?? (entry?.siteValue ? [entry.siteValue] : []) }),
    validate: (v, raw, fields) =>
      v ? null : `מקור תקציב לא הוגדר בהגדרות עבור "${fields?.budgetSiteValue || raw.budgetType}" ב${raw.city}`,
  },
  { key: 'amount', step: 3, fix: (raw) => String(raw.amount), validate: (v) => (Number(v) > 0 ? null : 'סכום לא תקין') },
  { key: 'reason', step: 3, fix: (raw) => orDefault(raw.justification, D.reason) },
  { key: 'supplier', step: 3, fix: () => CONSTANTS.supplier },
];

function mapFields() {
  // configOnly fields (budgetSource) are resolved from Settings config, never prompted.
  return FIELD_PIPELINE.filter((f) => f.mapType && !f.configOnly);
}

/**
 * Scans every row for unresolved categorical mappings and returns:
 *  - resolved: Map<"type::key", {siteValue, labelIndex, selector}> for everything
 *    already resolvable (saved mapping, exact site option, or the familyClassification rule)
 *  - queue: one entry per unique unresolved (type, key) pair, with every affected
 *    row's key collected, ready to drive a batched operator-prompt UI.
 */
export async function collectMappingQueue(rawRows, fileId, settings) {
  const resolved = new Map();
  const queueMap = new Map();

  for (const raw of rawRows) {
    const rowKey = rowKeyOf(fileId, raw);
    // Resolved site values for THIS row, keyed by field.key - lets a tuple field key on the
    // resolved value of a field it depends on. mapFields() preserves FIELD_PIPELINE order, so
    // a dependency is always processed before the field that dependsOn it.
    const rowFields = {};
    for (const field of mapFields()) {
      // Defer a dependent field until every field it relies on is resolved for this row; if a
      // dependency is still queued for the operator, we'll compute this one on the next pass.
      if (field.dependsOn && field.dependsOn.some((dep) => rowFields[dep] === undefined)) continue;

      const excelValue = field.source(raw, rowFields);
      if (field.skipIfEmpty && !normalizeText(excelValue)) continue;
      const context = field.context ? field.context(raw, rowFields) : {};
      const key = mappingKey(field.mapType, excelValue, context);
      const cacheKey = `${field.mapType}::${key}`;

      if (resolved.has(cacheKey)) {
        rowFields[field.key] = resolved.get(cacheKey).siteValue;
        continue;
      }
      if (queueMap.has(cacheKey)) {
        queueMap.get(cacheKey).affectedRowKeys.push(rowKey);
        continue; // unresolved -> rowFields[field.key] stays undefined -> dependents defer
      }

      const result = await resolveMapping(field.mapType, excelValue, context);
      if (!result.needsInput) {
        let siteValue = result.siteValue;
        if (field.fallback && !siteValue) siteValue = field.fallback(raw, settings);
        const maxPrice = field.mapType === MAP_TYPES.item ? await getItemMaxPrice(siteValue) : undefined;
        resolved.set(cacheKey, { siteValue, siteValues: result.siteValues, labelIndex: result.labelIndex, selector: result.selector, maxPrice });
        rowFields[field.key] = siteValue;
        continue;
      }

      if (field.inferFallback) {
        const inferred = field.inferFallback(raw, rowFields);
        if (!inferred.needsInput) {
          resolved.set(cacheKey, { siteValue: inferred.value });
          rowFields[field.key] = inferred.value;
          continue;
        }
      }

      queueMap.set(cacheKey, {
        type: field.mapType,
        fieldKey: field.key,
        excelValue: normalizeText(excelValue),
        context,
        key,
        suggestions: result.suggestions || (await getSuggestions(field.mapType)),
        affectedRowKeys: [rowKey],
      });
    }
  }

  // budgetSource is config-only: load every configured (label::city) list into the resolved
  // cache so buildRow can look it up synchronously. Unconfigured combos simply won't be found
  // and buildRow fails that row with a "configure in Settings" error.
  const bsConfig = (await getAllMappings())[MAP_TYPES.budgetSource] || {};
  for (const [key, entry] of Object.entries(bsConfig)) {
    resolved.set(`${MAP_TYPES.budgetSource}::${key}`, {
      siteValue: entry.siteValue,
      siteValues: entry.siteValues ?? (entry.siteValue ? [entry.siteValue] : []),
    });
  }

  return { resolved, queue: [...queueMap.values()] };
}

/**
 * Pure, synchronous: applies fix + validate to one raw row using an already-resolved
 * mapping cache (from collectMappingQueue). Never awaits anything.
 */
export function buildRow(rawRow, resolvedMap, fileId) {
  const rowKey = rowKeyOf(fileId, rawRow);
  const fields = {};
  const errors = [];
  let hasNeedsMapping = false;

  for (const field of FIELD_PIPELINE) {
    let value;
    let outputSource;

    if (field.mapType) {
      const excelValue = field.source(rawRow, fields);
      const context = field.context ? field.context(rawRow, fields) : {};
      const key = mappingKey(field.mapType, excelValue, context);
      let entry = resolvedMap.get(`${field.mapType}::${key}`);
      // Alternate lookups (budgetSource): if the primary key misses, try the operator's
      // resolved city (citySearch), so a mapped city variant still finds its config.
      if (!entry && field.altContexts) {
        for (const altCtx of field.altContexts(rawRow, fields)) {
          entry = resolvedMap.get(`${field.mapType}::${mappingKey(field.mapType, '', altCtx)}`);
          if (entry) break;
        }
      }
      if (entry) {
        value = entry.siteValue;
        outputSource = entry;
      } else if (field.skipIfEmpty && !normalizeText(excelValue)) {
        // Empty and not filled from the account: a validation error, not a mapping prompt.
        value = '';
        outputSource = { siteValue: '', labelIndex: undefined, selector: undefined };
      } else {
        // configOnly fields (budgetSource) aren't prompted - a miss is a hard config error
        // (INVALID via validate), not a NEEDS_MAPPING the operator resolves in a prompt.
        if (!field.configOnly) hasNeedsMapping = true;
        value = '';
        outputSource = { siteValue: '', labelIndex: undefined, selector: undefined };
      }
    } else {
      value = field.fix(rawRow, fields);
      outputSource = value;
    }

    const outputAs = field.outputAs || defaultOutputAs(field);
    Object.assign(fields, outputAs(outputSource, rawRow, fields));

    if (field.validate) {
      const reason = field.validate(value, rawRow, fields);
      if (reason) errors.push({ field: field.key, reason });
    }
  }

  // Cross-field: the resolved item must exist in the resolved budget's catalog, and
  // its per-budget "מחיר מירבי" becomes itemMaxPrice (used to split over-limit
  // requests). Only checked once both are resolved (else it's still NEEDS_MAPPING).
  const budget = fields.budgetSiteValue;
  const item = fields.itemSiteValue;
  if (budget && item) {
    if (isCatalogBudget(budget) && !budgetHasItem(budget, item)) {
      errors.push({ field: 'item', reason: `הפריט "${item}" לא קיים בתקציב "${budget}" (אם הפריט קיים באתר – התחבר ולחץ "🔄 רענן")` });
    }
    const catPrice = catalogMaxPrice(budget, item);
    if (catPrice != null) fields.itemMaxPrice = catPrice;
  }

  // Holocaust survivor: explicit כן/לא wins; empty/unrecognized follows the resolved budget
  // (ניצולי שואה -> כן, else לא).
  const holocaust = resolveHolocaust(rawRow.holocaustSurvivor, fields.budgetSiteValue);
  fields.holocaustSurvivor = holocaust.value;

  fields.defaulted = defaultedFieldsOf(rawRow, fields);
  if (holocaust.defaulted) fields.defaulted.holocaustSurvivor = true;
  // City taken from the logged-in account (fillEmptyCity) - not a site-prefill field, only
  // reported in the row note.
  if (rawRow.cityFromAccount) fields.defaulted.city = true;

  // של"מ budgets need the fixed "בחירת אוכלוסיה" dropdown on WhoHowM; others leave it empty.
  fields.shalamProgram =
    Number(fields.budgetLabelIndex) === SHALAM_LABEL_INDEX ? CONSTANTS.shalamProgram : '';

  let status = ROW_STATUS.READY;
  if (hasNeedsMapping) status = ROW_STATUS.NEEDS_MAPPING;
  else if (errors.length) status = ROW_STATUS.INVALID;

  return { ...rawRow, fields, errors, status, rowKey };
}

/**
 * Splits a total amount into chunks no larger than maxPrice. e.g. total 900,
 * limit 500 -> [500, 400]. No limit (null/0) or within limit -> [total].
 */
export function splitAmount(total, maxPrice) {
  const amount = Number(total) || 0;
  const limit = Number(maxPrice) || 0;
  if (limit <= 0 || amount <= limit) return [amount];
  const chunks = [];
  let remaining = amount;
  while (remaining > limit) {
    chunks.push(limit);
    remaining -= limit;
  }
  if (remaining > 0) chunks.push(remaining);
  return chunks;
}

/**
 * The amount the site holds in the amount field when it won't take ours, if it's one we can
 * submit and make up the rest of: a positive whole number below the wanted amount (the site
 * capped it). Anything else - empty, zero, unreadable, or MORE than wanted - is null: then
 * nothing is submitted.
 */
export function siteCappedAmount(actual, wanted) {
  const s = String(actual ?? '').trim();
  if (!s) return null;
  const held = Number(s.replace(/[^\d.-]/g, ''));
  const want = Number(String(wanted ?? '').replace(/[^\d.-]/g, ''));
  if (!Number.isFinite(held) || !Number.isFinite(want)) return null;
  const cap = Math.floor(held);
  return cap > 0 && cap < want ? cap : null;
}

/**
 * On-the-fly split, when the site caps a request's amount at fill time (an item cap that
 * changed since catalog-data.js, say): the request is submitted at `cap`, and the rest of its
 * amount becomes new requests of at most `cap` each, to be filled right after it.
 *
 * The submitted part keeps its requestId (its progress is the request's); remainders are
 * `${requestId}~cap${k}`, so they're unique even if a remainder is itself capped again. They
 * draw from the same budget source and start with no steps done.
 *
 * @returns {{ submitted: Object, remainders: Object[] }}
 */
export function splitRequestAtSiteCap(request, cap) {
  const total = nis(request.fields.amount);
  const submitted = { ...request, fields: { ...request.fields, amount: String(cap) }, siteCap: cap };
  const remainders = splitAmount(total - cap, cap).map((amount, k) => ({
    ...request,
    requestId: `${request.requestId}~cap${k}`,
    fields: { ...request.fields, amount: String(amount) },
    steps: { 1: STEP_STATUS.PENDING, 2: STEP_STATUS.PENDING, 3: STEP_STATUS.PENDING },
    siteCap: cap,
    splitFrom: request.requestId,
  }));
  return { submitted, remainders };
}

/** Re-numbers splitIndex/splitCount ("חלק i/n") over one row's requests in list order, after
 * an on-the-fly split added some. Mutates the requests in place. */
export function renumberRowSplits(requests, rowKey) {
  const row = requests.filter((r) => r.rowKey === rowKey);
  row.forEach((r, i) => {
    r.splitIndex = i;
    r.splitCount = row.length;
  });
  return requests;
}

/** Marker source name for the out-of-budget remainder in a requestId. */
export const OOB_SOURCE = 'OOB';

/** All money is whole NIS: the "never drain a source below 1 NIS" rule is integer arithmetic. */
function nis(x) {
  return Math.round(Number(x) || 0);
}

/**
 * Cross-row, order-dependent allocation of each row's amount across its ordered budget
 * source list (row.fields.budgetSourceList), drawing down a shared remaining pool. Assumes
 * every row will succeed, so it plans the whole file up front. MUST receive builtRows in
 * Excel order - a source pool is consumed top-to-bottom and later rows see earlier draws.
 *
 * Rule: a source can never be drained below 1 NIS, so the most drawable from a source is
 * (remaining - 1). Leftover the list can't fund becomes out-of-budget. Only a local clone
 * of the snapshot is mutated; the caller owns persistence.
 *
 * Except when the leftover is only that reserved shekel: a source that held the row's whole
 * amount but had to keep 1 NIS back leaves 1 NIS unfunded, and a 1-NIS out-of-budget
 * request is never worth filing - it just sits in the list, skipped by every batch. So when
 * a funded row's leftover is no more than the reserves held back for it, it's dropped: the
 * row goes in that much short (reserveShortfall) and is otherwise complete. A leftover
 * larger than that is a real budget gap and stays out-of-budget, whole.
 *
 * @param {Array} builtRows  rows from buildRow(), in Excel order
 * @param {Object} snapshot  { [sourceName]: number } remaining per source
 * @returns {Map<string, {segments: Array<{source,amount}>, outOfBudget: number,
 *          reserveShortfall?: number, unresolved?: boolean}>} keyed by rowKey
 */
export function allocateSources(builtRows, snapshot = {}) {
  // Key the pool by normalized source name so a snapshot read from the home-page table
  // (whitespace/spacing as rendered) matches the source names chosen in the mapping list.
  const pool = {};
  for (const k of Object.keys(snapshot)) pool[normalizeText(k)] = nis(snapshot[k]);

  const out = new Map();
  for (const row of builtRows) {
    // Unresolved/invalid rows don't consume budget and aren't "out of budget" - they keep
    // their own status until the operator fixes them (then allocation re-runs).
    if (row.status !== ROW_STATUS.READY) {
      out.set(row.rowKey, { segments: [], outOfBudget: 0, unresolved: true });
      continue;
    }
    let wanted = nis(row.fields.amount);
    if (wanted <= 0) {
      out.set(row.rowKey, { segments: [], outOfBudget: 0 });
      continue;
    }
    const segments = [];
    let reserved = 0; // NIS the 1-NIS reserve alone kept from this row
    for (const source of row.fields.budgetSourceList || []) {
      if (wanted <= 0) break;
      const poolKey = normalizeText(source);
      const avail = pool[poolKey];
      if (avail === undefined) continue; // source not on the home-page table => treated as 0
      const take = Math.min(wanted, Math.max(0, avail - 1)); // leave >= 1 NIS
      reserved += Math.max(0, Math.min(wanted, avail) - take);
      if (take <= 0) continue;
      pool[poolKey] = avail - take;
      wanted -= take;
      segments.push({ source, amount: take });
    }
    if (segments.length && wanted > 0 && wanted <= reserved) {
      // Short only by the reserve: drop it rather than file a 1-NIS out-of-budget request.
      out.set(row.rowKey, { segments, outOfBudget: 0, reserveShortfall: wanted });
      continue;
    }
    out.set(row.rowKey, { segments, outOfBudget: wanted }); // leftover = out of budget
  }
  return out;
}

/**
 * One row -> one or more fillable requests. Two-level split: the allocation (allocateSources)
 * gives ordered funded segments {source, amount} plus an out-of-budget remainder; each segment
 * is then split by the item's per-budget price cap (row.fields.itemMaxPrice) so no request
 * exceeds it. Every request draws from exactly one source (fields.budgetSourceSearch). An
 * out-of-budget remainder is flagged (status OUT_OF_BUDGET, skipped by the batch fill) but
 * still carries the first source in the row's list as its budgetSourceSearch, so an operator
 * who deliberately runs "מלא בקשה" on it can complete the fill (knowingly overspending it).
 *
 * requestId is `${rowKey}::${source|'OOB'}:${segIdx}:${splitIdx}` - identity is pinned to
 * (row, source, price-split position), NOT list position, because the split is now
 * data-dependent on the remaining-balances snapshot. mergeRequestsOnReupload then preserves
 * a chunk's progress only when that exact chunk of work reproduces, and correctly drops it
 * when a segment changes (instead of copying stale steps onto a differently-sized request).
 */
export function buildRequests(row, allocation) {
  const alloc = allocation?.get(row.rowKey) || {
    segments: [],
    outOfBudget: row.status === ROW_STATUS.READY ? nis(row.fields.amount) : 0,
    unresolved: row.status !== ROW_STATUS.READY,
  };

  const chunks = [];
  alloc.segments.forEach((seg, segIdx) => {
    splitAmount(seg.amount, row.fields.itemMaxPrice).forEach((amount, k) => {
      chunks.push({ amount, source: seg.source, oob: false, segIdx, k });
    });
  });
  if (alloc.outOfBudget > 0) {
    splitAmount(alloc.outOfBudget, row.fields.itemMaxPrice).forEach((amount, k) => {
      chunks.push({ amount, source: null, oob: true, segIdx: -1, k });
    });
  }
  // Unresolved/invalid rows (or amount <= 0) produce no segments: keep one placeholder request
  // carrying the original status so the operator still sees the row and can fix it.
  if (!chunks.length) {
    chunks.push({ amount: nis(row.fields.amount), source: null, oob: false, segIdx: -1, k: 0 });
  }

  // An out-of-budget chunk has no allocated source; fall back to the first source in the
  // row's priority list so a deliberate manual fill still has a source to submit.
  const fallbackSource = row.fields.budgetSourceList?.[0] || '';

  // The reserve's shortfall (allocateSources) is noted on the row's last funded request - the
  // one that drew its source down to 1 NIS - so the list can show why it's short.
  const lastFunded = chunks.map((c) => !c.oob && c.segIdx >= 0).lastIndexOf(true);

  return chunks.map((c, i) => {
    const source = c.oob ? fallbackSource : c.source || '';
    const shortfall = i === lastFunded ? alloc.reserveShortfall || 0 : 0;
    return {
      requestId: `${row.rowKey}::${c.oob ? OOB_SOURCE : c.source ?? 'NA'}:${c.segIdx}:${c.k}`,
      rowKey: row.rowKey,
      splitIndex: i,
      splitCount: chunks.length,
      fields: { ...row.fields, amount: String(c.amount), budgetSourceSearch: source },
      sourceLabel: source || null,
      outOfBudget: c.oob,
      status: c.oob ? ROW_STATUS.OUT_OF_BUDGET : row.status,
      errors: row.errors,
      steps: { 1: STEP_STATUS.PENDING, 2: STEP_STATUS.PENDING, 3: STEP_STATUS.PENDING },
      ...(shortfall ? { reserveShortfall: shortfall } : {}),
    };
  });
}

/**
 * Builds the full request list for a set of built rows, given the allocation. Ordering:
 * each row's primary funded request in row order first, then funded overflow chunks, then
 * ALL out-of-budget requests last - so actionable rows stay on top. Safe to reorder because
 * requestId identity is independent of list position.
 */
export function buildAllRequests(rows, allocation) {
  const perRow = rows.map((r) => buildRequests(r, allocation));
  const primary = [];
  const overflow = [];
  const oob = [];
  for (const reqs of perRow) {
    const funded = reqs.filter((r) => !r.outOfBudget);
    oob.push(...reqs.filter((r) => r.outOfBudget));
    if (funded.length) {
      primary.push(funded[0]);
      overflow.push(...funded.slice(1));
    }
  }
  return [...primary, ...overflow, ...oob];
}

/**
 * The request list for an upload (or a re-upload / re-plan of the same file).
 *
 * Rows already submitted ("already in": any request of the row fully done) keep their
 * previous requests verbatim - we never re-plan submitted work. That includes requests added
 * by an on-the-fly site-cap split (splitRequestAtSiteCap), which exist only in the previous
 * list and could not be rebuilt from the file. Such frozen rows are excluded from
 * re-allocation; their not-yet-done requests earmark budget so fresh rows don't grab it
 * (done ones are already deducted on the site).
 *
 * Every other row is re-planned against that earmarked pool, in Excel order, keeping step
 * progress for requests whose split is unchanged. Frozen requests come first so their
 * positions stay stable, then the re-planned ones.
 *
 * @param {Array} builtRows      rows from buildRow(), in Excel order
 * @param {Array} prevRequests   the previous session's requests for the SAME file ([] if none)
 * @param {Object} snapshot      { [sourceName]: remaining } read from the home page
 */
export function planRequests(builtRows, prevRequests = [], snapshot = {}) {
  const isDone = (r) => [1, 2, 3].every((s) => r.steps?.[s] === STEP_STATUS.FILLED);
  const newRowKeys = new Set(builtRows.map((r) => r.rowKey));

  const committedRowKeys = new Set(prevRequests.filter(isDone).map((r) => r.rowKey));
  const frozenRequests = dropReserveTails(
    prevRequests.filter((req) => committedRowKeys.has(req.rowKey) && newRowKeys.has(req.rowKey)),
    isDone
  );

  const pool = {};
  for (const [k, v] of Object.entries(snapshot || {})) {
    pool[normalizeText(k)] = (pool[normalizeText(k)] || 0) + (Number(v) || 0);
  }
  for (const req of frozenRequests) {
    if (isDone(req) || req.outOfBudget) continue; // done => already deducted on the site
    const src = normalizeText(req.fields.budgetSourceSearch || '');
    if (src && pool[src] != null) pool[src] -= nis(req.fields.amount);
  }

  const freshRows = builtRows.filter((r) => !committedRowKeys.has(r.rowKey));
  const allocation = allocateSources(freshRows, pool);
  const freshRequests = mergeRequestsOnReupload(prevRequests, buildAllRequests(freshRows, allocation));
  return [...frozenRequests, ...freshRequests];
}

/**
 * Drops the 1-NIS out-of-budget requests older versions planned for the reserve (see
 * allocateSources): a row's not-yet-done out-of-budget request is one when its amount is no
 * more than the number of sources that funded the row - at most 1 NIS kept back per source.
 * allocateSources no longer makes these, but a session planned before still holds them, and
 * its submitted rows are kept verbatim, so they'd sit in the list forever.
 */
function dropReserveTails(requests, isDone) {
  const fundedSources = new Map(); // rowKey -> Set of sources its funded requests draw on
  for (const r of requests) {
    if (r.outOfBudget) continue;
    if (!fundedSources.has(r.rowKey)) fundedSources.set(r.rowKey, new Set());
    fundedSources.get(r.rowKey).add(normalizeText(r.fields?.budgetSourceSearch || ''));
  }
  const isTail = (r) =>
    r.outOfBudget && !isDone(r) && nis(r.fields?.amount) <= (fundedSources.get(r.rowKey)?.size || 0);
  const touched = new Set(requests.filter(isTail).map((r) => r.rowKey));
  if (!touched.size) return requests;
  // Copies for the rows that lost a tail, so their "חלק i/n" can be renumbered in place.
  const kept = requests.filter((r) => !isTail(r)).map((r) => (touched.has(r.rowKey) ? { ...r } : r));
  for (const rowKey of touched) renumberRowSplits(kept, rowKey);
  return kept;
}

/** Matches rebuilt rows against the previous upload by rowKey (which is file-scoped). */
export function mergeRowsOnReupload(existingRows, newBuiltRows) {
  const newKeys = new Set(newBuiltRows.map((r) => r.rowKey));
  const droppedCount = (existingRows || []).filter((r) => !newKeys.has(r.rowKey)).length;
  return { rows: newBuiltRows, droppedCount };
}

/** Preserves per-step fill progress for requests that still exist after a re-upload. */
export function mergeRequestsOnReupload(existingRequests, newRequests) {
  const existingById = new Map((existingRequests || []).map((r) => [r.requestId, r]));
  return newRequests.map((req) => {
    const prev = existingById.get(req.requestId);
    // `direct` is the background-send record: keeping it stops a re-upload from resending a
    // request whose earlier send was cut off (see ft-direct.js directSkipReason).
    if (!prev) return req;
    return prev.direct ? { ...req, steps: prev.steps, direct: prev.direct } : { ...req, steps: prev.steps };
  });
}

/**
 * The city of the logged-in account, i.e. whose budget we're spending. Derived from the
 * home-page budget-sources snapshot (only the logged-in account's sources appear there):
 *  1. a source name that appears in a Settings budget-source list -> that list's city;
 *  2. otherwise a known city name (Settings city key or its site search text) inside a
 *     source name (e.g. "... תכנית סיוע חומרי בני ברק 2026").
 * Returns '' unless exactly one city is found (no snapshot, or ambiguous).
 *
 * @param {Object} snapshot      { [sourceName]: remaining } (storage getBudgetSourceRemaining)
 * @param {Object} bsMappings    valueMappings.budgetSource (Settings source lists)
 * @param {Object} cities        settings.cities
 */
export function accountCityFromSources(snapshot = {}, bsMappings = {}, cities = {}) {
  const names = new Set(Object.keys(snapshot || {}).map(normalizeText).filter(Boolean));
  if (!names.size) return '';
  const found = new Set();
  for (const entry of Object.values(bsMappings || {})) {
    const list = entry?.siteValues ?? (entry?.siteValue ? [entry.siteValue] : []);
    const city = entry?.context?.city;
    if (city && list.some((v) => names.has(normalizeText(v)))) found.add(normalizeCity(city));
  }
  if (!found.size) {
    for (const [key, cfg] of Object.entries(cities || {})) {
      const variants = [key, cfg?.siteSearch].map(normalizeText).filter(Boolean);
      for (const n of names) {
        if (variants.some((v) => n.includes(v))) found.add(normalizeCity(key));
      }
    }
  }
  return found.size === 1 ? [...found][0] : '';
}

/** Rows with an empty city cell get `city` (the account's city); returns new row objects. */
export function fillEmptyCity(rows, city) {
  if (!city) return rows;
  return rows.map((r) => (normalizeText(r.city) ? r : { ...r, city, cityFromAccount: true }));
}

export { FIELD_PIPELINE };
