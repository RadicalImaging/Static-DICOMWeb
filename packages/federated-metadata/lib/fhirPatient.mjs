/**
 * The FHIR R5 form of a patient document (FED-I-9).
 */

// shortcut: a local extension URL for EthnicGroup; register a canonical URL before version 1
export const ETHNIC_GROUP_EXTENSION = 'urn:dicom:federated-metadata:EthnicGroup';
const REPRESENTATION_EXTENSION =
  'http://hl7.org/fhir/StructureDefinition/iso21090-EN-representation';
const REPRESENTATION = { Alphabetic: 'ABC', Ideographic: 'IDE', Phonetic: 'SYL' };
const GENDER = { M: 'male', F: 'female', O: 'other' };

const first = v => (Array.isArray(v) ? v[0] : v);

function humanName(text, representation) {
  const [family, given, middle, prefix, suffix] = text.split('^');
  const name = { text: [prefix, given, middle, family, suffix].filter(Boolean).join(' ') };
  if (family) name.family = family;
  const givenNames = [given, middle].filter(Boolean);
  if (givenNames.length) name.given = givenNames;
  if (prefix) name.prefix = [prefix];
  if (suffix) name.suffix = [suffix];
  if (representation !== 'ABC') {
    name.extension = [{ url: REPRESENTATION_EXTENSION, valueCode: representation }];
  }
  return name;
}

function names(patientName) {
  const pn = first(patientName);
  if (!pn) return [];
  if (typeof pn === 'string') return [humanName(pn, 'ABC')];
  return Object.entries(REPRESENTATION)
    .filter(([component]) => pn[component])
    .map(([component, code]) => humanName(pn[component], code));
}

function identifier(value, issuer, qualifiers) {
  if (!value) return undefined;
  const id = { value };
  const universal = first(qualifiers)?.UniversalEntityID;
  if (universal && first(qualifiers)?.UniversalEntityIDType === 'ISO')
    id.system = `urn:oid:${universal}`;
  if (issuer) id.assigner = { display: issuer };
  return id;
}

const fhirDate = da =>
  da && /^\d{8}$/.test(da) ? `${da.slice(0, 4)}-${da.slice(4, 6)}-${da.slice(6)}` : undefined;

/**
 * Makes a FHIR `Patient` resource from the `Patient` group of a patient document.
 *
 * @param {Object} patient - the naturalized attributes of the Patient module
 * @param {string} id - the patientKey
 * @param {string} source - the `meta.source` value
 */
export function toFhirPatient(patient = {}, id, source) {
  const resource = { resourceType: 'Patient', id };
  if (source) resource.meta = { source };
  const ids = [
    identifier(
      patient.PatientID,
      patient.IssuerOfPatientID,
      patient.IssuerOfPatientIDQualifiersSequence
    ),
    ...(patient.OtherPatientIDsSequence ?? []).map(o =>
      identifier(o.PatientID, o.IssuerOfPatientID, o.IssuerOfPatientIDQualifiersSequence)
    ),
  ].filter(Boolean);
  if (ids.length) resource.identifier = ids;
  const nameList = names(patient.PatientName);
  if (nameList.length) resource.name = nameList;
  const telecom = first(patient.PatientTelephoneNumbers);
  if (telecom) resource.telecom = [{ system: 'phone', value: telecom }];
  resource.gender = GENDER[patient.PatientSex] ?? 'unknown';
  const birthDate = fhirDate(patient.PatientBirthDate);
  if (birthDate) resource.birthDate = birthDate;
  if (patient.PatientAddress) resource.address = [{ text: first(patient.PatientAddress) }];
  if (patient.EthnicGroup) {
    resource.extension = [{ url: ETHNIC_GROUP_EXTENSION, valueString: first(patient.EthnicGroup) }];
  }
  return resource;
}
