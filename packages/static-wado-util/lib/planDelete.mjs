/** Only a UID: a name such as `..` or `index.json` gives the path of other data */
const uidRe = /^\d+(\.\d+)*$/;

/**
 * The result of deleteStudyObjects and of deleteStudyFiles
 * @typedef {Object} DeleteResult
 * @property {string[]} missing - Requested UIDs that are not in the study
 * @property {string[]} series - Deleted series; empty when the whole study is deleted
 * @property {boolean} emptyStudy - The study stays, and has no series with data
 * @property {boolean} keptBulkdata - The shared bulkdata stays, and can have patient data of the
 *   deleted data
 * @property {string[]} keptCopies - Paths of the mkdicomweb metadata copies that stay, with
 *   patient data of the deleted data
 */

/**
 * The messages of a delete command about the data that stays (CLI-U7).
 * @param {string} studyUID
 * @param {DeleteResult} result
 * @returns {string[]}
 */
export function keptDataWarnings(studyUID, { emptyStudy, keptBulkdata, keptCopies }) {
  const warnings = [];
  if (emptyStudy) {
    warnings.push(
      `Study ${studyUID} has no series with data left. Kept the rest of the study: --all-series deletes it`
    );
  }
  if (keptBulkdata) {
    warnings.push(
      `Kept the bulkdata of study ${studyUID}: files that only the deleted data used can contain patient data. --all-series deletes them`
    );
  }
  if (keptCopies.length) {
    warnings.push(
      `Kept ${keptCopies.join(', ')}: the metadata there still has the deleted data, with patient data. --all-series deletes it`
    );
  }
  return warnings;
}

/**
 * Selects what a delete command removes. A delete by instance also deletes each searched series
 * that has no instance left, or that had none: the rest of an interrupted delete. A study that
 * has no series left is deleted only with `allSeries` or `deleteEmptyStudy`.
 *
 * @param {string} studyUID
 * @param {Object} selection
 * @param {string[]} [selection.series] - Series to delete; with `instance`, the series to search
 * @param {boolean} [selection.allSeries] - Delete the whole study
 * @param {boolean} [selection.deleteEmptyStudy] - Delete the study when no series is left
 * @param {string[]} [selection.instance] - SOP Instance UIDs to delete
 * @param {Object} storage
 * @param {() => Promise<string[]>} storage.listSeries - Series UIDs of the study
 * @param {(seriesUID: string) => Promise<string[]|undefined>} storage.listInstances - SOP
 *   Instance UIDs, or undefined when the storage cannot tell: the series then stays
 * @param {() => Promise<boolean>} storage.hasStudy - False when no data of the study is at its path
 * @returns {Promise<{study: boolean, emptyStudy: boolean, series: string[],
 *   instances: Map<string, {deleted: string[], remaining: string[]}>, missing: string[]}>}
 *   `missing` has the requested UIDs that the storage does not have. `emptyStudy` is true when
 *   the study stays with no series.
 * @throws {Error} For a selection that is empty, ambiguous, or not a valid UID
 */
export async function planDelete(studyUID, selection, { listSeries, listInstances, hasStudy }) {
  const { series = [], allSeries = false, deleteEmptyStudy = false, instance = [] } = selection;
  for (const uid of [studyUID, ...series, ...instance]) {
    if (!uidRe.test(uid)) {
      throw new Error(`Invalid UID: ${uid}`);
    }
  }
  if (allSeries && (series.length || instance.length)) {
    throw new Error('--all-series cannot be combined with --series or --instance');
  }
  if (!allSeries && !series.length && !instance.length) {
    throw new Error('Specify --series, --instance or --all-series');
  }

  const present = new Set(await listSeries());
  if (allSeries) {
    const study = present.size > 0 || (await hasStudy());
    return {
      study,
      emptyStudy: false,
      series: [],
      instances: new Map(),
      missing: study ? [] : [studyUID],
    };
  }

  const missing = series.filter(uid => !present.has(uid));
  const selected = series.filter(uid => present.has(uid));
  const deletedSeries = new Set(instance.length ? [] : selected);
  const instances = new Map();
  if (instance.length) {
    const requested = new Set(instance);
    const found = new Set();
    for (const seriesUID of new Set(series.length ? selected : present)) {
      // Storage can have another name here, for example `..` in an index: never select it
      if (!uidRe.test(seriesUID)) continue;
      const listed = await listInstances(seriesUID);
      if (!listed) continue;
      const all = [...new Set(listed)];
      const deleted = all.filter(uid => requested.has(uid));
      const remaining = all.filter(uid => !requested.has(uid));
      deleted.forEach(uid => found.add(uid));
      if (!remaining.length) {
        deletedSeries.add(seriesUID);
      } else if (deleted.length) {
        instances.set(seriesUID, { deleted, remaining });
      }
    }
    missing.push(...[...requested].filter(uid => !found.has(uid)));
  }

  const isEmptied = deletedSeries.size === present.size && (present.size > 0 || (await hasStudy()));
  return {
    study: isEmptied && deleteEmptyStudy,
    emptyStudy: isEmptied && !deleteEmptyStudy,
    series: [...deletedSeries],
    instances,
    missing,
  };
}
