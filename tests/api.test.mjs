import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import './helpers/chrome-stub.mjs';

const { isAuthFailure } = await import('../extension/shared/api.js');

describe('isAuthFailure', () => {
  test('non-2xx and login pages are auth failures', () => {
    assert.equal(isAuthFailure(401, '{}'), true);
    assert.equal(isAuthFailure(302, ''), true);
    assert.equal(isAuthFailure(200, '<html>please login</html>'), true);
    assert.equal(isAuthFailure(200, '{"type":"sfsmartv"}'), true);
  });
  test('a normal 200 sfmapping response is not an auth failure', () => {
    assert.equal(isAuthFailure(200, '{"status":"success","data":{}}'), false);
  });
});
