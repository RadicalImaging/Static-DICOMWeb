/** Only a UID: a name such as `..` or `index.json` gives the path of other data */
const uidRe = /^\d+(\.\d+)*$/;

/**
 * Selects what a delete command removes. A series that loses its last instance is deleted as a
 * series, and a study that loses its last series is deleted as a study, so no empty level stays.
 * A study that already has no series is the rest of an interrupted delete, and is deleted too.
 *
 * @param {string} studyUID
 * @param {Object} selection
 * @param {string[]} [selection.series] - Series to delete; with `instance`, the series to search
 * @param {boolean} [selection.allSeries] - Delete the whole study
 * @param {string[]} [selection.instance] - SOP Instance UIDs to delete
 * @param {Object} storage
 * @param {() => Promise<string[]>} storage.listSeries - Series UIDs of the study
 * @param {(seriesUID: string) => Promise<string[]>} storage.listInstances - SOP Instance UIDs
 * @param {() => Promise<boolean>} storage.hasStudy - False when no data of the study is at its path
 * @returns {Promise<{study: boolean, series: string[],
 *   instances: Map<string, {deleted: string[], remaining: string[]}>, missing: string[]}>}
 *   `missing` has the requested UIDs that the storage does not have
 * @throws {Error} For a selection that is empty, ambiguous, or not a valid UID
 */
export async function planDelete(studyUID, selection, { listSeries, listInstances, hasStudy }) {
  const { series = [], allSeries = false, instance = [] } = selection;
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
    return {
      study: present.size > 0 || (await hasStudy()),
      series: [],
      instances: new Map(),
      missing: present.size ? [] : [studyUID],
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
      const all = [...new Set(await listInstances(seriesUID))];
      const deleted = all.filter(uid => requested.has(uid));
      const remaining = all.filter(uid => !requested.has(uid));
      deleted.forEach(uid => found.add(uid));
      if (deleted.length && !remaining.length) {
        deletedSeries.add(seriesUID);
      } else if (deleted.length) {
        instances.set(seriesUID, { deleted, remaining });
      }
    }
    missing.push(...[...requested].filter(uid => !found.has(uid)));
  }

  return {
    study: deletedSeries.size === present.size && (present.size > 0 || (await hasStudy())),
    series: [...deletedSeries],
    instances,
    missing,
  };
}
