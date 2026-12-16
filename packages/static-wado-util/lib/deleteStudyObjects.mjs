import { Tags } from './dictionary/Tags.mjs';
import { planDelete } from './planDelete.mjs';
import { setStudyCounts } from './setStudyCounts.mjs';
import { clearVolumeUri, VOLUME_STORE_DIRECTORIES } from './volumeUri.mjs';

const { getValue, setValue } = Tags;

/** How many instance metadata objects to update at the same time */
const PARALLEL_UPDATES = 10;

/**
 * Deletes series or instances of a study, or the whole study, from an object store. Needs no
 * command line, no configuration and no local file, so a server or a lambda can call it.
 * Updates the index objects before it deletes the data, so an index never lists data that is
 * gone, and a second run completes the delete.
 * @param {Object} ops - The store: `readJson`, `updateJson`, `listDirectories`, `hasTree` and
 *   `deleteTree`, as in S3Ops of s3-deploy
 * @param {string} studyUID
 * @param {Object} selection - See planDelete
 * @returns {Promise<DeleteResult>} - See planDelete.mjs
 * @throws {Error} Also when the data is deleted, but the store has no series index for the counts
 */
export async function deleteStudyObjects(ops, studyUID, selection) {
  const studyPath = `studies/${studyUID}`;
  const seriesPath = seriesUID => `${studyPath}/series/${seriesUID}`;
  const items = async (file, tag) =>
    [(await ops.readJson(file))?.data ?? []]
      .flat()
      .map(item => getValue(item, tag))
      .filter(Boolean);

  // The index objects also count: an instance with no frames can have no object of its own
  const plan = await planDelete(studyUID, selection, {
    listSeries: async () => [
      ...(await ops.listDirectories(`${studyPath}/series`)),
      ...(await items(`${studyPath}/series/index.json.gz`, Tags.SeriesInstanceUID)),
    ],
    hasStudy: () => ops.hasTree(studyPath),
    listInstances: async seriesUID => [
      ...(await ops.listDirectories(`${seriesPath(seriesUID)}/instances`)),
      ...(await items(`${seriesPath(seriesUID)}/metadata.gz`, Tags.SOPInstanceUID)),
    ],
  });

  const result = {
    missing: plan.missing,
    series: plan.series,
    emptyStudy: plan.emptyStudy,
    keptBulkdata: false,
    keptCopies: [],
  };
  // mkdicomweb stores these copies of the metadata, which have the patient data too
  const copies = [`deduplicated/${studyUID}`, `instances/${studyUID}`];
  if (plan.study) {
    await ops.updateJson('studies/index.json.gz', studies =>
      studies.filter(study => getValue(study, Tags.StudyInstanceUID) !== studyUID)
    );
    for (const tree of [...copies, studyPath]) {
      await ops.deleteTree(tree);
    }
    return result;
  }
  if (!plan.series.length && !plan.instances.size && !plan.emptyStudy) {
    return result;
  }

  const staleTrees = [`${studyPath}/thumbnail`];
  const metadataUpdates = [];
  for (const [seriesUID, { deleted, remaining }] of plan.instances) {
    const path = seriesPath(seriesUID);
    const keep = item => !deleted.includes(getValue(item, Tags.SOPInstanceUID));
    const volumes = (await ops.listDirectories(path)).filter(it =>
      VOLUME_STORE_DIRECTORIES.includes(it)
    );
    if (volumes.length) {
      const clear = data => {
        [data].flat().forEach(clearVolumeUri);
        return data;
      };
      for (let i = 0; i < remaining.length; i += PARALLEL_UPDATES) {
        await Promise.all(
          remaining
            .slice(i, i + PARALLEL_UPDATES)
            .map(uid => ops.updateJson(`${path}/instances/${uid}/metadata.gz`, clear))
        );
      }
    }
    metadataUpdates.push(() =>
      ops.updateJson(`${path}/metadata.gz`, instances => {
        const kept = instances.filter(keep);
        if (volumes.length) kept.forEach(clearVolumeUri);
        return kept;
      })
    );
    await ops.updateJson(`${path}/instances/index.json.gz`, instances => instances.filter(keep));
    await ops.updateJson(`${path}/series-singleton.json.gz`, data => {
      [data]
        .flat()
        .forEach(it => setValue(it, Tags.NumberOfSeriesRelatedInstances, remaining.length));
      return data;
    });
    staleTrees.push(...volumes.map(it => `${path}/${it}`));
    staleTrees.push(`${path}/thumbnail`, ...deleted.map(uid => `${path}/instances/${uid}`));
  }

  const storedQueries = await ops.updateJson(`${studyPath}/series/index.json.gz`, all => {
    const kept = all.filter(it => !plan.series.includes(getValue(it, Tags.SeriesInstanceUID)));
    for (const it of kept) {
      const change = plan.instances.get(getValue(it, Tags.SeriesInstanceUID));
      if (change) setValue(it, Tags.NumberOfSeriesRelatedInstances, change.remaining.length);
    }
    return kept;
  });
  const seriesQueries = storedQueries ?? (plan.emptyStudy ? [] : undefined);
  if (seriesQueries) {
    const updateStudy = data => {
      [data]
        .flat()
        .filter(it => getValue(it, Tags.StudyInstanceUID) === studyUID)
        .forEach(it => setStudyCounts(it, seriesQueries));
      return data;
    };
    await ops.updateJson(`${studyPath}/index.json.gz`, updateStudy);
    await ops.updateJson('studies/index.json.gz', updateStudy);
  }

  // After the other index objects: a second run finds an instance with no objects only here
  for (const update of metadataUpdates) {
    await update();
  }
  for (const tree of [...staleTrees, ...plan.series.map(seriesPath)]) {
    await ops.deleteTree(tree);
  }
  if (!seriesQueries) {
    throw new Error(
      `Study ${studyUID} has no series index: the data is deleted, but the study counts are not updated`
    );
  }
  result.keptBulkdata = true;
  for (const tree of [...copies, `${studyPath}/deduplicated`]) {
    if (await ops.hasTree(tree)) result.keptCopies.push(tree);
  }
  return result;
}
