import { loadCatalogOverrides } from '../shared/catalog-sync.js';
import { loadSettings, saveSettings, BUDGET_LABELS } from '../shared/config.js';
import {
  listMappingsFlat,
  deleteMapping,
  saveMapping,
  MAP_TYPES,
  getSuggestions,
  addCategory,
  removeCategory,
  HARDCODED_SUGGESTIONS,
  setItemInfo,
  exportMappingData,
  importMappingData,
  getBudgetSourceList,
  migrateBudgetSourceToLabelKeys,
  MAP_TYPE_LABELS,
} from '../shared/mappings.js';
import {
  getBudgetSourceRemaining,
  saveBudgetSourceRemaining,
  getCityCredentials,
  saveCityCredentials,
} from '../shared/storage.js';

/** Escapes text used inside an HTML attribute built via a template literal - values
 * like "של"מ" or "אש"ל חב"ד ירושלים" contain a literal `"` (Hebrew גרשיים) that would
 * otherwise close the attribute early and truncate the rendered value. */
export function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

let settings = null;

/** Edits waiting for the bottom "שמור הגדרות" button, keyed so a later edit of the same
 * item replaces the earlier one. Each value is an async function that writes it. */
const pendingSaves = new Map();

function markDirty(key, saver) {
  pendingSaves.set(key, saver);
  const status = document.getElementById('saveStatus');
  status.textContent = 'יש שינויים שלא נשמרו';
  status.classList.add('dirty');
}

function markGeneralDirty() {
  markDirty('general', async () => {});
}

async function init() {
  settings = await loadSettings();
  await loadCatalogOverrides(); // site-fetched catalogs feed the item category list
  cityCredentials = await getCityCredentials();
  await migrateBudgetSourceToLabelKeys();
  renderCities();
  await renderCategories();
  await renderBudgetSourceLists();
  await renderBudgetBalances();
  await renderMappings();
  document.getElementById('siteUrl').value = settings.siteUrl || '';
  document.getElementById('fillDelayMs').value = settings.fillDelayMs || 400;
  document.getElementById('idLookupWaitMs').value = settings.idLookupWaitMs || 12000;
  document.getElementById('searchWaitMs').value = settings.searchWaitMs || 3000;
  document.getElementById('pageWaitMs').value = settings.pageWaitMs || 20000;

  document.getElementById('saveBtn').addEventListener('click', saveAll);
  // City rows and general fields are saved by saveAll itself; just flag them as changed.
  document.querySelector('main').addEventListener('input', (e) => {
    if (e.target.type === 'file') return;
    if (e.target.closest('#citiesContainer, #sec-general')) markGeneralDirty();
  });
  window.addEventListener('beforeunload', (e) => {
    if (pendingSaves.size) e.preventDefault();
  });
  document.getElementById('addCityBtn').addEventListener('click', addCity);
  document.getElementById('exportSettingsBtn').addEventListener('click', exportSettings);
  document.getElementById('importSettingsInput').addEventListener('change', async (e) => {
    const file = e.target.files[0];
    if (file) await importSettingsFile(file);
    e.target.value = '';
  });
  document.getElementById('mappingsFilter').addEventListener('input', filterMappings);
  document.getElementById('balancesFilter').addEventListener('input', filterBalances);

  // Tabs: one section at a time, so no page ever needs a long scroll.
  document.querySelectorAll('.side .tab').forEach((tab) => {
    tab.addEventListener('click', () => openPanel(tab.dataset.panel));
  });
  const wanted = location.hash.slice(1);
  if (wanted && document.getElementById(wanted)?.classList.contains('panel')) openPanel(wanted);

  document.getElementById('refreshMappingsBtn').addEventListener('click', async () => {
    await renderCategories();
    await renderMappings();
  });
  document.getElementById('refreshBudgetSourcesBtn').addEventListener('click', async () => {
    await renderBudgetSourceLists();
    await renderBudgetBalances();
  });
}

function openPanel(id) {
  document.querySelectorAll('.side .tab').forEach((t) => {
    const on = t.dataset.panel === id;
    t.classList.toggle('active', on);
    t.setAttribute('aria-selected', String(on));
  });
  document.querySelectorAll('main .panel').forEach((p) => {
    p.hidden = p.id !== id;
  });
  history.replaceState(null, '', `#${id}`);
}

function setCount(id, text, warn = false) {
  const el = document.getElementById(id);
  if (!el) return;
  el.textContent = text;
  el.classList.toggle('warn', warn);
}

const ICONS = {
  up: '<path d="M6 15l6-6 6 6" />',
  down: '<path d="M6 9l6 6 6-6" />',
  close: '<path d="M6 6l12 12M18 6L6 18" />',
  trash: '<path d="M4 7h16M9 7V4h6v3M6 7l1 13h10l1-13" />',
  plus: '<path d="M12 5v14M5 12h14" />',
  eye: '<path d="M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7S2 12 2 12z" /><circle cx="12" cy="12" r="3" />',
  eyeOff: '<path d="M3 3l18 18M10.6 5.1A10.8 10.8 0 0 1 12 5c6.5 0 10 7 10 7a17 17 0 0 1-3.2 4.2M6.6 6.6C3.7 8.4 2 12 2 12s3.5 7 10 7c1.9 0 3.5-.5 4.9-1.3M9.9 9.9a3 3 0 0 0 4.2 4.2" />',
  target: '<circle cx="12" cy="12" r="8" /><circle cx="12" cy="12" r="3" />',
};

function iconSvg(name) {
  return `<svg class="ico" viewBox="0 0 24 24" aria-hidden="true">${ICONS[name]}</svg>`;
}

/** Square icon-only button with a Hebrew tooltip/label. */
function iconBtn(name, label, onClick, { danger = false } = {}) {
  const b = document.createElement('button');
  b.type = 'button';
  b.className = `icon-btn${danger ? ' danger' : ''}`;
  b.title = label;
  b.setAttribute('aria-label', label);
  b.innerHTML = iconSvg(name);
  if (onClick) b.addEventListener('click', onClick);
  return b;
}

/** One editable ordered budget-source list for a (site budget label, city) combo. */
function createBudgetSourceListBlock(budgetLabel, city, initialList, onState) {
  const list = [...initialList];
  const context = { budgetLabel, city };
  const excelValue = `${budgetLabel}::${city}`;

  const card = document.createElement('div');
  card.className = 'bs-card';
  const head = document.createElement('div');
  head.className = 'bs-card-head';
  const title = document.createElement('h3');
  title.textContent = budgetLabel;
  const badge = document.createElement('span');
  badge.className = 'badge';
  head.append(title, badge);

  const ol = document.createElement('ol');
  ol.className = 'source-list';

  let dirty = false;
  const changed = () => {
    dirty = true;
    renderList();
    markDirty(`bs:${excelValue}`, async () => {
      if (list.length) {
        await saveMapping(MAP_TYPES.budgetSource, excelValue, list[0], context, { siteValues: [...list] });
      } else {
        // Empty list => this combo is unconfigured; remove any stored mapping.
        await deleteMapping(MAP_TYPES.budgetSource, excelValue, context);
      }
    });
  };

  const renderList = () => {
    ol.innerHTML = '';
    list.forEach((src, i) => {
      const li = document.createElement('li');
      li.className = 'source-list-item';
      const rank = document.createElement('span');
      rank.className = 'rank';
      rank.textContent = String(i + 1);
      const name = document.createElement('span');
      name.className = 'source-name';
      name.textContent = src;
      name.title = src;
      const up = iconBtn('up', 'העבר למעלה', () => {
        [list[i - 1], list[i]] = [list[i], list[i - 1]];
        changed();
      });
      up.disabled = i === 0;
      const down = iconBtn('down', 'העבר למטה', () => {
        [list[i + 1], list[i]] = [list[i], list[i + 1]];
        changed();
      });
      down.disabled = i === list.length - 1;
      const rm = iconBtn('close', 'הסר מקור', () => {
        list.splice(i, 1);
        changed();
      }, { danger: true });
      li.append(rank, name, up, down, rm);
      ol.appendChild(li);
    });
    if (!list.length) {
      const empty = document.createElement('li');
      empty.className = 'empty';
      empty.textContent = 'אין מקורות. בקשות לתקציב הזה לא יישלחו.';
      ol.appendChild(empty);
    }
    badge.className = `badge ${dirty ? 'dirty' : list.length ? 'ok' : 'off'}`;
    badge.textContent = dirty ? 'לא נשמר' : list.length ? `${list.length} מקורות` : 'לא מוגדר';
    onState?.();
  };

  const addWrap = document.createElement('div');
  addWrap.className = 'inline-add';
  const input = document.createElement('input');
  input.type = 'text';
  input.placeholder = 'הוסף מקור תקציב';
  const addBtn = document.createElement('button');
  addBtn.type = 'button';
  addBtn.className = 'btn btn-sm';
  addBtn.textContent = 'הוסף';
  addBtn.addEventListener('click', () => {
    const value = input.value.trim();
    if (!value) return;
    if (!list.some((s) => s.toLowerCase() === value.toLowerCase())) list.push(value);
    input.value = '';
    changed();
  });
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') addBtn.click();
  });
  addWrap.append(input, addBtn);

  card.append(head, ol, addWrap);
  card.isConfigured = () => list.length > 0;
  renderList();
  return card;
}

let sourcesCity = null;

/** City list on the side, the city's budget cards beside it. Every city's cards are
 * built once and only shown/hidden, so unsaved edits survive switching city. */
async function renderBudgetSourceLists() {
  const container = document.getElementById('budgetSourceListsContainer');
  const picker = document.getElementById('sourcesCityPicker');
  container.innerHTML = '';
  picker.innerHTML = '';

  const cities = Object.keys(settings.cities || {});
  const labels = Object.values(BUDGET_LABELS);
  if (!cities.length) {
    container.innerHTML = '<p class="hint">הוסף ערים בלשונית "ערים והתחברות" כדי להגדיר מקורות תקציב.</p>';
    setCount('cnt-sources', '');
    return;
  }
  if (!cities.includes(sourcesCity)) sourcesCity = cities[0];

  const groups = {};
  const picks = {};
  const refreshCounts = () => {
    for (const city of cities) {
      if (!groups[city]) continue;
      const cards = [...groups[city].children];
      const done = cards.filter((c) => c.isConfigured?.()).length;
      const meta = picks[city]?.querySelector('.meta');
      if (meta) {
        meta.textContent = `${done}/${cards.length}`;
        meta.title = `${done} מתוך ${cards.length} תקציבים מוגדרים`;
      }
    }
    setCount('cnt-sources', '');
  };

  for (const city of cities) {
    const pick = document.createElement('button');
    pick.type = 'button';
    pick.className = 'pick';
    pick.innerHTML = `<span>${escapeHtml(city)}</span><span class="meta"></span>`;
    pick.addEventListener('click', () => {
      sourcesCity = city;
      for (const [c, p] of Object.entries(picks)) p.classList.toggle('active', c === city);
      for (const [c, g] of Object.entries(groups)) g.hidden = c !== city;
    });
    picks[city] = pick;
    picker.appendChild(pick);

    const group = document.createElement('div');
    group.className = 'bs-city';
    group.style.display = 'contents';
    for (const label of labels) {
      const list = await getBudgetSourceList(label, city);
      group.appendChild(createBudgetSourceListBlock(label, city, list, () => groups[city] && refreshCounts()));
    }
    groups[city] = group;
    container.appendChild(group);
  }
  picks[sourcesCity].click();
  refreshCounts();
}

async function renderBudgetBalances() {
  const tbody = document.getElementById('budgetBalancesContainer');
  tbody.innerHTML = '';
  const balances = await getBudgetSourceRemaining();
  const entries = Object.entries(balances);
  setCount('cnt-balances', entries.length ? String(entries.length) : '');
  if (!entries.length) {
    tbody.innerHTML =
      '<tr><td colspan="3" class="empty-cell">אין יתרות שמורות. הן נקראות מהאתר בכל טעינת קובץ ובכפתור הרענון שבפאנל.</td></tr>';
    return;
  }
  for (const [name, amount] of entries) {
    const tr = document.createElement('tr');
    const nameTd = document.createElement('td');
    nameTd.textContent = name;
    const valTd = document.createElement('td');
    valTd.className = 'num';
    const input = document.createElement('input');
    input.type = 'number';
    input.value = amount;
    input.setAttribute('aria-label', `יתרה: ${name}`);
    input.addEventListener('input', () => {
      markDirty(`bal:${name}`, async () => {
        const all = await getBudgetSourceRemaining();
        all[name] = Number(input.value) || 0;
        await saveBudgetSourceRemaining(all);
      });
    });
    valTd.appendChild(input);
    const actTd = document.createElement('td');
    actTd.className = 'actions-cell';
    actTd.appendChild(
      iconBtn('trash', 'מחק יתרה', () => {
        tr.remove();
        markDirty(`bal:${name}`, async () => {
          const all = await getBudgetSourceRemaining();
          delete all[name];
          await saveBudgetSourceRemaining(all);
        });
      }, { danger: true }),
    );
    tr.append(nameTd, valTd, actTd);
    tbody.appendChild(tr);
  }
  filterBalances();
}

function filterBalances() {
  const q = document.getElementById('balancesFilter').value.trim().toLowerCase();
  document.querySelectorAll('#budgetBalancesContainer tr').forEach((tr) => {
    if (tr.querySelector('.empty-cell')) return;
    tr.hidden = Boolean(q) && !tr.textContent.toLowerCase().includes(q);
  });
}

let cityCredentials = {};

function renderCities() {
  const container = document.getElementById('citiesContainer');
  container.innerHTML = '';
  for (const [name, cfg] of Object.entries(settings.cities)) {
    container.appendChild(createCityRow(name, cfg.loginId || '', cityCredentials[name] || ''));
  }
  setCount('cnt-cities', String(Object.keys(settings.cities || {}).length || ''));
}

function createCityRow(name, loginId, password) {
  const row = document.createElement('div');
  row.className = 'city-row';
  row.innerHTML = `
    <input type="text" class="city-name" aria-label="שם עיר" placeholder="שם עיר" value="${escapeHtml(name)}" />
    <input type="text" class="city-login" aria-label="ת.ז. התחברות" placeholder="ת.ז." inputmode="numeric" value="${escapeHtml(loginId)}" />
    <span class="pw-wrap">
      <input type="password" class="city-password" aria-label="סיסמה" placeholder="סיסמה" value="${escapeHtml(password)}" autocomplete="off" />
    </span>
  `;
  const pw = row.querySelector('.city-password');
  const eye = iconBtn('eye', 'הצג סיסמה', () => {
    const show = pw.type === 'password';
    pw.type = show ? 'text' : 'password';
    eye.innerHTML = iconSvg(show ? 'eyeOff' : 'eye');
    eye.title = show ? 'הסתר סיסמה' : 'הצג סיסמה';
    eye.setAttribute('aria-label', eye.title);
    eye.setAttribute('aria-pressed', String(show));
  });
  eye.classList.add('pw-toggle');
  eye.setAttribute('aria-pressed', 'false');
  row.querySelector('.pw-wrap').appendChild(eye);
  const remove = iconBtn('trash', 'הסר עיר', () => {
    row.remove();
    markGeneralDirty();
  }, { danger: true });
  remove.classList.add('remove-city');
  row.appendChild(remove);
  return row;
}

function addCity() {
  const row = createCityRow('', '', '');
  document.getElementById('citiesContainer').appendChild(row);
  row.querySelector('.city-name').focus();
}

let categoriesType = null;

/** One list per mapping type, picked from the row of pills above it. Adds and removals
 * wait for the bottom save button. */
async function renderCategories() {
  const container = document.getElementById('categoriesContainer');
  const seg = document.getElementById('categoriesTypeFilter');
  container.innerHTML = '';
  seg.innerHTML = '';
  const types = Object.values(MAP_TYPES);
  if (!types.includes(categoriesType)) categoriesType = types[0];
  const blocks = {};
  const buttons = {};

  for (const type of types) {
    const values = await getSuggestions(type);
    const builtIn = new Set((HARDCODED_SUGGESTIONS[type] || []).map((v) => v.toLowerCase()));

    const btn = document.createElement('button');
    btn.type = 'button';
    btn.innerHTML = `${escapeHtml(MAP_TYPE_LABELS[type] || type)} <span class="n"></span>`;
    btn.addEventListener('click', () => {
      categoriesType = type;
      for (const [t, b] of Object.entries(buttons)) b.classList.toggle('active', t === type);
      for (const [t, el] of Object.entries(blocks)) el.hidden = t !== type;
    });
    buttons[type] = btn;
    seg.appendChild(btn);

    const block = document.createElement('div');
    const chipsEl = document.createElement('div');
    chipsEl.className = 'chips';
    const renderChips = () => {
      chipsEl.innerHTML = '';
      btn.querySelector('.n').textContent = String(values.length);
      for (const v of values) {
        const chip = document.createElement('span');
        chip.className = 'chip';
        const text = document.createElement('span');
        text.textContent = v;
        chip.appendChild(text);
        if (builtIn.has(v.toLowerCase())) {
          chip.classList.add('builtin');
          chip.title = 'ערך קבוע';
        } else {
          chip.appendChild(
            iconBtn('close', 'הסר', () => {
              values.splice(values.indexOf(v), 1);
              markDirty(`cat:${type}:${v.toLowerCase()}`, () => removeCategory(type, v));
              renderChips();
            }, { danger: true }),
          );
        }
        chipsEl.appendChild(chip);
      }
      if (!values.length) chipsEl.innerHTML = '<span class="hint">אין ערכים עדיין</span>';
    };
    renderChips();

    const add = document.createElement('div');
    add.className = 'inline-add cat-add';
    const input = document.createElement('input');
    input.type = 'text';
    input.placeholder = 'ערך חדש';
    const addBtn = document.createElement('button');
    addBtn.type = 'button';
    addBtn.className = 'btn btn-sm';
    addBtn.textContent = 'הוסף';
    addBtn.addEventListener('click', () => {
      const value = input.value.trim();
      if (!value) return;
      input.value = '';
      if (values.some((x) => x.toLowerCase() === value.toLowerCase())) return;
      values.push(value);
      markDirty(`cat:${type}:${value.toLowerCase()}`, () => addCategory(type, value));
      renderChips();
    });
    input.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') addBtn.click();
    });
    add.append(input, addBtn);

    block.append(chipsEl, add);
    blocks[type] = block;
    container.appendChild(block);
  }
  buttons[categoriesType].click();
}

let mappingsType = 'all';

function filterMappings() {
  const q = document.getElementById('mappingsFilter').value.trim().toLowerCase();
  document.querySelectorAll('#mappingsBody tr').forEach((tr) => {
    if (!tr.dataset.type) return;
    const text = (tr.textContent + ' ' + (tr.querySelector('input')?.value || '')).toLowerCase();
    tr.hidden = (mappingsType !== 'all' && tr.dataset.type !== mappingsType) || (Boolean(q) && !text.includes(q));
  });
}

async function renderMappings() {
  const tbody = document.getElementById('mappingsBody');
  const seg = document.getElementById('mappingsTypeFilter');
  // budgetSource is a priority *list* - edited only in its dedicated editor, so it's
  // excluded here (a single-value save from this table would drop the extra sources).
  const rows = (await listMappingsFlat()).filter((r) => r.type !== MAP_TYPES.budgetSource);
  tbody.innerHTML = '';
  setCount('cnt-mappings', rows.length ? String(rows.length) : '');

  const byType = {};
  rows.forEach((r) => (byType[r.type] = (byType[r.type] || 0) + 1));
  if (mappingsType !== 'all' && !byType[mappingsType]) mappingsType = 'all';
  seg.innerHTML = '';
  const segBtn = (type, label, n) => {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = type === mappingsType ? 'active' : '';
    b.innerHTML = `${escapeHtml(label)} <span class="n">${n}</span>`;
    b.addEventListener('click', () => {
      mappingsType = type;
      seg.querySelectorAll('button').forEach((x) => x.classList.toggle('active', x === b));
      filterMappings();
    });
    seg.appendChild(b);
  };
  segBtn('all', 'הכל', rows.length);
  for (const [type, n] of Object.entries(byType)) segBtn(type, MAP_TYPE_LABELS[type] || type, n);

  seg.hidden = !rows.length;
  if (!rows.length) {
    tbody.innerHTML = '<tr><td colspan="5" class="empty-cell">אין מיפויים שמורים</td></tr>';
    return;
  }
  rows.forEach((row) => {
    const tr = document.createElement('tr');
    tr.dataset.type = row.type;
    tr.innerHTML = `
      <td><span class="type-pill">${escapeHtml(MAP_TYPE_LABELS[row.type] || row.type)}</span></td>
      <td>${escapeHtml(row.excelValue || row.key)}</td>
      <td><input type="text" class="map-site-value" value="${escapeHtml(row.siteValue || '')}" aria-label="ערך באתר" /></td>
      <td class="mono">${escapeHtml(row.labelIndex || row.selector || '')}</td>
      <td class="actions-cell"></td>
    `;
    tr.querySelector('.map-site-value').addEventListener('input', (e) => {
      const value = e.target.value.trim();
      markDirty(`map:${row.type}:${row.key}`, () =>
        saveMapping(row.type, row.excelValue || row.key, value, row.context || {}),
      );
    });
    const actions = tr.querySelector('.actions-cell');
    if (row.type === 'item') {
      actions.appendChild(iconBtn('target', 'לכוד מזהה מהאתר', () => captureItemSelector(row)));
    }
    actions.appendChild(
      iconBtn('trash', 'מחק מיפוי', () => {
        tr.remove();
        markDirty(`map:${row.type}:${row.key}`, () =>
          deleteMapping(row.type, row.excelValue || row.key, row.context || {}),
        );
      }, { danger: true }),
    );
    tbody.appendChild(tr);
  });
  filterMappings();
}

/** Arms a one-time click-to-capture on the active FormTitan tab, since each catalog
 * item is its own DOM element (no shared selector) - see docs/PIPELINE.md. */
async function captureItemSelector(row) {
  const [tab] = await chrome.tabs.query({ url: 'https://ifcjil.formtitan.com/*' });
  if (!tab?.id) {
    alert('פתח את האתר (FormTitan) בכרטיסייה לפני הלכידה');
    return;
  }
  document.getElementById('saveStatus').textContent = 'לחץ על הפריט באתר תוך 30 שניות…';
  try {
    const result = await chrome.tabs.sendMessage(tab.id, { type: 'ARM_ITEM_CAPTURE', timeoutMs: 30000 });
    if (!result?.ok || !result.selector) {
      alert('לא נלכד סלקטור (פג הזמן או לחיצה על אלמנט ללא id)');
      return;
    }
    await saveMapping(row.type, row.excelValue || row.key, result.text || row.siteValue, row.context || {}, {
      selector: result.selector,
    });

    const priceInput = prompt('מחיר מירבי לפריט זה (ריק אם לא ידוע):', '');
    const maxPrice = priceInput ? Number(priceInput.replace(/[^\d.]/g, '')) : undefined;
    if (maxPrice) await setItemInfo(result.text || row.siteValue, { selector: result.selector, maxPrice });

    document.getElementById('saveStatus').textContent = `נלכד: ${result.selector}`;
    await renderMappings();
  } catch (err) {
    alert(`שגיאה בלכידה: ${err.message}`);
  } finally {
    setTimeout(() => {
      document.getElementById('saveStatus').textContent = '';
    }, 3000);
  }
}

function collectCities() {
  const cities = {};
  const creds = {};
  document.querySelectorAll('.city-row').forEach((row) => {
    const name = row.querySelector('.city-name').value.trim();
    const loginId = row.querySelector('.city-login').value.trim();
    const password = row.querySelector('.city-password')?.value || '';
    if (name) {
      cities[name] = { loginId, notes: '' };
      if (password) creds[name] = password; // passwords kept out of synced settings
    }
  });
  return { cities, creds };
}

async function saveAll() {
  const saves = [...pendingSaves.values()];
  pendingSaves.clear();
  for (const save of saves) await save(); // one at a time: several share one storage key
  const collected = collectCities();
  settings.cities = collected.cities;
  cityCredentials = collected.creds;
  await saveCityCredentials(cityCredentials);
  settings.siteUrl = document.getElementById('siteUrl').value.trim();
  settings.fillDelayMs = Number(document.getElementById('fillDelayMs').value) || 400;
  settings.idLookupWaitMs = Number(document.getElementById('idLookupWaitMs').value) || 12000;
  settings.searchWaitMs = Number(document.getElementById('searchWaitMs').value) || 3000;
  settings.pageWaitMs = Number(document.getElementById('pageWaitMs').value) || 20000;
  // Selectors are defined in code (config.js DEFAULT_SELECTORS) only, not editable
  // here - drop any override left over from before, so code defaults always win.
  delete settings.selectors;
  await saveSettings(settings);
  const status = document.getElementById('saveStatus');
  status.classList.remove('dirty');
  status.textContent = 'נשמר';
  setTimeout(() => {
    if (!pendingSaves.size) status.textContent = '';
  }, 2000);
  renderCities();
  if (saves.length) {
    await renderCategories();
    await renderBudgetSourceLists();
    await renderBudgetBalances();
    await renderMappings();
  }
}

/** Settings export/import covers cities + general timing settings + all
 * operator-taught data (mappings, categories, captured item selectors/prices).
 * Selectors are excluded - they're code-only now. */
async function exportSettings() {
  try {
    const data = {
      cities: settings.cities,
      siteUrl: settings.siteUrl,
      fillDelayMs: settings.fillDelayMs,
      idLookupWaitMs: settings.idLookupWaitMs,
      searchWaitMs: settings.searchWaitMs,
      pageWaitMs: settings.pageWaitMs,
      ...(await exportMappingData()),
    };
    const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = 'assist-request-filler-settings.json';
    // Must be in the DOM for the synthetic click to trigger a download in some
    // Chrome versions - a detached anchor can silently no-op.
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    document.getElementById('saveStatus').textContent = 'הגיבוי הורד';
    setTimeout(() => {
      document.getElementById('saveStatus').textContent = '';
    }, 2000);
  } catch (err) {
    alert(`שגיאה בהורדת ההגדרות: ${err.message}`);
  }
}

async function importSettingsFile(file) {
  try {
    const data = JSON.parse(await file.text());
    if (data.cities) settings.cities = data.cities;
    if (data.siteUrl !== undefined) settings.siteUrl = data.siteUrl;
    if (data.fillDelayMs !== undefined) settings.fillDelayMs = data.fillDelayMs;
    if (data.idLookupWaitMs !== undefined) settings.idLookupWaitMs = data.idLookupWaitMs;
    if (data.searchWaitMs !== undefined) settings.searchWaitMs = data.searchWaitMs;
    if (data.pageWaitMs !== undefined) settings.pageWaitMs = data.pageWaitMs;

    // Mappings, categories, and captured item info (chrome.storage.local).
    await importMappingData(data);

    renderCities();
    await renderCategories();
    await renderBudgetSourceLists();
    await renderMappings();
    document.getElementById('siteUrl').value = settings.siteUrl || '';
    document.getElementById('fillDelayMs').value = settings.fillDelayMs || 400;
    document.getElementById('idLookupWaitMs').value = settings.idLookupWaitMs || 12000;
    document.getElementById('searchWaitMs').value = settings.searchWaitMs || 3000;
    document.getElementById('pageWaitMs').value = settings.pageWaitMs || 20000;

    delete settings.selectors;
    await saveSettings(settings);
    document.getElementById('saveStatus').textContent = 'הגיבוי נטען ונשמר';
  } catch (err) {
    alert(`שגיאה בטעינת קובץ ההגדרות: ${err.message}`);
  } finally {
    setTimeout(() => {
      document.getElementById('saveStatus').textContent = '';
    }, 3000);
  }
}

// Guarded so this module can be imported in a non-browser context (unit tests)
// without executing the browser-only init flow.
if (typeof document !== 'undefined') init();
