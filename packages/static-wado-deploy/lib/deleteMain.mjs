import commonMain from './commonMain.mjs';
import deleteDeploy from './deleteDeploy.mjs';

/** Deletes series, instances or a study from each selected deployment (CLI-I6) */
export default async function deleteMain(studyUID, options) {
  const results = [
    await commonMain(this, 'root', options, deleteDeploy.bind(null, studyUID)),
  ].flat();
  const missing = results.filter(Boolean).flatMap(result => result.missing);
  if (!results.some(Boolean)) {
    throw new Error('No deployment matches, nothing deleted');
  }
  if (missing.length) {
    console.error('Not found:', [...new Set(missing)].join(', '));
    process.exitCode = 1;
  }
}
