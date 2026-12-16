import { FileDicomWebReader, createBuildReader } from './FileDicomWebReader.mjs';
import { writeWithRetry } from './writeWithRetry.mjs';
import { Tags, sortStudies } from '@radicalimaging/static-wado-util';

const { getValue } = Tags;

/**
 * Reads existing studies index and study singletons, merges them, and returns
 * the final sorted studies index array as JSON.
 * @param {FileDicomWebReader} reader
 * @param {Set<string>} studiesToProcess
 * @param {boolean} [keepOthers] - See indexSummary
 * @returns {Promise<string>} - JSON string of the final studies index
 */
async function buildStudiesIndex(reader, studiesToProcess, keepOthers = false) {
  const studiesIndexPath = 'studies';

  // Read existing studies/index.json.gz
  const existingStudyUIDs = new Map();
  const existingData = await reader.readJsonFile(studiesIndexPath, 'index.json', {
    deleteFileOnError: true,
  });
  if (existingData && Array.isArray(existingData)) {
    for (const studyQuery of existingData) {
      const studyUID = getValue(studyQuery, Tags.StudyInstanceUID);
      if (studyUID) {
        existingStudyUIDs.set(studyUID, studyQuery);
      }
    }
  }

  // Read study singleton files for each study to process
  const updatedStudyUIDs = new Map();
  for (const studyUID of studiesToProcess) {
    const studyPath = reader.getStudyPath(studyUID);
    const studySingleton = await reader.readJsonFile(studyPath, 'index.json', {
      deleteFileOnError: true,
    });
    if (studySingleton) {
      let studyQuery =
        Array.isArray(studySingleton) && studySingleton.length > 0
          ? studySingleton[0]
          : studySingleton;
      const studyUIDFromQuery = getValue(studyQuery, Tags.StudyInstanceUID);
      if (studyUIDFromQuery) {
        updatedStudyUIDs.set(studyUIDFromQuery, studyQuery);
        console.verbose(`indexSummary: read study singleton for ${studyUIDFromQuery}`);
      } else {
        console.warn(`indexSummary: study singleton for ${studyUID} missing StudyInstanceUID`);
      }
    } else {
      console.noQuiet(`indexSummary: study singleton file not found for ${studyUID}`);
    }
  }

  // Build the updated studies index
  const finalStudiesIndex = [];
  const processedUIDs = new Set(updatedStudyUIDs.keys());

  for (const [studyUID, studyQuery] of existingStudyUIDs.entries()) {
    if (!processedUIDs.has(studyUID)) {
      const isOther = keepOthers && !studiesToProcess.has(studyUID);
      if (isOther || reader.directoryExists(reader.getStudyPath(studyUID))) {
        finalStudiesIndex.push(studyQuery);
      } else {
        console.noQuiet(
          `indexSummary: removing study ${studyUID} from index (directory not found)`
        );
      }
    }
  }

  for (const [studyUID, studyQuery] of updatedStudyUIDs.entries()) {
    finalStudiesIndex.push(studyQuery);
  }

  sortStudies(finalStudiesIndex);
  return JSON.stringify(finalStudiesIndex);
}

/**
 * Creates or updates studies/index.json.gz file by adding/updating study information
 *
 * @param {string} baseDir - Base directory for DICOMweb structure
 * @param {string[]} studyUIDs - Optional array of Study Instance UIDs to process (if empty, scans all studies)
 * @param {Object} [options]
 * @param {boolean} [options.onlyMissing] - Add only the studies that the existing index does not
 *   list, and write nothing when it lists all of them or when the index does not exist
 * @param {Set<string>} [options.exclude] - Studies to leave out, for example studies whose
 *   build failed
 * @param {boolean} [options.keepOthers] - Keep the entry of each study that is not in
 *   `studyUIDs`, also when the study has no directory at its path
 * @param {boolean} [options.write=true] - False: return the index, and write no file
 * @returns {Promise<string|undefined>} - JSON of the studies index; undefined when nothing
 *   was written for `onlyMissing`
 */
export async function indexSummary(baseDir, studyUIDs = [], options = {}) {
  if (!baseDir) {
    throw new Error('baseDir is required');
  }

  // An I/O error throws, so the write never drops the studies that the storage cannot read now
  const reader = createBuildReader(baseDir);
  const studiesIndexPath = 'studies';

  // Determine which studies to process
  let studiesToProcess = new Set();

  if (studyUIDs.length === 0) {
    console.noQuiet('indexSummary: scanning studies directory for all studies');
    // studies/temp holds the temporary files of the writer, and is not a study
    studiesToProcess = new Set(
      (await reader.listDirectories(studiesIndexPath)).filter(name => name !== 'temp')
    );
  } else {
    for (const studyUID of studyUIDs) {
      studiesToProcess.add(studyUID);
    }
  }
  for (const studyUID of options.exclude ?? []) {
    studiesToProcess.delete(studyUID);
  }

  if (options.write === false) {
    return buildStudiesIndex(reader, studiesToProcess);
  }

  if (options.onlyMissing) {
    const existing = await reader.readJsonFile(studiesIndexPath, 'index.json', {
      deleteFileOnError: true,
    });
    if (!Array.isArray(existing)) {
      return;
    }
    for (const studyQuery of existing) {
      studiesToProcess.delete(getValue(studyQuery, Tags.StudyInstanceUID));
    }
    if (studiesToProcess.size === 0) {
      return;
    }
  }

  console.verbose(`indexSummary: processing ${studiesToProcess.size} studies`);

  // Write the updated studies/index.json.gz file with retry
  console.noQuiet('indexSummary: writing updated studies index');

  // Use an empty informationProvider since we're writing at the root studies level
  let data;
  await writeWithRetry({
    informationProvider: {},
    baseDir,
    openStream: writer =>
      writer.openStream(studiesIndexPath, 'index.json', { gzip: true, compareOnClose: true }),
    generateData: async () => {
      data = await buildStudiesIndex(reader, studiesToProcess, options.keepOthers);
      return data;
    },
    label: 'indexSummary studies/index.json',
  });
  return data;
}
