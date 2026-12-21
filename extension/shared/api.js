/**
 * The catalog item-list read used by catalog-sync.js (runs on every file load and "🔄 רענן").
 * The full request-by-request submit flow lives in ft-direct.js.
 *
 * Note: the `data.list` key of a get/sfmapping call is the binding id of the rule being run
 * (here CATALOG_LIST.rowKey), never a random id - a random key gets an empty answer.
 */
import { getFtAuth } from './ft-auth.js';

export const API_BASE = 'https://ifcjil.formtitan.com/webprojects';

const BIND = {
  paramBudgetLabel: 'fb183616-3946-40fb-a13b-326aa080fd42',
  paramItemAllow: 'cd46524a-afc9-4827-a5f5-e19840dddf42', // household flag: "true" = household prices
};

// The CATALOG item list (repeater s287), loaded by the site when a budget is chosen.
export const CATALOG_LIST = {
  elemUID: '5426e44a-2b95-4ea1-81af-b18886d16e6f',
  rowKey: '0a9e856c-065f-414d-86c9-5061e5034be7',
  childKey: '81aa73d3-bf78-4fff-813b-91bf9463400f',
};

function requireAuth(auth) {
  if (!auth?.headers || !Object.keys(auth.headers).length) {
    throw new Error('אין סשן שמור – התחבר (🔑) תחילה');
  }
}

/** CATALOG item list for one budget. `budgetValue` is the site's picklist spelling (של"מ is
 * "שלמ"). The response's data.complex[CATALOG_LIST.rowKey] holds one record per item. */
export async function buildCatalogListRequest(budgetValue, { auth } = {}) {
  auth = auth || (await getFtAuth());
  requireAuth(auth);
  const data = {
    list: {
      [CATALOG_LIST.rowKey]: {
        'view:p239#-#p239:e687:ftListValue': String(budgetValue),
        childrens: {
          list: {
            [CATALOG_LIST.childKey]: {
              [`param#-#${BIND.paramBudgetLabel}`]: String(budgetValue),
              [`param#-#${BIND.paramItemAllow}`]: 'true',
            },
          },
        },
      },
    },
    ruleUID: null,
    elemUID: CATALOG_LIST.elemUID,
    guid: null,
  };
  return {
    url: `${API_BASE}/get/sfmapping`,
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...auth.headers },
    body: JSON.stringify({ data }),
  };
}

/** Does a FormTitan API result indicate the session is unauthenticated/expired? */
export function isAuthFailure(status, text) {
  if (status === 401 || status === 403) return true;
  if (status && (status < 200 || status >= 300)) return true;
  const t = String(text || '').slice(0, 500).toLowerCase();
  return t.includes('sfsmartv') || t.includes('/smart-v') || (t.includes('<html') && t.includes('login'));
}
