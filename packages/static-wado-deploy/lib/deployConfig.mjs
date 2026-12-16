import ConfigPoint from 'config-point';
import { staticWadoConfig } from '@radicalimaging/static-wado-util';
import studiesMain from './studiesMain.mjs';
import deleteMain from './deleteMain.mjs';
import notificationMain from './notificationMain.mjs';
import clientMain from './clientMain.mjs';
import deduplicatedMain from './deduplicatedMain.mjs';
import themeMain from './themeMain.mjs';
import updateConsistency from './updateConsistencyMain.mjs';

// Define the generic configuration in the base config
ConfigPoint.extendConfiguration('staticWadoConfig', {
  // Default deployment is s3 - other ones need customizing
  deployPlugin: 's3Plugin',
  deployNotificationName: 'deploy',
});

/**
 * Defines the basic configuration values for deploying to the cloud.
 * Set deployPlugin to the name of the deployment plugin if not s3.
 * See the README for more details.
 */
const { deployConfig } = ConfigPoint.register({
  deployConfig: {
    // This declare the inheritted configuration, don't assume this is directly accessible
    configBase: staticWadoConfig,

    // `-d a b` was once two deployments: an error, and not an ignored `b`
    rejectExcessArguments: true,

    options: [
      {
        key: '--dry-run',
        description:
          'Do a dry run, without actually uploading (but DOES check remote existance if configured)',
        defaultValue: false,
      },
      {
        key: '--result-file <resultFile>',
        description: 'Store the results in the given file',
        key: '--result-file <resultFile>',
        description: 'Store the results in the given file',
      },
      {
        key: '--delete-successful',
        description: 'Delete successful uploads, including existing uploads',
      },
      {
        key: '--delete-failure',
        description: 'Delete failed uploads',
      },
      {
        key: '-c, --configuration <json5File>',
        description: 'Use a given JSON5 file',
      },
      {
        key: '-d, --deployments <name>',
        repeat: true,
        description:
          'Deployment from the configuration to use. Repeat the option for more deployments. Required when the configuration has several and none has "default: true".',
        defaultValue: undefined,
      },
      {
        key: '-v, --verbose',
        description: 'Write verbose output',
        defaultValue: false,
      },
      {
        key: '--bucket <bucketName>',
        description: 'Name of the bucket to upload to',
      },
      {
        key: '--region <regionName>',
        description: 'Name of the bucket to upload to',
      },
      {
        key: '-r, --retrieve',
        description: 'Retrieve the files instead of storing',
        defaultValue: false,
      },
      {
        key: '--retries <retries>',
        description: 'Set how many retries before failing',
        defaultValue: 1,
      },
      {
        key: '--delay <delay>',
        description: 'Set the delay between retries',
        defaultValue: 5000,
      },
      {
        key: '--concurrent-uploads <count>',
        description: 'Count of how many concurrent uploads are allowed',
        defaultValue: 3,
      },
    ],

    programs: [
      {
        command: 'studies <studyUIDs...>',
        helpShort: 'deploydicomweb studies <studyUIDs...>',
        helpDescription: 'Deploy DICOMweb files to the cloud',
        options: [
          {
            key: '--no-index',
            description: "Don't create or update the index files",
            defaultValue: true,
          },
          {
            key: '--skip-store',
            description: 'Skip storing, so that indexing only is done',
            defaultValue: false,
          },
        ],
        isDefault: true,
        main: studiesMain,
      },
      {
        command: 'delete <studyUID>',
        helpShort: 'deploydicomweb delete <studyUID>',
        helpDescription:
          'Delete series, instances or a whole study from the cloud, and update the index files',
        options: [
          {
            key: '--series <seriesUID>',
            description:
              'Series to delete, or with --instance, the series to search. Repeat for more series',
            repeat: true,
          },
          {
            key: '--all-series',
            description: 'Delete the whole study',
          },
          {
            key: '--delete-empty-study',
            description: 'Delete the rest of the study when the delete leaves no series',
          },
          {
            key: '--instance <sopUID>',
            description: 'Instance to delete. Repeat for more instances',
            repeat: true,
          },
        ],
        main: deleteMain,
      },
      {
        command: 'client',
        helpShort: 'deploydicomweb client',
        helpDescription: 'Deploy client files to the cloud',
        main: clientMain,
      },
      {
        command: 'deduplicated <studyUID>',
        helpShort: 'Store deduplicated files',
        helpDescription: 'Stores the deduplicated files, allowing for later study updates',
        main: deduplicatedMain,
      },
      {
        command: 'update <studyUID>',
        helpShort: 'Update the studyUID in the cloud compared to local',
        helpDescription:
          'Stores files from the <part10>/<studyUID> directory and upload them, making them eventually consistent',
        main: updateConsistency,
      },
      {
        command: 'notification',
        helpShort: 'Scan for notifications',
        helpDescription: 'Scans for notifications to run the specified commands',
        main: notificationMain,
      },
      {
        command: 'theme',
        helpShort: 'deploydicomweb theme',
        helpDescription: 'Deploy updated theme files to the cloud',
        main: themeMain,
      },
    ],
  },
});

export default deployConfig;
