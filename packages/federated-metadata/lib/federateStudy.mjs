import crypto from 'node:crypto';
import { data } from 'dcmjs';
import { groupInstancesBySplitRules, defaultDisplaySetSplitRules } from '@cornerstonejs/metadata';
import { encodeValues } from './format/encodeValues.mjs';
import { ABSENT, valueAt, FORMAT_VERSION } from './format/valueAt.mjs';
import { toGroups, isPrivateBlockKey, GROUP_TABLE_VERSION } from './format/groups.mjs';
import { tierOf, TIER, isIdentifyingUid } from './tiers.mjs';
import { toFhirPatient } from './fhirPatient.mjs';

export { FORMAT_VERSION };

/** `2.25.` and a UUID (version 8) made from a SHA-256 hash of `text` (FED-I-11). */
export function uidFromHash(text) {
  const bytes = crypto.createHash('sha256').update(text).digest().subarray(0, 16);
  bytes[6] = (bytes[6] & 0x0f) | 0x80;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  return `2.25.${BigInt(`0x${bytes.toString('hex')}`)}`;
}

/** The patientKey: a keyed hash of the issuer and the patient ID (FED-I-8). */
export function patientKeyOf(patientID, issuer, salt) {
  return crypto
    .createHmac('sha256', salt)
    .update(`${issuer ?? ''}|${patientID ?? ''}`)
    .digest('hex')
    .slice(0, 40);
}

/** Reads the series and instance numbers of an earlier UID index, so that numbers never change. */
function readNumbers(uidIndex) {
  const series = new Map();
  for (const entry of uidIndex?.series ?? []) {
    const sops = Array.from({ length: entry.count }, (_, i) => valueAt(entry.SOPInstanceUID, i));
    series.set(entry.SeriesInstanceUID, { series: entry.series, sops });
  }
  return series;
}

const byInstanceNumber = (a, b) =>
  (Number(a.InstanceNumber) || 0) - (Number(b.InstanceNumber) || 0) ||
  String(a.SOPInstanceUID).localeCompare(String(b.SOPInstanceUID));

/**
 * Gives each series and each instance its number (FED-I-10). The numbers of an earlier run stay.
 * A new series gets the next series number, in the order of the input. A new instance goes at the
 * end of its series, in InstanceNumber order.
 */
function numberInstances(instances, uidIndex) {
  const series = readNumbers(uidIndex);
  let nextSeries = Math.max(0, ...[...series.values()].map(s => s.series)) + 1;
  const bySeries = new Map();
  for (const instance of instances) {
    const list = bySeries.get(instance.SeriesInstanceUID) ?? [];
    list.push(instance);
    bySeries.set(instance.SeriesInstanceUID, list);
  }
  for (const [seriesUID, list] of bySeries) {
    if (!series.has(seriesUID)) series.set(seriesUID, { series: nextSeries++, sops: [] });
    const entry = series.get(seriesUID);
    const known = new Set(entry.sops);
    entry.sops.push(
      ...list
        .filter(i => !known.has(i.SOPInstanceUID))
        .sort(byInstanceNumber)
        .map(i => i.SOPInstanceUID)
    );
  }
  const numbers = new Map();
  for (const { series: seriesNumber, sops } of series.values()) {
    sops.forEach((sop, i) => numbers.set(sop, { series: seriesNumber, instance: i + 1 }));
  }
  return { series, bySeries, numbers };
}

/** A flat copy of a frame view: own and inherited enumerable attributes. */
function flatten(view) {
  const out = {};
  for (const key in view) {
    if (!key.startsWith('_')) out[key] = view[key];
  }
  return out;
}

function framesOf(instance, numbers) {
  const count = Number(instance.NumberOfFrames) || 1;
  const { series, instance: number } = numbers.get(instance.SOPInstanceUID);
  return Array.from({ length: count }, (_, f) => ({
    dataset: flatten(data.frameDataset(instance, f + 1)),
    vrMap: instance._vrMap,
    series,
    instance: number,
    frame: f + 1,
  }));
}

const UNRESOLVED = Symbol('unresolved');

/** Maps each item of an array; gives back the same array when no item changes. */
function mapItems(value, f) {
  const out = value.map(f);
  if (out.includes(UNRESOLVED)) return UNRESOLVED;
  return out.some((v, i) => v !== value[i]) ? out : value;
}

function mapUids(value, contentUidOf) {
  if (value === null || value === undefined) return value;
  if (Array.isArray(value)) return mapItems(value, v => mapUids(v, contentUidOf));
  return contentUidOf(value) ?? UNRESOLVED;
}

/**
 * Changes each UID in a sequence that identifies data of this study (the study, a series or an
 * instance) to its content UID (FED-I-12). Returns UNRESOLVED when any other identifying UID is
 * in the value, so the caller keeps the original value in the instance map. A value with no
 * changed UID comes back as the same object, so it keeps its dcmjs form (for example a PN value).
 */
function rewriteReferences(value, contentUidOf) {
  if (Array.isArray(value)) return mapItems(value, v => rewriteReferences(v, contentUidOf));
  if (!value || typeof value !== 'object') return value;
  let out;
  for (const [key, v] of Object.entries(value)) {
    const rewritten = isIdentifyingUid(key)
      ? mapUids(v, contentUidOf)
      : rewriteReferences(v, contentUidOf);
    if (rewritten === UNRESOLVED) return UNRESOLVED;
    if (rewritten !== v) (out ??= { ...value })[key] = rewritten;
  }
  return out ?? value;
}

/** Encodes the private block `key` element by element, so that frameAt can read it. */
function encodePrivateBlock(frames, key, encode) {
  const elements = new Set(frames.flatMap(fr => Object.keys(fr.dataset[key] ?? {})));
  const block = {};
  for (const element of elements) {
    block[element] = encode(frames.map(fr => fr.dataset[key]?.[element]));
  }
  return block;
}

function privateVrMap(frames, keys) {
  const out = {};
  for (const fr of frames) {
    for (const key of keys) {
      if (fr.vrMap?.[key]) out[key] = { ...out[key], ...fr.vrMap[key] };
    }
  }
  return Object.keys(out).length ? out : undefined;
}

/** The attributes of one tier, from one dataset, as [keyword, value] entries. */
const entriesOfTier = (dataset, tier) =>
  Object.entries(dataset).filter(([k]) => !isPrivateBlockKey(k) && tierOf(k) === tier);

// Strict: an absent value (undefined) and an empty value (null) differ.
const same = (a, b) => a === b || JSON.stringify(a) === JSON.stringify(b);

const SHARED_TIERS = new Set([TIER.PATIENT, TIER.PATIENT_STUDY, TIER.STUDY, TIER.SERIES]);

/**
 * @param {string} studyKey - the study UID of the documents (content or original), so that two
 * studies with the same structure get different display-set UIDs (FED-I-11)
 * @param {function} sharedOf - (frame, tier) => the dataset that gave the shared document of `tier`
 * for that frame: the first instance of the study, or the first instance of the series.
 */
function buildDisplaySet(frames, ruleId, studyKey, contentUidOf, sharedOf) {
  const framePaths = frames.map(fr => `${fr.series}/${fr.instance}/${fr.frame}`);
  // FED-I-2: the grouping index `instance` gives each frame the 0-based group of its instance, in
  // display-set order. It is only a grouping, and it does not hold the instance numbers.
  const groupOf = new Map();
  const instanceGroups = frames.map(fr => {
    const key = `${fr.series}/${fr.instance}`;
    if (!groupOf.has(key)) groupOf.set(key, groupOf.size);
    return groupOf.get(key);
  });
  const indexes = { instance: instanceGroups };
  const encode = values => encodeValues(values, { indexes });
  const displaySetUID = uidFromHash(JSON.stringify([studyKey, ruleId, framePaths]));
  const keys = new Set(frames.flatMap(fr => Object.keys(fr.dataset)));
  // An attribute of a shared document that a frame does not have must also come back as absent.
  for (const tier of SHARED_TIERS)
    for (const ds of new Set(frames.map(fr => sharedOf(fr, tier))))
      for (const [key] of entriesOfTier(ds, tier)) keys.add(key);
  const content = [];
  const instance = [];
  const privateKeys = [];
  for (const key of keys) {
    if (isPrivateBlockKey(key)) {
      privateKeys.push(key);
      content.push([key, encodePrivateBlock(frames, key, encode)]);
      continue;
    }
    const tier = tierOf(key);
    const values = frames.map(fr => fr.dataset[key]);
    if (tier === TIER.CONTENT) {
      const rewritten = values.map(v => rewriteReferences(v, contentUidOf));
      if (!rewritten.includes(UNRESOLVED)) {
        content.push([key, encode(rewritten)]);
      } else {
        instance.push([key, encode(values)]);
      }
    } else if (tier === TIER.INSTANCE) {
      instance.push([key, encode(values)]);
    } else if (
      SHARED_TIERS.has(tier) &&
      key !== 'SeriesInstanceUID' &&
      frames.some((fr, j) => !same(values[j], sharedOf(fr, tier)[key]))
    ) {
      // FED-I-17: a frame differs from the shared document, so the instance map overrides it.
      const encoded = encode(values);
      instance.push([key, encoded === undefined ? ABSENT : encoded]);
    }
  }
  const meta = { version: FORMAT_VERSION, displaySetUID, frames: frames.length };
  const displaySet = {
    _meta: { format: 'federated-displayset', ...meta, standard: GROUP_TABLE_VERSION, rule: ruleId },
    ...toGroups(content),
    _indexes: { instance: encodeValues(instanceGroups) },
    _frames: {
      series: encode(frames.map(fr => fr.series)),
      instance: encode(frames.map(fr => fr.instance)),
      frame: encode(frames.map(fr => fr.frame)),
    },
  };
  const vrMap = privateVrMap(frames, privateKeys);
  if (vrMap) displaySet._vrMap = vrMap;
  instance.push(['SeriesInstanceUID', encode(frames.map(fr => fr.dataset.SeriesInstanceUID))]);
  const instanceMap = {
    _meta: { format: 'federated-instances', ...meta },
    ...toGroups(instance),
    _frame: encode(frames.map(fr => fr.frame)),
  };
  return { displaySetUID, displaySet, instanceMap };
}

function splitSeries(list, splitRules) {
  const unmatched = [];
  const groups = groupInstancesBySplitRules(list, splitRules, i => unmatched.push(i));
  const out = groups.map(g => ({ ruleId: g.matchedRule?.id ?? 'unknown', instances: g.instances }));
  if (unmatched.length)
    out.push({ ruleId: 'unmatched', instances: unmatched.sort(byInstanceNumber) });
  return out;
}

/**
 * Merges a new patient document into an existing one (FED-I-8). The newest study gives the
 * patient attributes. The study list holds each study one time.
 */
export function mergePatientDocument(existing, incoming) {
  if (!existing) return incoming;
  if (existing._meta?.version !== undefined && existing._meta.version !== FORMAT_VERSION)
    throw new Error(
      `The existing patient document has format version ${existing._meta.version}, ` +
        `not ${FORMAT_VERSION}; the documents of two versions do not merge`
    );
  const when = s => `${s.StudyDate ?? ''}${s.StudyTime ?? ''}`;
  const newest = docs => docs._studies.map(when).sort().at(-1) ?? '';
  const incomingUIDs = new Set(incoming._studies.map(s => s.StudyInstanceUID));
  const studies = [
    ...existing._studies.filter(s => !incomingUIDs.has(s.StudyInstanceUID)),
    ...incoming._studies,
  ];
  const winner = newest(incoming) >= newest(existing) ? incoming : existing;
  return { ...winner, _studies: studies };
}

/**
 * Makes the federated documents of one study, in memory (FED-I-1).
 *
 * With `uids: 'original'` (FED-I-16), the documents keep the original UIDs: no root, no study
 * number and no UID index file are needed, and the content paths use the StudyInstanceUID. Use it
 * in memory only, never for content that is published (FED-U-16).
 *
 * @param {Object[]} instances - the naturalized instances of one study (dcmjs 1.x)
 * @param {Object} options
 * @param {'content'|'original'} [options.uids='content'] - the UIDs in the documents
 * @param {string} [options.root] - the UID root of the local system; required for content UIDs
 * @param {number} [options.study] - the study number; required for content UIDs
 * @param {Object} [options.uidIndex] - the UID index of an earlier run, to keep the numbers
 * @param {string} [options.patientSalt] - the salt of the patientKey; when absent, no patient
 * documents, and the study document holds the patient attributes
 * @param {Object} [options.splitRules] - a `@cornerstonejs/metadata` split rule set
 * @param {string} [options.profile='original'] - the profile id
 * @param {'split'|'single'} [options.layout='split'] - `single` (FED-I-19) needs `uids: 'original'`
 * @returns {{ files: Map<string, Object>, uidIndex?: Object, patientKey?: string }}
 */
export function federateStudy(instances, options) {
  const {
    uids = 'content',
    root,
    study,
    uidIndex,
    patientSalt,
    splitRules = defaultDisplaySetSplitRules,
    profile = 'original',
    layout = 'split',
  } = options;
  if (!['content', 'original'].includes(uids)) throw new Error(`Unknown uids: ${uids}`);
  if (!['split', 'single'].includes(layout)) throw new Error(`Unknown layout: ${layout}`);
  const original = uids === 'original';
  if (layout === 'single' && !original)
    throw new Error("layout: 'single' needs uids: 'original' (FED-U-18)");
  if (!original && (!root || !Number.isInteger(study) || study < 1))
    throw new Error("federateStudy needs a root and a study number, or uids: 'original'");
  if (!instances.length) throw new Error('federateStudy needs at least one instance');
  const studyUID = instances[0].StudyInstanceUID;
  if (instances.some(i => i.StudyInstanceUID !== studyUID))
    throw new Error('All the instances must be in one study');

  const { series, bySeries, numbers } = numberInstances(instances, uidIndex);
  const contentUids = new Map([[studyUID, `${root}.${study}`]]);
  for (const [seriesUID, entry] of series)
    contentUids.set(seriesUID, `${root}.${study}.${entry.series}`);
  for (const [sop, n] of numbers)
    contentUids.set(sop, `${root}.${study}.${n.series}.${n.instance}`);
  const contentUidOf = original ? uid => uid : uid => contentUids.get(uid);
  const files = new Map();
  const contentRoot = `content/${original ? studyUID : study}`;
  const profileRoot = `identity/${profile}/studies/${studyUID}`;
  const viewIndex = [];
  // The shared documents come from the first instance of the study, and of each series.
  const first = instances[0];
  const sharedOf = (frame, tier) =>
    tier === TIER.SERIES ? bySeries.get(frame.dataset.SeriesInstanceUID)[0] : first;

  for (const [seriesUID, list] of bySeries) {
    for (const { ruleId, instances: groupInstances } of splitSeries(list, splitRules)) {
      const frames = groupInstances.flatMap(i => framesOf(i, numbers));
      const { displaySetUID, displaySet, instanceMap } = buildDisplaySet(
        frames,
        ruleId,
        // The content study UID in content mode, so the hash never holds the original UID.
        contentUidOf(studyUID),
        contentUidOf,
        sharedOf
      );
      instanceMap._meta.profile = profile;
      files.set(`${contentRoot}/displaysets/${displaySetUID}/metadata.json`, displaySet);
      files.set(`${profileRoot}/instances/${displaySetUID}.json`, instanceMap);
      const head = frames[0].dataset;
      viewIndex.push({
        DisplaySetUID: displaySetUID,
        SeriesNumber: head.SeriesNumber,
        Modality: head.Modality,
        SeriesDescription: head.SeriesDescription,
        SOPClassUID: head.SOPClassUID,
        NumberOfFrames: frames.length,
        rule: ruleId,
        series: series.get(seriesUID).series,
        href: `../../displaysets/${displaySetUID}/metadata.json`,
      });
    }
  }
  files.set(`${contentRoot}/views/default/index.json`, viewIndex);

  const meta = format => ({ format, version: FORMAT_VERSION, profile });
  // Series index and the shared series identity objects (FED-I-7)
  const identities = [];
  const seriesIndex = [];
  for (const [seriesUID, list] of bySeries) {
    const head = list[0];
    const identity = {
      _meta: meta('federated-series-identity'),
      ...toGroups(entriesOfTier(head, TIER.SERIES).filter(([k]) => k !== 'SeriesInstanceUID')),
    };
    const text = JSON.stringify(identity);
    let n = identities.indexOf(text) + 1;
    if (!n) n = identities.push(text);
    seriesIndex.push({
      SeriesInstanceUID: seriesUID,
      SeriesNumber: head.SeriesNumber,
      Modality: head.Modality,
      NumberOfSeriesRelatedInstances: list.length,
      series: series.get(seriesUID).series,
      identity: `identity/${n}.json`,
    });
  }
  identities.forEach((text, i) =>
    files.set(`${profileRoot}/series/identity/${i + 1}.json`, JSON.parse(text))
  );
  files.set(`${profileRoot}/series/index.json`, seriesIndex);

  const modalities = [...new Set(instances.map(i => i.Modality).filter(Boolean))];
  const patientKey = patientSalt
    ? patientKeyOf(first.PatientID, first.IssuerOfPatientID, patientSalt)
    : undefined;
  files.set(`${profileRoot}/index.json`, {
    _meta: meta('federated-study'),
    // FED-I-8: with no patient document, the study document holds the patient attributes.
    ...toGroups([
      ...entriesOfTier(first, TIER.STUDY),
      ...(patientKey ? [] : entriesOfTier(first, TIER.PATIENT)),
    ]),
    _summary: {
      ModalitiesInStudy: modalities,
      NumberOfStudyRelatedSeries: bySeries.size,
      NumberOfStudyRelatedInstances: instances.length,
    },
    _links: {
      content: `../../../../${contentRoot}/`,
      series: 'series/index.json',
      instances: 'instances/',
      patientStudy: 'patient-study.json',
      ...(patientKey ? { patient: `../../patients/${patientKey}/index.json` } : {}),
    },
  });
  files.set(`${profileRoot}/patient-study.json`, {
    _meta: meta('federated-patient-study'),
    ...toGroups(entriesOfTier(first, TIER.PATIENT_STUDY)),
  });

  if (patientKey) {
    const patientRoot = `identity/${profile}/patients/${patientKey}`;
    const patientDoc = {
      _meta: meta('federated-patient'),
      ...toGroups(entriesOfTier(first, TIER.PATIENT)),
      _studies: [
        {
          StudyInstanceUID: studyUID,
          StudyDate: first.StudyDate,
          StudyTime: first.StudyTime,
          ModalitiesInStudy: modalities,
          href: `../../studies/${studyUID}/index.json`,
        },
      ],
    };
    files.set(`${patientRoot}/index.json`, patientDoc);
    files.set(
      `${patientRoot}/patient.fhir.json`,
      toFhirPatient(
        patientDoc.Patient,
        patientKey,
        `federatedmetadata/${FORMAT_VERSION}#${profile}`
      )
    );
  }

  const newUidIndex = {
    _meta: { format: 'federated-uid-index', version: FORMAT_VERSION, root },
    study,
    StudyInstanceUID: studyUID,
    series: [...series.entries()]
      .sort((a, b) => a[1].series - b[1].series)
      .map(([seriesUID, entry]) => ({
        series: entry.series,
        SeriesInstanceUID: seriesUID,
        count: entry.sops.length,
        SOPInstanceUID: encodeValues(entry.sops),
      })),
  };
  if (!original) files.set(`local/studies/${study}/uid-index.json`, newUidIndex);
  if (layout === 'single') return { files: singleLayout(files, studyUID, profile), patientKey };
  return { files, uidIndex: newUidIndex, patientKey };
}

/** Joins the groups of documents; the first document wins for an attribute (as in frameAt). */
function joinGroups(...documents) {
  const out = {};
  for (const doc of documents) {
    for (const [name, group] of Object.entries(doc)) {
      if (name.startsWith('_')) continue;
      out[name] = { ...group, ...out[name] };
    }
  }
  return out;
}

/**
 * FED-I-19: the single layout of the original-UID documents. A client reads the series query
 * first; it links the study file, the patient file and one file for each display set, which the
 * client then reads in parallel. A display-set file holds the display set and its instance map.
 */
function singleLayout(split, studyUID, profile) {
  const id = `identity/${profile}/studies/${studyUID}`;
  const contentRoot = `content/${studyUID}`;
  const root = `studies/${studyUID}/federated`;
  const files = new Map();
  const study = split.get(`${id}/index.json`);
  const patientPath = [...split.keys()].find(p => /\/patients\/[^/]+\/index\.json$/.test(p));
  const view = split.get(`${contentRoot}/views/default/index.json`);
  for (const { DisplaySetUID } of view) {
    const ds = split.get(`${contentRoot}/displaysets/${DisplaySetUID}/metadata.json`);
    const im = split.get(`${id}/instances/${DisplaySetUID}.json`);
    const { _meta, _indexes, _frames, _vrMap } = ds;
    files.set(`${root}/displaysets/${DisplaySetUID}.json`, {
      _meta: { ..._meta, format: 'federated-displayset-single', uids: 'original', profile },
      ...joinGroups(ds, im),
      _indexes,
      _frames,
      ...(_vrMap ? { _vrMap } : {}),
    });
  }
  const series = split.get(`${id}/series/index.json`).map(({ identity, ...entry }) => ({
    ...entry,
    document: split.get(`${id}/series/${identity}`),
    displaySets: view
      .filter(d => d.series === entry.series)
      .map(({ href, ...d }) => ({ ...d, href: `displaysets/${d.DisplaySetUID}.json` })),
  }));
  const links = { study: 'study.json' };
  if (patientPath) {
    const key = patientPath.split('/').at(-2);
    links.patient = `../../../patients/${key}/index.json`;
    const patient = split.get(patientPath);
    files.set(`patients/${key}/index.json`, {
      ...patient,
      _studies: patient._studies.map(s => ({ ...s, href: `../../${root}/series.json` })),
    });
    files.set(
      `patients/${key}/patient.fhir.json`,
      split.get(patientPath.replace(/index\.json$/, 'patient.fhir.json'))
    );
  }
  files.set(`${root}/series.json`, {
    _meta: { format: 'federated-series-query', version: FORMAT_VERSION, profile, uids: 'original' },
    _links: links,
    series,
  });
  files.set(`${root}/study.json`, {
    _meta: { ...study._meta, uids: 'original' },
    ...joinGroups(study, split.get(`${id}/patient-study.json`)),
    _summary: study._summary,
  });
  return files;
}
