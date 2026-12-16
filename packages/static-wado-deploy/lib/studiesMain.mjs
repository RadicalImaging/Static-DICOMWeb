import commonMain from './commonMain.mjs';
import uploadDeploy from './uploadDeploy.mjs';
import uploadIndex from './uploadIndex.mjs';
import retrieveDeploy from './retrieveDeploy.mjs';

export default async function (studies, options) {
  if (!studies?.length) {
    throw new Error(
      "No study UIDs specified - provide one or more study UIDs, or '*' for all studies."
    );
  }

  // `-d a b` was once two deployments, and `b` is now a study
  const names = studies.filter(it => this.deployments?.some(({ name }) => name === it));
  if (names.length) {
    throw new Error(
      `${names.join(', ')} is a deployment, not a study: repeat -d for each deployment`
    );
  }
  if (studies.length > 1 && studies.includes('*')) {
    throw new Error("'*' is all studies: do not give other studies with it");
  }

  if (studies[0] === '*') {
    return studyMainSingle.call(this, '', options);
  }
  for (const studyUID of studies) {
    await studyMainSingle.call(this, studyUID, options);
  }
}

export async function studyMainSingle(studyUID, options) {
  console.warn('Uploading study', studyUID);
  const studyDirectory = studyUID ? `studies/${studyUID}` : 'studies';
  if (options.retrieve) {
    console.log('Retrieve studyUID', studyUID);
    await commonMain(this, 'root', options, retrieveDeploy.bind(null, studyDirectory));

    return;
  }

  if (!options.skipStore) {
    await commonMain(this, 'root', options, uploadDeploy.bind(null, studyDirectory));
    console.log('Storing studyUID', studyUID);
    await commonMain(this, 'root', options, uploadDeploy.bind(null, studyDirectory));
  }
  if (options.index) {
    console.log('Calling commonMain to create index');
    await commonMain(this, 'root', options, uploadIndex.bind(null, studyDirectory));
  } else {
    console.log('NOT Calling commonMain to create index');
  }
}
