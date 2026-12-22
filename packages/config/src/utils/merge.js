import logger from '@percy/logger';

const { isArray } = Array;
const { isInteger } = Number;
const { entries } = Object;

// Path segments which can reach a shared prototype
const UNSAFE_SEGMENTS = new Set(['__proto__', 'constructor', 'prototype']);

function isUnsafePath(path) {
  return path.some(key => UNSAFE_SEGMENTS.has(key));
}

// Object.hasOwn is not available on Node 14
function hasOwn(object, key) {
  return Object.prototype.hasOwnProperty.call(object, key);
}

// Returns the value of an own property, never an inherited one
function getOwn(object, key) {
  return object != null && hasOwn(object, key) ? object[key] : undefined;
}

// Creates an empty object or array
function create(array) {
  return array ? [] : {};
}

// Returns true or false if a subject has iterable keys or not
function hasKeys(subj) {
  return isArray(subj) || Object.getPrototypeOf(subj) === Object.prototype;
}

// Returns true if the provided key looks like an array key
const ARRAY_PATH_KEY_REG = /^(\[\d+]|0|[1-9]\d*)$/;

export function isArrayKey(key) {
  return isInteger(key) || ARRAY_PATH_KEY_REG.test(key);
}

// Split a property path string by dot or array notation
export function parsePropertyPath(path) {
  return isArray(path) ? path : path.split('.').reduce((full, part) => {
    return full.concat(part.split('[').reduce((f, p) => {
      if (p.endsWith(']')) p = p.slice(0, -1);
      return f.concat(isArrayKey(p) ? parseInt(p, 10) : (p || []));
    }, []));
  }, []);
}

// Join an array of path parts into a single path string
export function joinPropertyPath(path) {
  path = !Array.isArray(path) ? path : path.filter(Boolean)
    .map(k => isArrayKey(k) ? `[${k}]` : `.${k}`).join('');
  while (path?.startsWith('.')) path = path.substr(1);
  return path;
}

// Gets a value in the object at the path
export function get(object, path, find) {
  return parsePropertyPath(path)
    .reduce((target, key) => target?.[key], object);
}

// Sets a value to the object at the path creating any necessary nested
// objects or arrays along the way
export function set(object, path, value) {
  let parts = parsePropertyPath(path);
  if (isUnsafePath(parts)) return object;

  return parts
    .reduce((target, key, index, path) => {
      if (index < path.length - 1) {
        if (getOwn(target, key) == null) {
          target[key] = create(isArrayKey(path[index + 1]));
        }

        return target[key];
      } else {
        target[key] = value;
        return object;
      }
    }, object);
}

// Deletes properties from an object at the paths
export function del(object, ...paths) {
  return paths.reduce((object, path) => {
    return parsePropertyPath(path)
      .reduce((target, key, index, path) => {
        if (index < path.length - 1) {
          return getOwn(target, key);
        } else {
          delete target?.[key];
          return object;
        }
      }, object);
  }, object);
}

// Maps a value from one path to another, deleting the first path
export function map(object, from, to, transform = v => v) {
  return set(object, to, transform(
    parsePropertyPath(from)
      .reduce((target, key, index, path) => {
        let value = getOwn(target, key);

        if (index === path.length - 1) {
          delete target?.[key];
        }

        return value;
      }, object)
  ));
}

// Steps through an object's properties calling the function with the path and value of each
function walk(object, fn, path = [], visited = new Set()) {
  if (path.length && fn([...path], object) === false) return;
  if (visited.has(object)) return;
  visited.add(object);

  if (object != null && typeof object === 'object') {
    let isArrayObject = isArray(object);

    for (let [key, value] of entries(object)) {
      if (isArrayObject) key = parseInt(key, 10);
      walk(value, fn, [...path, key], new Set(visited));
    }
  }
}

// Recursively mutate and filter empty values from arrays and objects
export function filterEmpty(subject) {
  if (typeof subject === 'object') {
    if (isArray(subject)) {
      for (let i = 0; i < subject.length; i++) {
        if (!filterEmpty(subject[i])) {
          subject.splice(i--, 1);
        }
      }

      return subject.length > 0;
    } else {
      for (let k in subject) {
        if (!filterEmpty(subject[k])) {
          delete subject[k];
        }
      }

      return entries(subject).length > 0;
    }
  } else {
    return subject != null;
  }
}

// Merges source values and returns a new merged value. The map function will be called with a
// property's path, previous value, and next value; it should return an array containing any
// replacement path and value; when a replacement value not defined, values will be merged.
export function merge(sources, map) {
  let ignored = 0;

  let result = sources.reduce((target, source, i) => {
    let isSourceArray = isArray(source);

    walk(source, (path, value) => {
      let ctx = get(target, path.slice(0, -1));
      let key = path[path.length - 1];
      let prev = ctx?.[key];

      // maybe map the property path and/or value
      let [mapped, next] = map?.(path, prev, value) || [];

      // skip the whole subtree when the resulting path is unsafe; checked after
      // mapping since mapping can turn other spellings into unsafe keys
      if (isUnsafePath(mapped?.some((m, i) => m !== path[i]) ? mapped : path)) {
        ignored++;
        return false;
      }

      // update the context and path if changed
      if (mapped?.some((m, i) => m !== path[i])) {
        ctx = get(target, mapped.slice(0, -1));
        path = [...mapped];
      }

      // adjust path to concat array values when necessary
      if (next !== null && (isArray(ctx) || isInteger(key))) {
        path.splice(-1, 1, ctx?.length ?? 0);
      }

      // delete prev values
      if (next === null || (next == null && value === null)) {
        del(target, path);
      }

      // set the next or default value if there is one
      if (next != null || (next !== null && value != null && !hasKeys(value))) {
        set(target ??= create(isSourceArray), path, next ?? value);
      }

      // do not recurse mapped objects
      return next === undefined;
    });

    return target;
  }, undefined);

  // the keys and values are caller-controlled, so only the count is logged
  if (ignored) {
    logger('config').warn(`Ignored ${ignored} unsafe config key${ignored === 1 ? '' : 's'}`);
  }

  return result;
}

export default merge;
