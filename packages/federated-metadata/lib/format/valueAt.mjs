/**
 * The reader of the varying-value encoding (docs/implementation/federated-metadata.md, FED-I-3).
 * This module moves to `@dcmjs-org/federated` when that library exists.
 */

/** The format version that the writer gives, and the versions that the reader accepts (FED-U-10). */
export const FORMAT_VERSION = '0.1';
const KNOWN_VERSIONS = [FORMAT_VERSION];

const FORM_KEYS = [
  '_value',
  '_values',
  '_linear',
  '_cycle',
  '_runs',
  '_by',
  '_except',
  '_ref',
  '_absent',
];

/** The marker of a frame that does not have the attribute. The reader gives back no value. */
export const ABSENT = Object.freeze({ _absent: true });

const present = v => (v?._absent ? undefined : v);

/**
 * For a `_runs` list: the first frame index of each run, and the number of earlier frames with the
 * same value (the rank base, used when the list is a grouping index). Computed once for each list.
 */
const runTables = new WeakMap();

function runTable(runs) {
  let table = runTables.get(runs);
  if (!table) {
    const starts = new Array(runs.length);
    const bases = new Array(runs.length);
    const seen = new Map();
    let start = 0;
    runs.forEach(([count, value], k) => {
      starts[k] = start;
      bases[k] = seen.get(value) ?? 0;
      seen.set(value, bases[k] + count);
      start += count;
    });
    table = { starts, bases };
    runTables.set(runs, table);
  }
  return table;
}

/** The index of the run that holds frame `i`. */
function runOf(runs, i) {
  const { starts } = runTable(runs);
  let lo = 0;
  let hi = runs.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (starts[mid] <= i) lo = mid;
    else hi = mid - 1;
  }
  return lo;
}

/** For an index of another form: the group and the rank of each frame, filled up to the frame asked. */
const scans = new WeakMap();

/**
 * The group of frame `i` in a grouping index, and its rank: the position of the frame among the
 * frames of its group (0-based).
 */
function groupAndRank(index, i) {
  if (index?._runs) {
    const k = runOf(index._runs, i);
    const { starts, bases } = runTable(index._runs);
    return [index._runs[k][1], bases[k] + i - starts[k]];
  }
  // A single value that is not encoded: all frames are in one group, and the rank is the frame index.
  if (!isEncoded(index) && !Array.isArray(index)) return [index, i];
  let scan = scans.get(index);
  if (!scan) scans.set(index, (scan = { groups: [], ranks: [], counts: new Map() }));
  for (let j = scan.groups.length; j <= i; j++) {
    const group = Array.isArray(index) ? index[j] : valueAt(index, j);
    const rank = scan.counts.get(group) ?? 0;
    scan.counts.set(group, rank + 1);
    scan.groups.push(group);
    scan.ranks.push(rank);
  }
  return [scan.groups[i], scan.ranks[i]];
}

/** True when `v` is an encoded form, and not a plain naturalized value or a sequence item. */
export function isEncoded(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v) && FORM_KEYS.some(k => k in v);
}

function roundTo(value, precision) {
  return precision === undefined ? value : Number(value.toFixed(precision));
}

/**
 * Returns the value of frame index `i` (0-based) of an encoded value.
 * A `_ref` value is resolved by frameAt, which knows the document.
 *
 * @param {object} [indexes] - the grouping indexes of the display set (`_indexes`), for `_by`
 */
export function valueAt(v, i, indexes) {
  if (Array.isArray(v)) {
    return v.some(isEncoded) ? v.map(c => valueAt(c, i, indexes)) : v;
  }
  if (!isEncoded(v)) return v;
  if (v._absent) return undefined;
  if (v._except && i in v._except) return present(v._except[i]);
  if (v._values && !v._by) return present(v._values[i]);
  if (v._runs) return present(v._runs[runOf(v._runs, i)][1]);
  if (v._by) {
    const index = indexes?.[v._by];
    if (index === undefined) throw new Error(`No grouping index "${v._by}" for a _by value`);
    const [group, rank] = groupAndRank(index, i);
    return valueAt(v._values[group], rank, indexes);
  }
  let out;
  if (v._linear) {
    const { start, step, repeat = 1, period, precision } = v._linear;
    let n = Math.floor(i / repeat);
    if (period) n %= period;
    out = roundTo(start + step * n, precision);
  } else if (v._cycle) {
    out = present(v._cycle[i % v._cycle.length]);
  } else {
    out = present(v._value);
  }
  return v._template ? v._template.replace('{}', String(out)) : out;
}

/**
 * Returns a plain naturalized dataset for frame index `i`. It joins the groups of each document
 * (a display set, an instance map, ...), resolves `_ref` values, and removes the groups. When two
 * documents have an attribute, the first document wins, so give the most specific document first:
 * the display set, the instance map, the series identity, the study, the Patient Study object, the
 * patient (FED-I-17). The display set holds the grouping indexes (`_indexes`) that a `_by` value
 * of the display set or of its instance map uses.
 */
export function frameAt(i, ...documents) {
  const { indexes, entries, vrMap } = resolve(documents);
  const out = {};
  for (const { block, key, v } of entries) setValue(out, block, key, valueAt(v, i, indexes));
  if (vrMap) out._vrMap = vrMap;
  return out;
}

/**
 * The attributes of the documents, in the order of FED-I-3: the first document that has an
 * attribute (also as absent) gives it. `block` is the private block of an element, or undefined.
 */
function resolve(documents) {
  const indexes = {};
  const entries = [];
  const decided = new Set();
  let vrMap;
  for (const doc of documents) {
    if (!doc) continue;
    const version = doc._meta?.version;
    if (version !== undefined && !KNOWN_VERSIONS.includes(version))
      throw new Error(`Unknown federated format version ${version} (FED-U-10)`);
    for (const [name, index] of Object.entries(doc._indexes ?? {})) {
      if (!(name in indexes)) indexes[name] = index;
    }
    for (const [groupName, group] of Object.entries(doc)) {
      if (groupName.startsWith('_') || !group || typeof group !== 'object') continue;
      const block = /^[0-9A-Fa-f]{4}:/.test(groupName) ? groupName : undefined;
      for (const [key, encoded] of Object.entries(group)) {
        const id = block ? `${block}/${key}` : key;
        if (decided.has(id)) continue;
        decided.add(id);
        entries.push({ block, key, v: encoded?._ref ? doc[encoded._ref]?.[key] : encoded });
      }
    }
    if (doc._vrMap) vrMap = { ...vrMap, ...doc._vrMap };
  }
  return { indexes, entries, vrMap };
}

/** Sets one value; a frame that has no element of a private block gets no empty block. */
function setValue(out, block, key, value) {
  if (value === undefined) return;
  if (!block) out[key] = value;
  else {
    if (!Object.hasOwn(out, block)) out[block] = { ...out[block] };
    out[block][key] = value;
  }
}

/** The view of one frame: the reader, the frame index, and the values set on this frame. */
class FrameView {
  constructor(reader, index) {
    this.reader = reader;
    this.index = index;
    this.values = undefined;
  }

  /**
   * Decodes one attribute on each read, and keeps no copy: a cache of each read value costs more
   * memory than the decode costs time, for WSI display sets of many frames. A value that is the
   * same on each frame comes back as the same shared object; a value that changes from frame to
   * frame is a new object on each read. To change a value, set it.
   */
  getAttribute(key) {
    if (this.values?.has(key)) return this.values.get(key);
    return this.reader.getAttribute(this.index, key);
  }

  /** Sets a value on this frame only; undefined removes the attribute. */
  setAttribute(key, value) {
    (this.values ??= new Map()).set(key, value);
  }

  hasAttribute(key) {
    return this.getAttribute(key) !== undefined;
  }

  /** The attributes of the frame. This decodes each attribute. */
  keys() {
    const keys = new Set([...this.reader.keys, ...(this.values?.keys() ?? [])]);
    return [...keys].filter(key => this.getAttribute(key) !== undefined);
  }
}

/** The thin proxy of a FrameView: property access calls getAttribute and setAttribute. */
const frameHandler = {
  get: (view, key) => (typeof key === 'string' ? view.getAttribute(key) : undefined),
  set: (view, key, value) => (view.setAttribute(key, value), true),
  deleteProperty: (view, key) => (view.setAttribute(key, undefined), true),
  has: (view, key) => typeof key === 'string' && view.hasAttribute(key),
  ownKeys: view => view.keys(),
  getOwnPropertyDescriptor: (view, key) => {
    const value = typeof key === 'string' ? view.getAttribute(key) : undefined;
    return value === undefined
      ? undefined
      : { value, writable: true, enumerable: true, configurable: true };
  },
};

/**
 * A reader of the frames of one display set (FED-I-18). Give the documents as for frameAt. The
 * reader resolves the documents one time. A frame is a view of the reader and the frame index: it
 * decodes an attribute only when the caller reads it, so a frame costs nothing for the attributes
 * that nobody reads. `frame(i)` is a Proxy that reads like a plain naturalized dataset, with the
 * same attributes as `frameAt(i, ...documents)`. `view(i)` is the FrameView under the proxy,
 * with `getAttribute` and `setAttribute`. A value that a frame sets stays on that frame only.
 */
export class DisplaySetReader {
  constructor(...documents) {
    const { indexes, entries, vrMap } = resolve(documents);
    this.indexes = indexes;
    this.vrMap = vrMap;
    this.length = documents.find(d => d?._meta?.frames)?._meta.frames;
    // keyword -> encoded value; private block -> (element -> encoded value)
    this.attributes = new Map();
    this.blocks = new Map();
    for (const { block, key, v } of entries) {
      if (!block) this.attributes.set(key, v);
      else {
        if (!this.blocks.has(block)) this.blocks.set(block, new Map());
        this.blocks.get(block).set(key, v);
      }
    }
    this.keys = [...this.attributes.keys(), ...this.blocks.keys(), ...(vrMap ? ['_vrMap'] : [])];
  }

  /** The value of one attribute (or one private block) of frame `i`, or undefined. */
  getAttribute(i, key) {
    if (this.attributes.has(key)) return valueAt(this.attributes.get(key), i, this.indexes);
    const block = this.blocks.get(key);
    if (block) {
      let out;
      for (const [element, v] of block) {
        const value = valueAt(v, i, this.indexes);
        if (value !== undefined) (out ??= {})[element] = value;
      }
      return out;
    }
    return key === '_vrMap' ? this.vrMap : undefined;
  }

  view(i) {
    return new FrameView(this, i);
  }

  frame(i) {
    return new Proxy(this.view(i), frameHandler);
  }
}

export const frameReader = (...documents) => new DisplaySetReader(...documents);
