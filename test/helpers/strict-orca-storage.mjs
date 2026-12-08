/**
 * Strict Orca 1.4.297 `storage.set` parity validator for Node unit tests.
 *
 * Mirrors real Orca host Zod `z.json()` validation over Node IPC structured clone:
 * rejects `undefined` properties (even nested), sparse arrays / `undefined` array
 * elements, `NaN`, `Infinity`, `-Infinity`, `BigInt`, `Symbol`, `Function`, `Date`,
 * `Map`, `Set`, `RegExp`, `Error`, binary views, and non-plain objects — WITHOUT
 * pre-stringifying them away!
 */

function isPlainObject(value) {
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function validateJsonNode(value, seen) {
  if (value === null) return;
  const type = typeof value;
  if (type === 'boolean' || type === 'string') return;
  if (type === 'number') {
    if (!Number.isFinite(value)) {
      throw Object.assign(new Error('value: Invalid input'), { code: 'invalid_params' });
    }
    return;
  }
  if (type !== 'object') {
    throw Object.assign(new Error('value: Invalid input'), { code: 'invalid_params' });
  }
  if (seen.has(value)) {
    throw Object.assign(new Error('value: Invalid input'), { code: 'invalid_params' });
  }
  seen.add(value);
  try {
    if (Array.isArray(value)) {
      for (let i = 0; i < value.length; i += 1) {
        if (!(i in value)) {
          throw Object.assign(new Error('value: Invalid input'), { code: 'invalid_params' });
        }
        validateJsonNode(value[i], seen);
      }
      return;
    }
    if (!isPlainObject(value)) {
      throw Object.assign(new Error('value: Invalid input'), { code: 'invalid_params' });
    }
    if (Object.getOwnPropertySymbols(value).length > 0) {
      throw Object.assign(new Error('value: Invalid input'), { code: 'invalid_params' });
    }
    for (const key of Object.keys(value)) {
      validateJsonNode(value[key], seen);
    }
  } finally {
    seen.delete(value);
  }
}

export function assertStrictOrcaStorageSet(key, value) {
  if (typeof key !== 'string' || key.length < 1) {
    throw Object.assign(
      new Error('Too small: expected string to have >=1 characters'),
      { code: 'invalid_params' },
    );
  }
  validateJsonNode(value, new Set());
}
