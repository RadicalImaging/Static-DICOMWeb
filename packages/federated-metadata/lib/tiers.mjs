import { data } from 'dcmjs';

/**
 * The tier table (FED-I-6): which document holds each attribute.
 *
 * shortcut: a hand-made list that follows the Basic Application Level Confidentiality Profile of
 * PS3.15 Annex E in part. Make the full table from Annex E before version 1.
 */
export const TIER = {
  PATIENT: 'patient',
  PATIENT_STUDY: 'patientStudy',
  STUDY: 'study',
  SERIES: 'series',
  INSTANCE: 'instance',
  CONTENT: 'content',
  DROP: 'drop',
};

const LISTED = {
  [TIER.PATIENT]: [
    'PatientName',
    'PatientID',
    'IssuerOfPatientID',
    'IssuerOfPatientIDQualifiersSequence',
    'OtherPatientIDsSequence',
    'OtherPatientIDs',
    'OtherPatientNames',
    'PatientBirthDate',
    'PatientBirthTime',
    'PatientSex',
    'PatientAddress',
    'PatientTelephoneNumbers',
    'PatientMotherBirthName',
    'EthnicGroup',
  ],
  [TIER.PATIENT_STUDY]: ['PatientAge', 'PatientWeight', 'PatientSize', 'PatientComments'],
  [TIER.STUDY]: [
    'StudyInstanceUID',
    'AccessionNumber',
    'IssuerOfAccessionNumberSequence',
    'StudyID',
    'StudyDate',
    'StudyTime',
    'StudyDescription',
    'ReferringPhysicianName',
    'ReferringPhysicianTelephoneNumbers',
    'PhysiciansOfRecord',
    'NameOfPhysiciansReadingStudy',
    'RequestingPhysician',
  ],
  [TIER.SERIES]: [
    'SeriesInstanceUID',
    'SeriesDate',
    'AcquisitionDate',
    'InstitutionName',
    'InstitutionAddress',
    'InstitutionalDepartmentName',
    'StationName',
    'DeviceSerialNumber',
    'OperatorsName',
    'PerformingPhysicianName',
    'PerformedProcedureStepStartDate',
    'PerformedProcedureStepID',
    'RequestAttributesSequence',
  ],
  [TIER.INSTANCE]: [
    'SOPInstanceUID',
    'MediaStorageSOPInstanceUID',
    'InstanceNumber',
    'ContentDate',
    'AcquisitionDateTime',
    'InstanceCreationDate',
  ],
  // The pixel data and the encapsulation are in the pixel storage, not in the metadata.
  [TIER.DROP]: [
    'PixelData',
    'FloatPixelData',
    'DoubleFloatPixelData',
    'SharedFunctionalGroupsSequence',
    'PerFrameFunctionalGroupsSequence',
    'AvailableTransferSyntaxUID',
  ],
};

const TIER_OF = new Map(
  Object.entries(LISTED).flatMap(([tier, keywords]) => keywords.map(k => [k, tier]))
);

/** Class UIDs and other UIDs that do not identify a study, a series or an instance. */
const CONTENT_UIDS = new Set([
  'SOPClassUID',
  'ReferencedSOPClassUID',
  'TransferSyntaxUID',
  'ReferencedTransferSyntaxUID',
  'ImplementationClassUID',
  'CodingSchemeUID',
  'MappingResourceUID',
  'ContextUID',
  'ContextGroupExtensionCreatorUID',
]);

export const vrOf = keyword => data.DicomMetaDictionary.nameMap[keyword]?.vr;

/** True for a UID attribute that can identify data: a UID that is not a class UID. */
export const isIdentifyingUid = keyword => vrOf(keyword) === 'UI' && !CONTENT_UIDS.has(keyword);

/**
 * The tier of one top-level attribute. Unlisted attributes follow the VR: a UID (other than a
 * class UID) and a date are instance identity, a person name is series identity, and the rest is
 * content.
 */
export function tierOf(keyword) {
  const listed = TIER_OF.get(keyword);
  if (listed) return listed;
  const vr = vrOf(keyword);
  if (vr === 'UI') return isIdentifyingUid(keyword) ? TIER.INSTANCE : TIER.CONTENT;
  if (vr === 'DA' || vr === 'DT') return TIER.INSTANCE;
  if (vr === 'PN') return TIER.SERIES;
  return TIER.CONTENT;
}
