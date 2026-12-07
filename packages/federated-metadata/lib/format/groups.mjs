/**
 * The group table (FED-I-4): the group of each attribute. Rule 1 (functional group macros of the
 * Legacy Converted Enhanced mapping) comes first, then the general modules, from the most general.
 *
 * shortcut: a hand-made subset of PS3.3, and no rule 4 (IOD modules); the other attributes go to
 * `Unassigned`. Make the full table from the PS3.3 source before version 1. The table only grows:
 * an attribute that gets a new group keeps its old location with a `_ref` (FED-I-5).
 */
export const GROUP_TABLE_VERSION = 'subset-0.1';

const GROUPS = {
  // Rule 1: functional group macros
  PixelMeasuresSequence: ['PixelSpacing', 'SliceThickness', 'SpacingBetweenSlices'],
  PlanePositionSequence: ['ImagePositionPatient'],
  PlaneOrientationSequence: ['ImageOrientationPatient'],
  FrameVOILUTSequence: [
    'WindowCenter',
    'WindowWidth',
    'WindowCenterWidthExplanation',
    'VOILUTFunction',
  ],
  PixelValueTransformationSequence: ['RescaleIntercept', 'RescaleSlope', 'RescaleType'],
  FrameContentSequence: [
    'FrameAcquisitionDateTime',
    'FrameReferenceDateTime',
    'FrameAcquisitionDuration',
    'StackID',
    'InStackPositionNumber',
    'TemporalPositionIndex',
    'FrameAcquisitionNumber',
    'DimensionIndexValues',
  ],
  CTExposureSequence: ['XRayTubeCurrentInmA', 'ExposureTimeInms', 'ExposureInmAs', 'CTDIvol'],
  CTXRayDetailsSequence: ['KVP', 'FocalSpots', 'FilterType'],
  CTReconstructionSequence: ['ConvolutionKernel', 'ReconstructionDiameter'],
  MRTimingAndRelatedParametersSequence: ['RepetitionTime', 'FlipAngle', 'EchoTrainLength'],
  MREchoSequence: ['EchoTime'],
  // Rule 3: general modules, from the most general
  SOPCommon: [
    'SOPClassUID',
    'SOPInstanceUID',
    'SpecificCharacterSet',
    'InstanceCreationDate',
    'InstanceCreationTime',
    'TimezoneOffsetFromUTC',
  ],
  Patient: [
    'PatientName',
    'PatientID',
    'IssuerOfPatientID',
    'IssuerOfPatientIDQualifiersSequence',
    'OtherPatientIDsSequence',
    'PatientBirthDate',
    'PatientBirthTime',
    'PatientSex',
    'PatientAddress',
    'PatientTelephoneNumbers',
    'EthnicGroup',
  ],
  GeneralStudy: [
    'StudyInstanceUID',
    'StudyDate',
    'StudyTime',
    'ReferringPhysicianName',
    'StudyID',
    'AccessionNumber',
    'IssuerOfAccessionNumberSequence',
    'StudyDescription',
  ],
  // PatientComments is study data in this format (proposal §6.1)
  PatientStudy: ['PatientAge', 'PatientSize', 'PatientWeight', 'PatientComments'],
  GeneralSeries: [
    'Modality',
    'SeriesInstanceUID',
    'SeriesNumber',
    'Laterality',
    'SeriesDate',
    'SeriesTime',
    'PerformingPhysicianName',
    'ProtocolName',
    'SeriesDescription',
    'OperatorsName',
    'BodyPartExamined',
    'PatientPosition',
  ],
  FrameOfReference: ['FrameOfReferenceUID', 'PositionReferenceIndicator'],
  GeneralEquipment: [
    'Manufacturer',
    'InstitutionName',
    'InstitutionAddress',
    'StationName',
    'InstitutionalDepartmentName',
    'ManufacturerModelName',
    'DeviceSerialNumber',
    'SoftwareVersions',
  ],
  GeneralImage: [
    'InstanceNumber',
    'PatientOrientation',
    'ContentDate',
    'ContentTime',
    'ImageType',
    'AcquisitionNumber',
    'AcquisitionDate',
    'AcquisitionTime',
    'AcquisitionDateTime',
    'ImageComments',
    'BurnedInAnnotation',
    'LossyImageCompression',
    'DerivationDescription',
    'ReferencedImageSequence',
    'SourceImageSequence',
  ],
  ImagePlane: ['SliceLocation'],
  ImagePixel: [
    'SamplesPerPixel',
    'PhotometricInterpretation',
    'Rows',
    'Columns',
    'BitsAllocated',
    'BitsStored',
    'HighBit',
    'PixelRepresentation',
    'PlanarConfiguration',
    'PixelAspectRatio',
    'SmallestImagePixelValue',
    'LargestImagePixelValue',
  ],
  MultiFrame: ['NumberOfFrames', 'FrameIncrementPointer'],
};

const GROUP_OF = new Map(
  Object.entries(GROUPS).flatMap(([group, keywords]) => keywords.map(k => [k, group]))
);

/** True for a dcmjs private block key, for example `0029:ACME`. */
export const isPrivateBlockKey = key => /^[0-9A-Fa-f]{4}:/.test(key);

/** The group of one attribute: a private block is its own group (rule 2). */
export function groupOf(keyword) {
  if (isPrivateBlockKey(keyword)) return keyword;
  return GROUP_OF.get(keyword) ?? 'Unassigned';
}

/** Puts flat attributes into groups. `entries` is a list of [keyword, encodedValue]. */
export function toGroups(entries) {
  const out = {};
  for (const [keyword, value] of entries) {
    if (value === undefined) continue;
    const group = groupOf(keyword);
    if (isPrivateBlockKey(keyword)) out[group] = value;
    else (out[group] ||= {})[keyword] = value;
  }
  return out;
}
