/**
 * One login per city, so several cities can be worked on at once from the same browser.
 *
 * Every site call carries its session in two token headers (see ft-login.js), so a call acts
 * for whichever city's tokens it carries. What a call can NOT take from the headers is the
 * operator's own values (account id, name, phone…), which the site puts in the page
 * (`svParams` of <script id="__FT__STATIC__">) for the browser's current login. So right after
 * each city's login we read the home page once and keep that city's svParams next to its
 * tokens; from then on that city's calls use its own tokens and values, whichever city the
 * browser's site tab happens to show.
 *
 * Before a city is kept, its page values are checked to really be that city's login (the
 * operator id number on the page must be the city's login id, and no other city may have the
 * same account) - so a request can never be sent for one city with another city's account.
 *
 * Stored in chrome.storage.local.cityAuth: { [city]: { headers, svParams, ts, loginId } }.
 */
import { normalizeIdNumber } from './utils.js';

export const ACCOUNT_PARAM = 'ec14481b-095b-44b8-875c-69e87aa34b2f';
export const OPERATOR_ID_PARAM = 'a5193b3f-c494-4335-b616-32359d842ab2';
export const OPERATOR_NAME_PARAM = 'fc2f8f77-68cc-4cd0-ab4c-28a66cb50b48';
const KEY = 'cityAuth';

const sameId = (a, b) => {
  const n = (v) => normalizeIdNumber(String(v ?? '')).replace(/^0+/, '');
  return Boolean(n(a)) && n(a) === n(b);
};

/**
 * Is `svParams` the page of `loginId`'s login (and not the account of another stored city)?
 * Returns { ok:true } or { ok:false, error }.
 */
export function checkCityIdentity({ city, svParams, loginId, others = {} }) {
  const account = svParams?.[ACCOUNT_PARAM];
  if (!account) return { ok: false, error: 'לא נמצא מזהה החשבון בדף האתר' };
  const opId = svParams?.[OPERATOR_ID_PARAM];
  if (!sameId(opId, loginId)) {
    return {
      ok: false,
      error: `הדף שנקרא שייך למשתמש אחר (ת.ז. ${opId || 'לא ידועה'} ולא ${loginId}) – לא נשמר, כדי שלא יישלחו בקשות מחשבון לא נכון`,
    };
  }
  for (const [other, auth] of Object.entries(others)) {
    if (other !== city && auth?.svParams?.[ACCOUNT_PARAM] === account) {
      return { ok: false, error: `החשבון זהה לחשבון של ${other} – לא נשמר` };
    }
  }
  return { ok: true };
}

export async function getAllCityAuth() {
  const got = await chrome.storage.local.get(KEY);
  return got[KEY] || {};
}

export async function getCityAuth(city) {
  return (await getAllCityAuth())[city] || null;
}

export async function saveCityAuth(city, auth) {
  const all = await getAllCityAuth();
  all[city] = auth;
  await chrome.storage.local.set({ [KEY]: all });
  return auth;
}

export async function clearCityAuth(city) {
  const all = await getAllCityAuth();
  delete all[city];
  await chrome.storage.local.set({ [KEY]: all });
}

/** The operator's display name on the site, for the city card ('' if unknown). */
export function operatorName(auth) {
  return String(auth?.svParams?.[OPERATOR_NAME_PARAM] || '');
}
