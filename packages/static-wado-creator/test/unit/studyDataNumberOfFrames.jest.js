const fs = require('fs');
const os = require('os');
const path = require('path');
const { JSONReader, Tags, createVerboseLog } = require('@radicalimaging/static-wado-util');
const StudyData = require('../../lib/operation/StudyData');

createVerboseLog(false, { quiet: true });

const STUDY_UID = '1.2.3';
const SERIES_UID = '1.2.3.4';
const { getValue } = Tags;

const instanceJson = (sopUID, numberOfFrames) => {
  const instance = {
    '0020000D': { vr: 'UI', Value: [STUDY_UID] },
    '0020000E': { vr: 'UI', Value: [SERIES_UID] },
    '00080018': { vr: 'UI', Value: [sopUID] },
    '00080060': { vr: 'CS', Value: ['US'] },
  };
  if (numberOfFrames !== undefined) {
    instance['00280008'] = { vr: 'IS', Value: [numberOfFrames] };
  }
  return instance;
};

describe('StudyData.writeMetadata number of frames', () => {
  let studyPath;

  beforeEach(() => {
    studyPath = fs.mkdtempSync(path.join(os.tmpdir(), 'study-frames-'));
  });

  afterEach(() => {
    fs.rmSync(studyPath, { recursive: true, force: true });
  });

  it('gives the frame total of the series in the private attribute', async () => {
    const instances = [instanceJson('1.2.3.4.1', 30), instanceJson('1.2.3.4.2')];
    const studyData = new StudyData({ studyInstanceUid: STUDY_UID, studyPath }, {});
    studyData.deduplicated = instances;
    studyData.recombine = async index => instances[index];

    await studyData.writeMetadata();

    const seriesPath = path.join(studyPath, 'series', SERIES_UID);
    const [seriesQuery] = await JSONReader(seriesPath, 'series-singleton.json.gz');
    expect(getValue(seriesQuery, Tags.SeriesRelatedNumberOfFramesPrivate)).toBe(31);
    expect(getValue(seriesQuery, Tags.NumberOfSeriesRelatedInstances)).toBe(2);
    expect(seriesQuery[Tags.NumberOfFrames]).toBeUndefined();
  });
});
