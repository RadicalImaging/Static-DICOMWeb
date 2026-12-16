import commonMain from './commonMain.mjs';
import deleteDeploy from './deleteDeploy.mjs';

/**
 * Deletes series, instances or a study from each selected deployment (CLI-I6). An error in one
 * deployment does not stop the delete in the others.
 */
export default async function deleteMain(studyUID, options) {
  const known = (this.deployments ?? []).filter(it => it.rootGroup).map(it => it.name);
  const unknown = (options.deployments ?? []).filter(name => !known.includes(name));
  if (unknown.length) {
    throw new Error(`Nothing deleted, unknown deployment: ${unknown.join(', ')}`);
  }

  const deleteOne = async (config, ...args) => {
    try {
      const { missing } = await deleteDeploy(studyUID, config, ...args);
      if (missing.length) {
        console.error(`Not found in ${config.name ?? 'the deployment'}: ${missing.join(', ')}`);
        process.exitCode = 1;
      }
    } catch (e) {
      console.error(`Delete failed in ${config.name ?? 'the deployment'}:`, e);
      process.exitCode = 1;
    }
    return true;
  };
  const results = await commonMain(this, 'root', options, deleteOne);
  if (![results].flat().some(Boolean)) {
    throw new Error('Nothing deleted, the configuration has no deployment with a rootGroup');
  }
}
