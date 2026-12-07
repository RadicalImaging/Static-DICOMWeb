// Round trip: each frame of federateStudy (uids: 'original') against flatten(frameDataset()) of the source.
// usage: node verify.mjs <dataset> [maxFramesPerDisplaySet]
import fs from 'fs';
import { data } from 'dcmjs';
import { readStudyInstances } from '../lib/createMain.mjs';
import { federateStudy, frameAt, frameReader, tierOf, TIER } from '../lib/index.mjs';

const [name, maxArg] = process.argv.slice(2);
const max = Number(maxArg || Infinity);
const dicomdir = `${process.env.FEDBENCH}/${name}/dicomweb`;
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
let checked = 0;
let failures = 0;
const byKey = {};

for (const studyUID of fs
  .readdirSync(`${dicomdir}/studies`)
  .filter(s => fs.existsSync(`${dicomdir}/studies/${s}/series`))) {
  const instances = readStudyInstances(dicomdir, studyUID);
  const bySop = new Map(instances.map(i => [i.SOPInstanceUID, i]));
  const single = process.env.SINGLE === '1';
  const { files, patientKey } = federateStudy(instances, { uids: 'original', patientSalt: 'x' });
  const one =
    single &&
    federateStudy(instances, { uids: 'original', patientSalt: 'x', layout: 'single' }).files;
  const query = one && one.get(`studies/${studyUID}/federated/series.json`);
  const id = `identity/original/studies/${studyUID}`;
  const study = files.get(`${id}/index.json`);
  const patientStudy = files.get(`${id}/patient-study.json`);
  const patient = files.get(`identity/original/patients/${patientKey}/index.json`);
  const seriesIndex = files.get(`${id}/series/index.json`);
  for (const d of files.get(`content/${studyUID}/views/default/index.json`)) {
    const ds = files.get(`content/${studyUID}/displaysets/${d.DisplaySetUID}/metadata.json`);
    const im = files.get(`${id}/instances/${d.DisplaySetUID}.json`);
    const sid = files.get(`${id}/series/${seriesIndex.find(s => s.series === d.series).identity}`);
    const n = ds._meta.frames;
    // All frames, or a spread of frames that includes the first and last frame.
    const stride = Math.max(1, Math.floor(n / Math.min(n, max)));
    const reader = single
      ? frameReader(
          one.get(`studies/${studyUID}/federated/displaysets/${d.DisplaySetUID}.json`),
          query.series.find(s => s.series === d.series).document,
          one.get(`studies/${studyUID}/federated/study.json`),
          one.get(`patients/${patientKey}/index.json`)
        )
      : frameReader(ds, im, sid, study, patientStudy, patient);
    const indexes = new Set([n - 1]);
    for (let i = 0; i < n; i += stride) indexes.add(i);
    for (const i of indexes) {
      const got = reader.frame(i);
      const source = bySop.get(got.SOPInstanceUID);
      const view = data.frameDataset(source, frameAtNumber(ds, im, i));
      const extra = [];
      for (const k in got) if (!k.startsWith('_') && !(k in view)) extra.push(k);
      for (const k of extra) {
        byKey['extra:' + k] = (byKey['extra:' + k] || 0) + 1;
        failures++;
      }
      for (const key in view) {
        if (key.startsWith('_') || tierOf(key) === TIER.DROP) continue;
        const sorted = o =>
          o && typeof o === 'object' && !Array.isArray(o) && key.includes(':')
            ? Object.fromEntries(Object.entries(o).sort())
            : o;
        if (!same(sorted(got[key]), sorted(view[key]))) {
          const kind = key.includes(':') ? 'private' : key;
          byKey[kind] = (byKey[kind] || 0) + 1;
          if (failures++ < 3 && key === 'PatientAge')
            console.log(
              'DIFF',
              d.rule,
              i,
              key,
              key === 'PatientAge'
                ? JSON.stringify([got[key], view[key]])
                : key.includes(':')
                  ? JSON.stringify([
                      Object.keys(got[key]).filter(k => !(k in view[key])),
                      Object.keys(view[key]).join() === Object.keys(got[key]).join(),
                    ]) +
                    JSON.stringify(
                      Object.keys({ ...got[key], ...view[key] })
                        .filter(k => !same(got[key]?.[k], view[key]?.[k]))
                        .map(k => [k, got[key]?.[k], view[key]?.[k]])
                    ).slice(0, 400)
                  : ''
            );
        }
      }
      checked++;
    }
  }
}
console.log(
  `${name}${process.env.SINGLE === '1' ? ' (single)' : ''}: ${checked} frames checked, ${failures} differences`,
  JSON.stringify(byKey)
);

function frameAtNumber(ds, im, i) {
  return frameAt(i, { _indexes: ds._indexes, F: { frame: im._frame } }).frame;
}
