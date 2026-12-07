import { ABSENT, isEncoded, valueAt } from './valueAt.mjs';

/** Fraction of frames that can be exceptions of a single or a computed value. */
const MAX_EXCEPTIONS = 0.1;
const MAX_CYCLE = 16;

// The reader gives undefined for the ABSENT marker, so the two are the same value here.
const marked = v => (v === undefined ? ABSENT : v);
const same = (a, b) => JSON.stringify(marked(a)) === JSON.stringify(marked(b));
const isPrimitive = v => v === null || typeof v === 'number' || typeof v === 'string';
const maxExceptions = n => Math.max(1, Math.floor(n * MAX_EXCEPTIONS));

function decimals(x) {
  const s = String(x);
  if (/e/i.test(s)) return undefined;
  const dot = s.indexOf('.');
  return dot < 0 ? 0 : s.length - dot - 1;
}

function mode(list, keyOf = v => JSON.stringify(v)) {
  const counts = new Map();
  let best;
  let bestCount = 0;
  for (const v of list) {
    const key = keyOf(v);
    const count = (counts.get(key)?.count ?? 0) + 1;
    counts.set(key, { count, v });
    if (count > bestCount) {
      bestCount = count;
      best = v;
    }
  }
  return best;
}

function single(values) {
  return values.every(v => same(v, values[0])) ? values[0] : undefined;
}

/** One form for each component of a multi-valued attribute. */
function components(values, indexes) {
  const length = values[0]?.length;
  if (!Array.isArray(values[0]) || !length) return undefined;
  const ok = values.every(v => Array.isArray(v) && v.length === length && v.every(isPrimitive));
  if (!ok) return undefined;
  return Array.from({ length }, (_, j) =>
    encodeValues(
      values.map(v => v[j]),
      { indexes }
    )
  );
}

/** The run of equal neighbours in `keys`, as [count, key] pairs. */
export function runsOf(keys) {
  const out = [];
  for (let i = 0; i < keys.length; i++) {
    if (i && keys[i] === keys[i - 1]) out[out.length - 1][0]++;
    else out.push([1, keys[i]]);
  }
  return out;
}

/** `_runs`: run-length encoding of equal values, as [count, value] pairs of plain values. */
function runs(values) {
  const counts = runsOf(values.map(v => JSON.stringify(v)));
  if (counts.length < 2 || counts.length > values.length / 2) return undefined;
  let start = 0;
  return {
    _runs: counts.map(([count]) => {
      const run = [count, values[start]];
      start += count;
      return run;
    }),
  };
}

/**
 * `_by`: one table value for each group of a grouping index of the display set. The table value
 * is itself encoded over the frames of its group, in frame order, so a tile position is a form
 * inside its level.
 */
function by(values, indexes) {
  let best;
  for (const [name, groups] of Object.entries(indexes ?? {})) {
    const size = groups.reduce((m, g) => Math.max(m, g + 1), 0);
    if (size < 2 || size === values.length) continue;
    const members = Array.from({ length: size }, () => []);
    values.forEach((v, i) => members[groups[i]].push(v));
    const candidate = { _by: name, _values: members.map(list => encodeValues(list)) };
    if (!best || JSON.stringify(candidate).length < JSON.stringify(best).length) best = candidate;
  }
  return best;
}

/** `start + step * n`, with an optional run length (`repeat`), `period` and exceptions. */
function linear(values) {
  const n = values.length;
  if (n < 3 || !values.every(v => typeof v === 'number' && Number.isFinite(v))) return undefined;
  const precisions = values.map(decimals);
  if (precisions.includes(undefined)) return undefined;
  // No spread: a WSI display set has more frames than the stack allows as arguments.
  const precision = precisions.reduce((a, b) => Math.max(a, b), 0);
  const round = x => Number(x.toFixed(precision));

  let repeat = 1;
  while (repeat < n && values[repeat] === values[0]) repeat++;
  if (repeat === n) return undefined;
  const reduced = values.filter((_, i) => i % repeat === 0);
  if (reduced.length < 2) return undefined;

  const step = mode(reduced.slice(1).map((v, j) => round(v - reduced[j])));
  const formWith = period => {
    const start = mode(reduced.map((v, j) => round(v - step * (period ? j % period : j))));
    const form = { start, step };
    if (repeat > 1) form.repeat = repeat;
    if (period) form.period = period;
    if (precision > 0) form.precision = precision;
    return withExceptions({ _linear: form }, values);
  };
  // A period: the sequence starts again, for example the column of a tile in a raster of tiles.
  const period = reduced.indexOf(reduced[0], 1);
  return (period > 1 && formWith(period)) || formWith();
}

/** A UID or another text made from a counter: `prefix{}` and a linear number. */
function template(values) {
  if (!values.every(v => typeof v === 'string')) return undefined;
  const parts = values.map(v => /^(.*\.)(0|[1-9]\d{0,14})$/.exec(v));
  if (parts.some(p => !p || p[1] !== parts[0][1])) return undefined;
  const numbers = parts.map(p => Number(p[2]));
  const encoded = linear(numbers);
  if (!encoded?._linear) return undefined;
  const result = { _template: `${parts[0][1]}{}`, _linear: encoded._linear };
  if (encoded._except) {
    result._except = Object.fromEntries(Object.keys(encoded._except).map(i => [i, values[i]]));
  }
  return result;
}

function cycle(values) {
  const n = values.length;
  for (let p = 2; p <= Math.min(MAX_CYCLE, Math.floor(n / 2)); p++) {
    if (values.every((v, i) => same(v, values[i % p]))) return { _cycle: values.slice(0, p) };
  }
  return undefined;
}

function exceptions(values) {
  return withExceptions({ _value: mode(values) }, values);
}

/** Adds `_except` for each frame that `form` does not give, or rejects the form. */
function withExceptions(form, values) {
  const except = {};
  let count = 0;
  for (let i = 0; i < values.length; i++) {
    if (!same(valueAt(form, i), values[i])) {
      except[i] = values[i];
      if (++count > maxExceptions(values.length)) return undefined;
    }
  }
  return count ? { ...form, _except: except } : form;
}

function decodesTo(encoded, values, indexes) {
  return values.every((v, i) => same(valueAt(encoded, i, indexes), v));
}

/**
 * Encodes the values of one attribute over the frames of a display set (FED-I-2). A single value
 * wins at once. Otherwise the smallest form (as JSON) that gives back each original value wins, so
 * the encoding is always lossless; on equal size the earlier form wins. A frame that does not have
 * the attribute gets the `ABSENT` marker, and the reader gives back no value for it. `_values` is
 * used only when no other form gives back the values.
 *
 * @param {Array} values - one value for each frame, in display-set order
 * @param {object} [options]
 * @param {Object<string, number[]>} [options.indexes] - the grouping indexes of the display set: for
 *   each index name, the 0-based group of each frame
 * @returns the encoded value, or undefined when no frame has the attribute
 */
export function encodeValues(values, { indexes } = {}) {
  if (!values.length || values.every(v => v === undefined)) return undefined;
  // An absent attribute and an empty attribute (null) stay apart.
  const normalized = values.map(marked);
  const one = single(normalized);
  if (one !== undefined) return one;
  let best;
  let bestSize = Infinity;
  for (const form of [components, template, linear, cycle, runs, by, exceptions]) {
    const encoded = form(normalized, indexes);
    if (encoded === undefined) continue;
    const size = JSON.stringify(encoded).length;
    if (size < bestSize && decodesTo(encoded, normalized, indexes)) {
      best = encoded;
      bestSize = size;
    }
  }
  return best ?? { _values: normalized };
}
