import { Tags } from '@radicalimaging/static-wado-util';
import { planDelete } from '@radicalimaging/static-wado-util/planDelete.mjs';
import { setStudyCounts } from '@radicalimaging/static-wado-util/setStudyCounts.mjs';
import { clearVolumeUri } from '@radicalimaging/static-wado-util/volumeUri.mjs';
import DeployGroup from './DeployGroup.mjs';

const { getValue, setValue } = Tags;

/** How many instance metadata objects to update at the same time */
const PARALLEL_UPDATES = 10;

/** The volume store of a series, and the leftovers of an interrupted run */
const volumesRe = /^volumes(\.tmp|\.old)?$/;

/**
 * Deletes series or instances of a study, or the whole study, from one deployment. Reads and
 * writes only the deployment, and no local file. Updates the index objects before it deletes
 * the data, so an index never lists data that is gone, and a second run completes the delete.
 * @param {string} studyUID
 * @param {Object} config - The deployment configuration
 * @param {string} name - Group name
 * @param {Object} options - Command options, with the selection of planDelete
 * @param {string} deployPlugin
 * @returns {Promise<{missing: string[]}>} - Requested UIDs that are not in the study
 */
export default async function deleteDeploy(studyUID, config, name, options, deployPlugin) {
  const deployer = new DeployGroup(config, name, options, deployPlugin);
  await deployer.loadOps();
  return deleteFromOps(deployer.ops, studyUID, options);
}

/** The delete on the operations of a deployment (see S3Ops); separate so that a test can call it */
export async function deleteFromOps(ops, studyUID, options) {
  const studyPath = `studies/${studyUID}`;
  const seriesPath = seriesUID => `${studyPath}/series/${seriesUID}`;
  const items = async (file, tag) =>
    [(await ops.readJson(file))?.data ?? []]
      .flat()
      .map(item => getValue(item, tag))
      .filter(Boolean);

  // The index objects also count: an instance with no frames can have no object of its own
  const plan = await planDelete(studyUID, options, {
    listSeries: async () => [
      ...(await ops.listDirectories(`${studyPath}/series`)),
      ...(await items(`${studyPath}/series/index.json.gz`, Tags.SeriesInstanceUID)),
    ],
    // deleteTree deletes the study object last
    hasStudy: async () =>
      (await ops.listDirectories(studyPath)).length > 0 ||
      (await ops.readJson(`${studyPath}/index.json.gz`)) !== undefined,
    listInstances: async seriesUID => [
      ...(await ops.listDirectories(`${seriesPath(seriesUID)}/instances`)),
      ...(await items(`${seriesPath(seriesUID)}/metadata.gz`, Tags.SOPInstanceUID)),
    ],
  });

  if (plan.study) {
    await ops.updateJson('studies/index.json.gz', studies =>
      studies.filter(study => getValue(study, Tags.StudyInstanceUID) !== studyUID)
    );
    await ops.deleteTree(studyPath);
    return { missing: plan.missing };
  }
  if (!plan.series.length && !plan.instances.size) {
    return { missing: plan.missing };
  }

  const staleTrees = [`${studyPath}/thumbnail`];
  const metadataUpdates = [];
  for (const [seriesUID, { deleted, remaining }] of plan.instances) {
    const path = seriesPath(seriesUID);
    const keep = item => !deleted.includes(getValue(item, Tags.SOPInstanceUID));
    const volumes = (await ops.listDirectories(path)).filter(it => volumesRe.test(it));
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

  const seriesQueries = await ops.updateJson(`${studyPath}/series/index.json.gz`, all => {
    const kept = all.filter(it => !plan.series.includes(getValue(it, Tags.SeriesInstanceUID)));
    for (const it of kept) {
      const change = plan.instances.get(getValue(it, Tags.SeriesInstanceUID));
      if (change) setValue(it, Tags.NumberOfSeriesRelatedInstances, change.remaining.length);
    }
    return kept;
  });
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
  } else {
    console.warn(`No series index for study ${studyUID}, the study counts stay unchanged`);
  }

  // After the other index objects: a second run finds an instance with no objects only here
  for (const update of metadataUpdates) {
    await update();
  }
  for (const tree of [...staleTrees, ...plan.series.map(seriesPath)]) {
    await ops.deleteTree(tree);
  }
  if (!options.dryRun) {
    console.warn(
      `Kept the bulkdata of study ${studyUID}: objects that only the deleted data used can contain patient data. --all-series deletes them`
    );
  }
  return { missing: plan.missing };
}
