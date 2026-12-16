import { Tags } from './dictionary/Tags.mjs';

const { getValue, setValue } = Tags;

/**
 * Sets the values of a study query that come from its series: the number of series, the number
 * of instances, and the modalities.
 * @param {Object} studyQuery - DICOM JSON of the study, mutated in place
 * @param {Object[]} seriesQueries - The entries of the series index of the study
 */
export function setStudyCounts(studyQuery, seriesQueries) {
  const totalInstances = seriesQueries.reduce(
    (total, series) => total + (Number(getValue(series, Tags.NumberOfSeriesRelatedInstances)) || 0),
    0
  );
  setValue(studyQuery, Tags.NumberOfStudyRelatedSeries, seriesQueries.length);
  setValue(studyQuery, Tags.NumberOfStudyRelatedInstances, totalInstances);
  const modalities = new Set(seriesQueries.map(it => getValue(it, Tags.Modality)).filter(Boolean));
  if (modalities.size > 0) {
    setValue(studyQuery, Tags.ModalitiesInStudy, [...modalities]);
  } else {
    delete studyQuery[Tags.ModalitiesInStudy];
  }
}
