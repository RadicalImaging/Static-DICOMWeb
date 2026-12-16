import { keptDataWarnings } from '@radicalimaging/static-wado-util/planDelete.mjs';
import { deleteStudyFiles } from '../instance/deleteStudyFiles.mjs';

/**
 * Runs deleteStudyFiles for the command line, and prints what it deleted and what stays.
 * @param {string} studyUID - Study Instance UID
 * @param {Object} selection - See planDelete
 * @param {Object} options
 * @param {string} options.dicomdir - Base directory path of the DICOMweb structure
 * @returns {Promise<DeleteResult>} - See planDelete.mjs of static-wado-util
 */
export async function deleteMain(studyUID, selection, { dicomdir }) {
  const result = await deleteStudyFiles(dicomdir, studyUID, selection);
  result.series.forEach(uid => console.log(`Deleted series ${uid}`));
  keptDataWarnings(studyUID, result).forEach(it => console.warn(it));
  return result;
}
