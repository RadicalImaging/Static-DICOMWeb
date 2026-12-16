import { deleteStudyObjects } from '@radicalimaging/static-wado-util/deleteStudyObjects.mjs';
import DeployGroup from './DeployGroup.mjs';

/**
 * Runs deleteStudyObjects on one deployment of the configuration.
 * @param {string} studyUID
 * @param {Object} config - The deployment configuration
 * @param {string} name - Group name
 * @param {Object} options - Command options, with the selection of planDelete
 * @param {string} deployPlugin
 * @returns {Promise<DeleteResult>} - See planDelete.mjs
 */
export default async function deleteDeploy(studyUID, config, name, options, deployPlugin) {
  const deployer = new DeployGroup(config, name, options, deployPlugin);
  await deployer.loadOps();
  return deleteStudyObjects(deployer.ops, studyUID, options);
}
