import { data } from 'dcmjs';
import { frameAt, frameReader } from '../lib/format/valueAt.mjs';
window.bench = {
  naturalize: ds => data.DicomMetaDictionary.naturalizeDataset(ds),
  frameDataset: data.frameDataset,
  frameAt,
  frameReader,
};
