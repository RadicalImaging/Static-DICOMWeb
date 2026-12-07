import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import zlib from 'node:zlib';
import { data } from 'dcmjs';
import { federateStudy, mergePatientDocument, uidFromHash } from './federateStudy.mjs';
import { toFhirPatient } from './fhirPatient.mjs';

const readJson = file => {
  if (fs.existsSync(`${file}.gz`))
    return JSON.parse(zlib.gunzipSync(fs.readFileSync(`${file}.gz`)));
  if (fs.existsSync(file)) return JSON.parse(fs.readFileSync(file, 'utf8'));
  return undefined;
};

/** Writes the JSON gzipped, through a temporary file, so a reader never sees a partial file. */
const writeJson = (file, value) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.gz.${process.pid}.tmp`;
  fs.writeFileSync(tmp, zlib.gzipSync(JSON.stringify(value)));
  fs.renameSync(tmp, `${file}.gz`);
};

/**
 * The local configuration of the output root (FED-I-14): the UID root and the patient salt. The
 * first run makes them, and later runs reuse them.
 */
export function loadLocalConfig(output) {
  const file = path.join(output, 'local', 'config.json');
  let config = readJson(file);
  if (!config) {
    config = {
      root: uidFromHash(crypto.randomUUID()),
      patientSalt: crypto.randomBytes(32).toString('hex'),
    };
    writeJson(file, config);
  }
  return config;
}

/** Reads the naturalized instances of one study from a DICOMweb tree that create-dicomweb wrote. */
export function readStudyInstances(dicomdir, studyUID) {
  const seriesDir = path.join(dicomdir, 'studies', studyUID, 'series');
  const instances = [];
  for (const seriesUID of fs.readdirSync(seriesDir)) {
    const metadata = readJson(path.join(seriesDir, seriesUID, 'metadata'));
    if (!metadata) continue;
    for (const json of metadata) instances.push(data.DicomMetaDictionary.naturalizeDataset(json));
  }
  return instances;
}

const listStudies = dicomdir =>
  fs
    .readdirSync(path.join(dicomdir, 'studies'), { withFileTypes: true })
    // createdicomweb also keeps a `temp` directory here; a study has a `series` directory.
    .filter(
      entry =>
        entry.isDirectory() && fs.existsSync(path.join(dicomdir, 'studies', entry.name, 'series'))
    )
    .map(entry => entry.name);

/**
 * `federatedmetadata create`: writes the federated documents of each study of a DICOMweb tree into
 * a separate output root. One writer at a time (FED-I-13).
 *
 * @param {string[]} studyUIDs - the studies; all the studies of the tree when empty
 * @param {Object} options - { dicomdir, output, splitRules, patient, layout }; `layout: 'single'`
 * writes the original-UID single layout (FED-I-19)
 */
export function createMain(studyUIDs, options) {
  const { dicomdir, output, splitRules, patient = true, layout = 'split' } = options;
  const config = loadLocalConfig(output);
  const studiesFile = path.join(output, 'local', 'studies.json');
  const studies = readJson(studiesFile) ?? { next: 1, studies: {} };
  const written = [];

  for (const studyUID of studyUIDs.length ? studyUIDs : listStudies(dicomdir)) {
    const instances = readStudyInstances(dicomdir, studyUID);
    if (!instances.length) {
      console.warn(`No series metadata for study ${studyUID}`);
      continue;
    }
    const study = (studies.studies[studyUID] ??= studies.next++);
    const result = federateStudy(instances, {
      ...(layout === 'single'
        ? { uids: 'original', layout }
        : {
            root: config.root,
            study,
            uidIndex: readJson(
              path.join(output, 'local', 'studies', String(study), 'uid-index.json')
            ),
          }),
      splitRules,
      patientSalt: patient ? config.patientSalt : undefined,
    });
    for (const [file, value] of result.files) {
      let doc = value;
      if (/(^|\/)patients\/[^/]+\/index\.json$/.test(file)) {
        doc = mergePatientDocument(readJson(path.join(output, file)), value);
        const fhirFile = file.replace(/index\.json$/, 'patient.fhir.json');
        result.files.set(
          fhirFile,
          toFhirPatient(doc.Patient, result.patientKey, result.files.get(fhirFile).meta?.source)
        );
      }
      writeJson(path.join(output, file), doc);
    }
    writeJson(studiesFile, studies);
    written.push({ studyUID, study, files: result.files.size });
  }
  return written;
}
