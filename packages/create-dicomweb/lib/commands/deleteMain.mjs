import fs from 'fs';
import path from 'path';
import { Tags } from '@radicalimaging/static-wado-util';
import { planDelete } from '@radicalimaging/static-wado-util/planDelete.mjs';
import { createBuildReader } from '../instance/FileDicomWebReader.mjs';
import { FileDicomWebWriter } from '../instance/FileDicomWebWriter.mjs';
import { removeVolumeStore, VOLUME_STORE_DIRECTORIES } from '../alternates/volumeSeries.mjs';
import { studyMain } from './studyMain.mjs';
import { indexMain } from './indexMain.mjs';

const { getValue } = Tags;

/**
 * Deletes series or instances of a study, or the whole study, and builds the series, study and
 * studies list files again (CLI-I5). A second run after an interruption completes the delete.
 * The bulkdata of the study is shared, so a delete of a part of the study keeps it.
 * @param {string} studyUID - Study Instance UID
 * @param {Object} selection - See planDelete
 * @param {Object} options
 * @param {string} options.dicomdir - Base directory path of the DICOMweb structure
 * @returns {Promise<{missing: string[]}>} - Requested UIDs that are not in the study
 */
export async function deleteMain(studyUID, selection, { dicomdir }) {
  if (!dicomdir) {
    throw new Error('dicomdir option is required');
  }
  const reader = createBuildReader(dicomdir);
  const writer = new FileDicomWebWriter({}, { baseDir: dicomdir });
  const studyPath = `studies/${studyUID}`;
  const seriesPath = seriesUID => `${studyPath}/series/${seriesUID}`;
  const instancesPath = seriesUID => `${seriesPath(seriesUID)}/instances`;
  const remove = relativePath =>
    fs.promises.rm(path.join(dicomdir, relativePath), {
      recursive: true,
      force: true,
      maxRetries: 3,
    });
  const indexedUIDs = async (relativePath, filename, tag) =>
    [(await reader.readJsonFile(relativePath, filename)) ?? []]
      .flat()
      .map(item => getValue(item, tag))
      .filter(Boolean);

  // The index files also count: they list what an interrupted delete already removed
  const plan = await planDelete(studyUID, selection, {
    listSeries: async () => [
      ...(await reader.listDirectories(`${studyPath}/series`)),
      ...(await indexedUIDs(`${studyPath}/series`, 'index.json', Tags.SeriesInstanceUID)),
    ],
    listInstances: async seriesUID => [
      ...(await reader.listDirectories(instancesPath(seriesUID))),
      ...(await indexedUIDs(seriesPath(seriesUID), 'metadata', Tags.SOPInstanceUID)),
    ],
  });

  // The series build keeps only instances with a directory. mkdicomweb stores some without one.
  for (const [seriesUID, { remaining }] of plan.instances) {
    const stored = new Set(await reader.listDirectories(instancesPath(seriesUID)));
    const unstored = remaining.filter(uid => !stored.has(uid));
    if (unstored.length) {
      throw new Error(
        `Nothing deleted: instances ${unstored.join(', ')} of series ${seriesUID} have no directory, and the new series metadata would lose them`
      );
    }
  }

  if (plan.study) {
    await remove(studyPath);
  } else {
    // First delete the files that studyMain must build again, so that it also does so in a
    // second run. The series metadata stays: it can be the only copy of an instance's metadata.
    writer.delete(studyPath, 'index.json');
    writer.delete(studyPath, 'thumbnail');
    for (const [seriesUID, { deleted, remaining }] of plan.instances) {
      writer.delete(seriesPath(seriesUID), 'series-singleton.json');
      writer.delete(seriesPath(seriesUID), 'thumbnail');
      if (
        VOLUME_STORE_DIRECTORIES.some(name =>
          reader.directoryExists(`${seriesPath(seriesUID)}/${name}`)
        )
      ) {
        await removeVolumeStore({
          baseDir: dicomdir,
          studyUID,
          seriesUID,
          reader,
          instanceMetadataArray: remaining.map(uid => ({
            [Tags.SOPInstanceUID]: { vr: 'UI', Value: [uid] },
          })),
        });
      }
      for (const uid of deleted) {
        await remove(`${instancesPath(seriesUID)}/${uid}`);
      }
    }
    for (const seriesUID of plan.series) {
      await remove(seriesPath(seriesUID));
    }
    if (reader.directoryExists(studyPath)) {
      const { committed } = await studyMain(studyUID, { dicomdir });
      if (!committed) {
        throw new Error(`The study files of ${studyUID} were not stored, run the delete again`);
      }
    }
  }
  // Do not start a studies list in a tree that does not have one (create --no-study-index)
  if (reader.fileExists('studies', 'index.json')) {
    await indexMain([studyUID], { dicomdir });
  }
  if (!plan.study && (plan.series.length || plan.instances.size)) {
    console.warn(
      `Kept the bulkdata of study ${studyUID}: files that only the deleted data used can contain patient data. --all-series deletes them`
    );
  }
  return { missing: plan.missing };
}
