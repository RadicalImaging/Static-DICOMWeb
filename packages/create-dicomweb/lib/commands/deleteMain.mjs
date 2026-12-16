import fs from 'fs';
import path from 'path';
import { Tags } from '@radicalimaging/static-wado-util';
import { planDelete } from '@radicalimaging/static-wado-util/planDelete.mjs';
import { setStudyCounts } from '@radicalimaging/static-wado-util/setStudyCounts.mjs';
import { VOLUME_STORE_DIRECTORIES } from '@radicalimaging/static-wado-util/volumeUri.mjs';
import { createBuildReader } from '../instance/FileDicomWebReader.mjs';
import { FileDicomWebWriter } from '../instance/FileDicomWebWriter.mjs';
import { seriesFilesExist } from '../instance/SeriesSummary.mjs';
import { indexSummary } from '../instance/IndexSummary.mjs';
import { writeWithRetry } from '../instance/writeWithRetry.mjs';
import { removeVolumeStore } from '../alternates/volumeSeries.mjs';
import { studyMain } from './studyMain.mjs';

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
  // writer.delete only logs an error, and studyMain would then keep the stale file
  const removeFile = (relativePath, filename) => {
    writer.delete(relativePath, filename);
    if (reader.fileExists(relativePath, filename)) {
      throw new Error(`Could not delete ${relativePath}/${filename}`);
    }
  };
  const indexedUIDs = async (relativePath, filename, tag) =>
    [(await reader.readJsonFile(relativePath, filename)) ?? []]
      .flat()
      .map(item => getValue(item, tag))
      .filter(Boolean);

  const writeStudyJson = (filename, data) =>
    writeWithRetry({
      informationProvider: { studyInstanceUid: studyUID },
      baseDir: dicomdir,
      openStream: it => it.openStudyStream(filename, { gzip: true, compareOnClose: true }),
      generateData: async () => JSON.stringify(data),
      label: `deleteMain(${studyUID}) ${filename}`,
    });

  // fs.rm deletes only the link, and the data at its target stays
  if (fs.lstatSync(path.join(dicomdir, studyPath), { throwIfNoEntry: false })?.isSymbolicLink()) {
    throw new Error(`${studyPath} is a link, run the delete on the tree that it points to`);
  }

  // The index files also count: they list what an interrupted delete already removed
  const plan = await planDelete(studyUID, selection, {
    listSeries: async () => [
      ...(await reader.listDirectories(`${studyPath}/series`)),
      ...(await indexedUIDs(`${studyPath}/series`, 'index.json', Tags.SeriesInstanceUID)),
    ],
    hasStudy: async () => reader.directoryExists(studyPath),
    listInstances: async seriesUID => {
      const uids = [
        ...(await reader.listDirectories(instancesPath(seriesUID))),
        ...(await indexedUIDs(seriesPath(seriesUID), 'metadata', Tags.SOPInstanceUID)),
      ];
      // Metadata that gives no UID can be corrupt, and is no proof that the series is empty
      const isUnknown = !uids.length && reader.fileExists(seriesPath(seriesUID), 'metadata');
      return isUnknown ? undefined : uids;
    },
  });

  // A series build keeps only instances with a directory, and mkdicomweb stores some without one.
  // studyMain also builds each other series that has a missing file.
  const storedSeries = plan.study ? [] : await reader.listDirectories(`${studyPath}/series`);
  // The index can also list a series that has no directory: the study is empty without it too
  if (
    !plan.study &&
    reader.directoryExists(studyPath) &&
    storedSeries.every(uid => plan.series.includes(uid))
  ) {
    plan.study = Boolean(selection.deleteEmptyStudy);
    plan.emptyStudy = !plan.study;
  }
  // An incomplete upload can leave a series with no data: studyMain then builds no study file
  const hasData = async uid =>
    reader.fileExists(seriesPath(uid), 'metadata') ||
    (await reader.listDirectories(instancesPath(uid))).length > 0;
  if (!plan.study && !plan.emptyStudy && storedSeries.length) {
    const kept = storedSeries.filter(uid => !plan.series.includes(uid));
    plan.emptyStudy = !(await Promise.all(kept.map(hasData))).some(Boolean);
  }
  for (const seriesUID of storedSeries) {
    const change = plan.instances.get(seriesUID);
    const isBuilt = change || !seriesFilesExist(reader, studyUID, seriesUID);
    if (plan.series.includes(seriesUID) || !isBuilt) continue;
    const stored = new Set(await reader.listDirectories(instancesPath(seriesUID)));
    const remaining =
      change?.remaining ??
      (await indexedUIDs(seriesPath(seriesUID), 'metadata', Tags.SOPInstanceUID));
    const unstored = remaining.filter(uid => !stored.has(uid));
    if (unstored.length) {
      throw new Error(
        `Nothing deleted: instances ${unstored.join(', ')} of series ${seriesUID} have no directory, and the new series metadata would lose them. After an interrupted delete, run that delete again first`
      );
    }
  }

  const isPartial = !plan.study && (plan.series.length > 0 || plan.instances.size > 0);
  // mkdicomweb stores these copies of the metadata, which have the patient data too
  const copies = [`deduplicated/${studyUID}`, `instances/${studyUID}`];
  if (plan.study) {
    for (const directory of [...copies, studyPath]) {
      await remove(directory);
    }
  } else if (plan.emptyStudy) {
    // studyMain builds nothing for such a study. The series index goes last: it has
    // the UIDs that a second run needs.
    removeFile(studyPath, 'thumbnail');
    for (const seriesUID of plan.series) {
      await remove(seriesPath(seriesUID));
    }
    const isStudy = it => getValue(it, Tags.StudyInstanceUID) === studyUID;
    const study = [
      (await reader.readJsonFile(studyPath, 'index.json')) ??
        (await reader.readJsonFile('studies', 'index.json')) ??
        [],
    ]
      .flat()
      .find(isStudy);
    if (study) {
      setStudyCounts(study, []);
      await writeStudyJson('index.json', [study]);
    }
  } else {
    // First delete the files that studyMain must build again, so that it also does so in a
    // second run. The series metadata stays: it can be the only copy of an instance's metadata.
    removeFile(studyPath, 'index.json');
    if (isPartial) {
      removeFile(studyPath, 'thumbnail');
    }
    for (const [seriesUID, { deleted, remaining }] of plan.instances) {
      removeFile(seriesPath(seriesUID), 'series-singleton.json');
      removeFile(seriesPath(seriesUID), 'thumbnail');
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
  // A study with no data here can have its data at a different path: keep its entry
  const isKnown = plan.study || selection.allSeries || reader.directoryExists(studyPath);
  if (isKnown && reader.fileExists('studies', 'index.json')) {
    await indexSummary(dicomdir, [studyUID], { keepOthers: true });
  }
  if (plan.emptyStudy) {
    await writeStudyJson('series/index.json', []);
    console.warn(
      `Study ${studyUID} has no series with data left. Kept the rest of the study: --all-series deletes it`
    );
  }
  plan.series.forEach(uid => console.log(`Deleted series ${uid}`));
  // The series build keeps the old metadata when it can read no remaining instance
  for (const [seriesUID, { deleted }] of plan.instances) {
    const listed = await indexedUIDs(seriesPath(seriesUID), 'metadata', Tags.SOPInstanceUID);
    if (!plan.study && listed.some(uid => deleted.includes(uid))) {
      throw new Error(
        `The metadata of series ${seriesUID} still lists the deleted instances, because no other instance has readable metadata. Store the other instances again, or delete the series`
      );
    }
  }
  if (isPartial) {
    console.warn(
      `Kept the bulkdata of study ${studyUID}: files that only the deleted data used can contain patient data. --all-series deletes them`
    );
    const keptCopies = [...copies, `${studyPath}/deduplicated`].filter(it =>
      reader.directoryExists(it)
    );
    if (keptCopies.length) {
      console.warn(
        `Kept ${keptCopies.join(', ')}: the metadata there still has the deleted data, with patient data. --all-series deletes it`
      );
    }
  }
  return { missing: plan.missing };
}
