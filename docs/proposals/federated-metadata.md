# Proposal: federated display-set metadata (`federatedmetadata`)

Status: proposal, for discussion. Not implemented.

After this proposal is accepted, the user requirements go into a specification in
[`docs/specs/`](../specs/README.md). The implementation requirements go into
[`docs/implementation/`](../implementation/README.md). This document gives the idea and some
examples. It does not give the exact rules.

## 1. Summary

Today, create-dicomweb writes one DICOMweb metadata document for each series. That document
holds the full JSON of each instance. It also writes one file for each frame. A viewer must do
these steps before it can show an image:

1. Get the metadata of each series.
2. Split each series into display sets, for example to separate a localizer from an axial
   stack, or one echo from another echo.
3. Get one file for each frame.

This proposal adds a new module and command, `federatedmetadata` (see
[§2](#2-the-module-and-the-command)). The command writes a **federated result set** from an
existing DICOMweb tree. The result set keeps two kinds of data apart:

- **Content** is the images and the metadata that a viewer needs to show them: geometry, pixel
  description, acquisition parameters, display sets and thumbnails. Content holds no patient
  identity, no study identity, no series identity and no instance UIDs. Content is stored one
  time.
- **Identity** is everything that links the content to a person, a place, a date or an original
  DICOM object. Identity is in **identity profiles**. A study can have more than one profile, for
  example the original identity, a de-identified version for a research site, and a teaching-file
  version. All the profiles of a study refer to the same content.

The documents, from the most identifying to the least identifying:

| Document | Part | Holds | Does not hold |
| --- | --- | --- | --- |
| Patient | profile | the patient module, and a list of the studies of that patient | study identity, content |
| Study | profile | the study identity (`StudyInstanceUID`, `AccessionNumber`, `StudyDate`, ...), and a link to the content | patient identity |
| Series index | profile | the `SeriesInstanceUID` and the storage key of each series | patient identity |
| Series identity | profile | the identifying attributes of one series (`InstitutionName`, `StationName`, ...) | patient identity, study identity |
| Instance map | profile | for each frame of one display set: `SOPInstanceUID`, `InstanceNumber`, `SeriesInstanceUID`, the frame number in the source instance | patient identity, study identity |
| View index | content | the display sets of one view | all identity |
| Display set | content | all the content metadata of one display set, in a compact form | all identity, all UIDs of the original objects |
| Pixel storage, thumbnail | content | the image data | all identity |

Each profile document is a separate object with a separate path. The **access method** decides
which objects a client can read (see [§6.1](#61-content-identity-profiles-and-access-methods)).

"Federated" means:

- One study can be in many patient documents and in many profiles. A teaching-file patient, an
  anonymized patient and a clinical patient can each list the same content, and the content
  identifies none of them.
- One study can have many views. A view is a set of display sets, made by one rule set or by
  one reader. Views do not change the content, and do not change each other.
- Many display sets, also in different views, refer to the same stored images. The images are
  stored one time.

The main points of the proposal:

- **The split happens on the server, before the files are stored.** The server runs the
  Cornerstone3D split rules (`@cornerstonejs/metadata`) with a rule set that you can configure.
  OHIF uses the same rules, so the server and the viewer get the same display sets.
- **Each display set gets its own UID.** The display-set UID has the job of a Series Instance
  UID for the display set.
- **The format is the dcmjs 1.x naturalized dataset, with one extension.** A value can vary
  over the frames of the display set. The extension stores that variation compactly.
- **The attributes are in groups.** An attribute of a functional group macro is in the group of
  that macro. A private attribute is in the group of its private creator. Each other attribute is
  in the group of the first PS3.3 module that includes it. A legacy single-frame CT series and an
  enhanced multi-frame CT instance give the same shape.
- **The pixel data is in a small number of large files for each series**, and not in one file
  for each frame. A display set refers to frames in those files. A client gets one frame with
  an HTTP range request, or a full volume with a small number of requests.
- **Each display set has one JPEG XL thumbnail**, at a direct path.

## 2. The module and the command

The work goes into a new package, `@radicalimaging/federated-metadata`
(`packages/federated-metadata`), with the command `federatedmetadata`. A separate package lets us
publish the format as a preliminary format:

- The package starts at version `0.x`. A change to the format is a minor release of that package.
  The change does not need a release of create-dicomweb or of the webserver.
- The documents give `"_meta": { "version": "0.1" }`. A reader rejects a version that it does not
  know. When the format is stable, the version becomes `1`.
- create-dicomweb does not change. A deployment that does not use the format sees no change.

`federatedmetadata` reads an existing DICOMweb tree, as create-dicomweb writes it (the series
metadata and the frame files). It writes the federated files next to that tree. A standard
DICOMweb client continues to work.

```text
federatedmetadata create  [studyUID...] --dicomdir ~/dicomweb [--split-rules rules.json] [--pixel-chunk-size 64M]
federatedmetadata update  [studyUID...] --dicomdir ~/dicomweb
federatedmetadata view    <studyUID> --view training --split-rules training-rules.json
federatedmetadata profile <studyUID> --profile research-a --deidentify research-a.json
federatedmetadata patient --profile original [--from-instances | --file patients.json]
```

- `create` writes the content of the given studies, or of all the studies in the tree, again.
  It also writes the `original` profile and the `default` view.
- `update` writes only what changed since the last run. It compares the generation key of each
  series (`seriesGenerationKey`) with the key that the last run recorded (see [§9](#9-updates)).
  A cron job or a notification of the webserver can run `update`.
- `view` adds a view to a study, or writes a view again. The view does not change the pixel
  storage or the other views.
- `profile` writes a de-identified profile of a study (see [§6.2](#62-identity-profiles)). It
  writes no content.
- `--split-rules <file>` gives a JSON rule set in the `@cornerstonejs/metadata` format. When you
  do not give the option, the command uses `defaultDisplaySetSplitRules`. A config-point setting
  can also give the rule set.
- `--pixel-chunk-size` gives the maximum size of one pixel file (see [§7](#7-image-storage)).
- `patient` writes the patient documents of one profile. It is a separate command, because a
  patient document is a statement about identity, not about the data (see
  [§6.5](#65-patient-documents)). `--from-instances` uses the patient attributes of the stored
  instances. `--file` uses a list that a teaching-file tool or an anonymization tool gives.

When the format is stable, create-dicomweb and the webserver can call the package directly, so
that the federated files are written when the data arrives (see [Q14](#q14)).

## 3. File layout

```text
content/<contentKey>/                                   content: no identity, no original UIDs
    views/index.json.gz                                 list of the views
    views/<viewId>/index.json.gz                        display-set index of one view
    displaysets/<displaySetUID>/metadata.json.gz        display-set document
    displaysets/<displaySetUID>/thumbnail.jxl           one thumbnail
    pixels/<storageKey>/0.mht  1.mht ...                pixel storage, one set for each series
    pixels/<storageKey>/index.json.gz                   frame index: frame path -> file, offset, length

identity/<profileId>/                                   one identity profile
    patients/<patientKey>/index.json.gz                 patient document
    studies/<studyUID>/index.json.gz                    study document: study identity, link to content
    studies/<studyUID>/patient-study.json.gz            Patient Study module (age, weight, size)
    studies/<studyUID>/series/index.json.gz             series index: SeriesInstanceUID -> storageKey
    studies/<studyUID>/series/<seriesUID>.json.gz       series identity
    studies/<studyUID>/instances/<displaySetUID>.json.gz   instance map of one display set
```

- `contentKey` and `storageKey` are opaque keys: a keyed hash (HMAC) of the original
  `StudyInstanceUID` or `SeriesInstanceUID`, with a secret of the deployment. A person who has the
  original UIDs cannot compute the keys without the secret. The writer gets the same keys on each
  run, so an update writes to the same paths.
- `<studyUID>` and `<seriesUID>` in a profile are the UIDs **of that profile**. In the `original`
  profile they are the original UIDs. In a de-identified profile they are the replacement UIDs.
- Each profile is under one prefix, `identity/<profileId>/`. One access rule for the path prefix
  (for example a CloudFront behavior or a bucket policy) can allow or block a full profile.
- The `original` profile can also be served at `studies/<studyUID>/federated/`, next to the
  DICOMweb files of the same study (see [Q13](#q13)).
- `patientKey` is a hash of `IssuerOfPatientID` and `PatientID`, or a key that the publisher of
  the patient document selects, for example a teaching-file case number (see [Q2](#q2)).

### The display-set UID

The display-set UID is `2.25.` followed by a number made from a keyed hash (with the secret of the
deployment) of the content of the display set: the ordered list of the source frames, and the
attributes that the rule adds. Then:

- a second run on the same data gives the same UID;
- two views that make the same display set get the same UID, and share the document;
- a bookmark, a measurement or a hanging protocol that refers to the display set continues to
  work;
- a person who has the original UIDs cannot compute the display-set UID, so the display-set UID
  does not link the content back to the original objects.

## 4. The value encoding

### 4.1 The base: the dcmjs 1.x naturalized dataset

Each document is a naturalized dataset, as in
[`naturalized-dataset.md` of dcmjs](https://github.com/dcmjs-org/dcmjs/blob/master/docs/specs/naturalized-dataset.md):
the keys are DICOM keywords, a VM 1 value is a single value, a multi-valued attribute is a
list, and a sequence is a list of items. Bulk data is a `BulkDataURI`, as in the current
metadata. A private block has the dcmjs block key (`"0029:ACME"`), and `_vrMap` gives the VR of
each private element.

The documents put the attributes into groups (see [§5](#5-attribute-groups)). The content of a
group is a naturalized dataset:

```json
{
  "GeneralSeries":         { "Modality": "CT" },
  "GeneralImage":          { "ImageType": ["ORIGINAL", "PRIMARY", "AXIAL"] },
  "PixelMeasuresSequence": { "PixelSpacing": [0.703, 0.703] }
}
```

### 4.2 The extension: a value that varies over the frames

A display set has an ordered list of frames, from index `0` to `n-1`. The order is the sort
order of the split rule. The display-set document and the instance map use the same index. Each
attribute can have one of these forms:

| Form | Meaning | Example |
| --- | --- | --- |
| Single value | The same value in all frames. This is a plain naturalized value. | `"Modality": "CT"` |
| Value with exceptions | One value, and a different value at some indexes. | `{ "_value": 40, "_except": { "0": 300 } }` |
| Computed: linear | `start + step × index` | `{ "_linear": { "start": 1, "step": 1 } }` |
| Computed: cyclic | `values[index % values.length]` | `{ "_cycle": [0, 500, 1000] }` |
| Array of the forms above | One form for each component of a multi-valued attribute. | `[-180, -180, { "_linear": { "start": -120.5, "step": -1.25 } }]` |
| Array of values | The full list, one value for each frame. | `{ "_values": [212, 215, 219] }` |

The extension uses only keys that start with `_`. dcmjs 1.x already reserves these keys
(`_vrMap`, `_meta`), and a DICOM keyword never starts with `_`. A reader can tell a varying
value from a plain value, a PN object or a sequence item from the keys only.

The forms combine:

- A computed value can have exceptions. For example, an axial stack has one missing slice:
  `{ "_linear": { "start": -120.5, "step": -1.25 }, "_except": { "57": -192.5 } }`.
- A computed value can repeat or restart:
  - `repeat: k` keeps each value for `k` frames.
  - `period: p` starts again after `p` frames.

  These options cover interleaved data. For example, 4D CT has 10 phases for each slice, and
  the frames are in slice order:

  ```json
  "TemporalPositionIndex": { "_cycle": [1, 2, 3, 4, 5, 6, 7, 8, 9, 10] },
  "ImagePositionPatient": [-180, -180, { "_linear": { "start": 0, "step": -2.5, "repeat": 10 } }]
  ```

- A text template makes a UID from a number. Many devices make the SOP Instance UIDs of a
  series with a counter. The instance map uses this form:

  ```json
  "SOPInstanceUID": { "_template": "1.2.840.113619.2.55.3.4.{}", "_linear": { "start": 1001, "step": 1 } }
  ```

  When the UIDs do not follow a pattern, the encoder uses `_values`.

The array of values (`_values`) is a wrapped object, and not a plain list. A plain list already
means "a multi-valued attribute with the same value in all frames", for example
`"ImageType": [...]`. The wrapper keeps the two meanings separate.

### 4.3 How the encoder selects a form

The encoder reads each attribute over all the frames, and it uses the first form that fits:

1. All the values are equal: a single value.
2. The values fit a linear or a cyclic form, with some exceptions: a computed value.
3. A small number of frames have a different value (for example, less than 10 %): a value with
   exceptions.
4. A multi-valued attribute: steps 1 to 3 for each component, and an array of the results.
5. Else: `_values`.

The encoding must be lossless: when a reader expands the encoding, it must get the original
values. Decimal strings (`DS`) need care. A linear form is accepted only when each computed
value gives the original text, at the precision of the original text. Else the encoder uses
`_values`. A round-trip test (encode, then expand, then compare) is the main test of the
encoder.

### 4.4 How a reader expands a value

The client code is small:

```js
function valueAt(v, i) {
  if (Array.isArray(v)) return v.map(c => valueAt(c, i));          // per component
  if (v === null || typeof v !== "object" || !hasUnderscoreKey(v)) return v; // plain value
  if (v._except && i in v._except) return v._except[i];
  if (v._values) return v._values[i];
  let n = i;
  const { repeat = 1, period } = v._linear ?? {};
  n = Math.floor(n / repeat);
  if (period) n %= period;
  let out = v._linear ? v._linear.start + v._linear.step * n
          : v._cycle  ? v._cycle[i % v._cycle.length]
          : v._value;
  return v._template ? v._template.replace("{}", out) : out;
}
```

`frameAt(displaySet, i, ...profileDocuments)` applies `valueAt` to each attribute of each group of
the display set, and of each profile document that the client can read (for example the instance
map). It removes the groups, and it returns a plain naturalized dataset for frame `i`. The result has the same shape as the result of
`frameDataset()` of dcmjs (see [§5](#5-attribute-groups)). The best location
for this function is dcmjs 1.x, so that OHIF, the server and other tools all use one copy (see
[Q6](#q6)).

## 5. Attribute groups

Each dataset document (display set, instance map, study, series identity, Patient Study, patient)
puts its attributes into groups. A group is an object at the top level of the document. The top
level holds only groups and keys that start with `_` (`_meta`, `_vrMap`, `_pixels`, and the
links). So a reader knows that each other top-level key is a group, and a group name cannot be
read as an attribute.

The writer selects the group of each attribute with these rules, in this order. The first rule
that gives a group wins:

1. **Functional group macro, for all SOP classes.** The writer applies the mapping of the Legacy
   Converted Enhanced IODs (PS3.3 A.70 to A.72) to every SOP class, not only to CT, MR and PET.
   When the mapping puts an attribute in a functional group macro (PS3.3 C.7.6.16.2), the
   attribute goes into the group of that macro. The group name is the sequence keyword of the
   macro. For example, `ImagePositionPatient` of a legacy CT image, of a US image or of a
   secondary capture goes into `PlanePositionSequence`. An enhanced instance already has its
   attributes in the macros.
2. **Private creator.** A private attribute of a reserved block goes into the group of its block.
   The group name is the block key of dcmjs 1.x (`"0009:GEMS_IDEN_01"`), and the group holds the
   `creator` value and the elements (`x04`, ...). This is the naturalized form of dcmjs with no
   change.
3. **General module.** An attribute that a general module includes goes into the group of that
   module. A general module is a module that is not specific to one SOP class or one modality:
   the common modules of PS3.3 (for example C.7 and C.12), but not the modality-specific modules of
   C.8. The writer checks the general modules from the most general to the more specific:
   `SOPCommon`, `Patient`, `GeneralStudy`, `PatientStudy`, `GeneralSeries`, `FrameOfReference`,
   `GeneralEquipment`, `GeneralImage`, `ImagePlane`, `ImagePixel`, `MultiFrame`, and the others.
   For example, `ImageType` is in the General Image module and in the CT Image module, so it goes
   into `GeneralImage`.
4. **Module of the IOD.** An attribute that rules 1 to 3 do not place goes into the
   modality-specific module of the IOD of the SOP class that includes it, for example `CTImage`,
   `MRImage` or `USRegionCalibration`. So these groups hold only the attributes that are really
   specific to the IOD.
5. **Unassigned.** An attribute that no module includes (a retired attribute, an unknown standard
   tag, a private element with no creator) goes into the group `Unassigned`.

The group name is the module name with no spaces. The map from attribute to group is a fixed
table, made from the PS3.3 source of one edition of the standard. The package includes the table,
and `_meta.standard` gives the edition (for example `"2026b"`). Rules 1 to 3 give the same group
for an attribute in all SOP classes. Only rule 4 depends on the SOP class.

An example, with values that vary:

```json
{
  "GeneralImage":             { "ImageType": ["ORIGINAL", "PRIMARY", "AXIAL"] },
  "PixelMeasuresSequence":    { "PixelSpacing": [0.703, 0.703], "SliceThickness": 1.25 },
  "PlaneOrientationSequence": { "ImageOrientationPatient": [1, 0, 0, 0, 1, 0] },
  "PlanePositionSequence":    { "ImagePositionPatient": [-180, -180, { "_linear": { "start": -120.5, "step": -1.25 } }] },
  "FrameVOILUTSequence":      { "WindowCenter": 40, "WindowWidth": 400 },
  "PixelValueTransformationSequence": { "RescaleIntercept": -1024, "RescaleSlope": 1, "RescaleType": "HU" },
  "CTExposureSequence":       { "XRayTubeCurrentInMilliAmps": { "_values": [212, 215, 219, "..."] } },
  "0009:GEMS_IDEN_01":        { "creator": "GEMS_IDEN_01", "reservedBlock": 16, "x04": ["SCANNER-A"] }
}
```

The reasons for the groups:

- **Related attributes are together.** A decoder reads `ImagePixel`. A geometry step reads
  `PixelMeasuresSequence`, `PlaneOrientationSequence` and `PlanePositionSequence`. A hanging
  protocol reads `GeneralSeries`.
- **One shape for all SOP classes.** A viewer reads the same groups for CT, MR, PET, a legacy series
  and an enhanced instance. It does not need one code path for "single-frame" data and another for
  "multi-frame" data.
- **A private block stays with its creator.** The join and the export make the block again with
  no lookup, and the creator does not need its own entry.
- **Each document uses the same group names.** The join of the documents merges the groups of the
  same name. A group is not an identity tier: the tier is selected for each attribute (see
  [§6.1](#61-content-identity-profiles-and-access-methods)). For example, `GeneralEquipment` in
  the display set holds `Manufacturer`, and `GeneralEquipment` in the series identity holds
  `InstitutionName`.

The varying-value encoding removes the need for separate shared groups and per-frame groups. When
an export makes an enhanced DICOM object again, a functional group with only single values goes
into `SharedFunctionalGroupsSequence`, and a functional group with a varying value goes into
`PerFrameFunctionalGroupsSequence`. This is the rule of PS3.3 C.7.6.16: a macro is shared, or it
is per-frame, and never both. The module groups and the private groups go to the root of the
object.

The lists in the indexes (the view index, the series index, the list of studies of a patient) are
not datasets. They are flat summaries, with no groups.

## 6. The documents

### 6.1 Content, identity profiles and access methods

The writer sorts each attribute into one tier, with a table, before the encode step:

| Tier | Object | Example attributes |
| --- | --- | --- |
| Patient identity | patient document | `PatientName`, `PatientID`, `IssuerOfPatientID`, `OtherPatientIDsSequence`, `PatientBirthDate`, `PatientSex`, `PatientAddress` |
| Patient Study | `patient-study.json.gz` | `PatientAge`, `PatientWeight`, `PatientSize` |
| Study identity | study document | `StudyInstanceUID`, `AccessionNumber`, `IssuerOfAccessionNumberSequence`, `StudyID`, `StudyDate`, `StudyTime`, `StudyDescription`, `ReferringPhysicianName` |
| Series identity | series index, series identity | `SeriesInstanceUID`, `InstitutionName`, `InstitutionAddress`, `InstitutionalDepartmentName`, `StationName`, `DeviceSerialNumber`, `OperatorsName`, `PerformingPhysicianName`, `SeriesDate`, `AcquisitionDate` |
| Instance identity | instance map | `SOPInstanceUID`, `InstanceNumber`, the frame number in the source instance, the `SeriesInstanceUID` of each frame, `ContentDate`, `AcquisitionDateTime`, references to other instances |
| Content | view index, display set, pixels, thumbnail | everything else: geometry, pixel description, acquisition parameters, `Modality`, `SeriesNumber`, `SeriesDescription`, times of day |

The rules:

- The study document holds study identity, and no patient identity.
- The content holds no patient identity, no study identity, no series identity and no instance
  identity. The content paths use opaque keys, so the paths also identify nothing.
- An attribute that is not in the table is content. A private attribute is content, unless a
  rule of the table names its block. The table is a configuration, and a deployment can add
  attributes to it (see [Q2](#q2)).

An **access method** is a way to reach the data, for example a URL prefix with its own
authentication. Each access method gives a set of objects:

| Access method | Objects | Example |
| --- | --- | --- |
| Clinical | content, profile `original` (all documents) | a radiologist reads the study |
| Research site A | content, profile `research-a` | the site sees replacement UIDs and no names |
| Teaching | content, profile `teaching` (patient document with a case number, no series identity) | a teaching file |
| AI pipeline | content only | a model gets geometry and pixels, and no UIDs |

The server does not make a copy of the images or of the display sets for each access method. Each
access method gets a different set of small identity documents. A link to an object that the
access method cannot read gives `403` or `404`, and the client shows the content without that
identity.

A client with full access joins the documents: patient document, study document, series identity,
instance map and display set together give the same attributes as the original instances. An
export to DICOM uses the same join.

The Patient Study module needs special care. `PatientWeight` and `PatientSize` are needed for PET
SUV, and an anonymized profile often must keep them. So the Patient Study module is a separate
object, and not part of the patient document (see [Q2](#q2)).

The per-instance DICOMweb metadata does not change. It keeps all the attributes of each instance
as they were received. An access method that must not see identity must block that metadata (see
[Q8](#q8)).

### 6.2 Identity profiles

A profile is one version of the identity of a study. Each profile has the same documents: a study
document, a Patient Study object, a series index, a series identity for each series, and an
instance map for each display set.

- The `original` profile holds the original values. `federatedmetadata create` can write it. A
  deployment can also leave it out of the default archive component, and keep the original
  patient and study data in a different store (see [§6.9](#69-ownership-of-the-documents)).
- A de-identified profile holds replacement values. `federatedmetadata profile` writes it from the
  `original` profile and a de-identification rule file: which attributes to remove, which to
  replace, how to make the replacement UIDs, and a date shift. The replacement UIDs are stable:
  the same original UID and the same profile give the same replacement UID on each run.
- A profile can leave out a document. For example, the `teaching` profile has no series identity,
  so the institution is not visible.
- A profile can name the views that it shows (see [Q16](#q16)).

All the profiles of a study refer to the same `content/<contentKey>/`. A new profile writes only
the identity documents, a few KB for each study. It writes no pixels, no display sets and no
thumbnails.

### 6.3 Study document, series index, series identity

The study document of a profile holds the study identity of that profile, and the links to the
other objects. It holds no patient identity. It holds no display sets, because the display sets
depend on the view.

```json
{
  "_meta": { "format": "federated-study", "version": "0.1", "profile": "original" },
  "GeneralStudy": {
    "StudyInstanceUID": "1.2.840.113619.2.55.3.4",
    "AccessionNumber": "A123",
    "StudyID": "4471",
    "StudyDate": "20261103",
    "StudyTime": "101200",
    "StudyDescription": "CT CHEST W CONTRAST",
    "ReferringPhysicianName": { "Alphabetic": "Smith^Ann" }
  },
  "_summary": { "ModalitiesInStudy": ["CT", "SR"], "NumberOfStudyRelatedSeries": 2, "NumberOfStudyRelatedInstances": 243 },
  "_links": {
    "content": "../../../../content/k7Qm2xR9vT4bW1cZ/",
    "series": "series/index.json.gz",
    "instances": "instances/",
    "patientStudy": "patient-study.json.gz"
  }
}
```

`_summary` holds the query attributes of PS3.18 that no PS3.3 module includes.

The same study in the `research-a` profile:

```json
{
  "_meta": { "format": "federated-study", "version": "0.1", "profile": "research-a" },
  "GeneralStudy": {
    "StudyInstanceUID": "2.25.118000276338127467012845012119384125",
    "StudyID": "RA-0007",
    "StudyDate": "20000315"
  },
  "_summary": { "ModalitiesInStudy": ["CT", "SR"] },
  "_links": { "content": "../../../../content/k7Qm2xR9vT4bW1cZ/", "series": "series/index.json.gz",
              "instances": "instances/", "patientStudy": "patient-study.json.gz" }
}
```

The Patient Study object (`patient-study.json.gz`):

```json
{ "PatientStudy": { "PatientAge": "054Y", "PatientWeight": 72.5, "PatientSize": 1.68 } }
```

The series index of a profile lists the acquired series, with the UIDs of that profile. It links
each series to its pixel storage in the content:

```json
[
  {
    "SeriesInstanceUID": "1.2.840.113619.2.55.3.4.1",
    "SeriesNumber": 1,
    "Modality": "CT",
    "NumberOfSeriesRelatedInstances": 242,
    "storageKey": "p3Hd8sLq0Yw2",
    "identity": "1.2.840.113619.2.55.3.4.1.json.gz"
  },
  {
    "SeriesInstanceUID": "1.2.840.113619.2.55.3.4.99",
    "SeriesNumber": 99,
    "Modality": "SR",
    "NumberOfSeriesRelatedInstances": 1,
    "identity": "1.2.840.113619.2.55.3.4.99.json.gz"
  }
]
```

A series identity object (`series/1.2.840.113619.2.55.3.4.1.json.gz`):

```json
{
  "GeneralSeries": {
    "SeriesInstanceUID": "1.2.840.113619.2.55.3.4.1",
    "SeriesDate": "20261103",
    "OperatorsName": { "Alphabetic": "Tech^Pat" }
  },
  "GeneralEquipment": {
    "InstitutionName": "General Hospital",
    "InstitutionalDepartmentName": "Radiology",
    "StationName": "CT01",
    "DeviceSerialNumber": "SN-998877"
  },
  "GeneralImage": { "AcquisitionDate": "20261103" }
}
```

### 6.4 Views and the display-set index

A **view** is one set of display sets for a study. Views are content: they hold no identity, so
all profiles can use them. Examples:

| View | Made by |
| --- | --- |
| `default` | the default rule set of `@cornerstonejs/metadata` |
| `mpr` | a rule set that keeps only reconstructable volumes |
| `read-1`, `read-2` | two readers of a double read, each with their own selection or rule set |
| `training`, `final` | a training read and the final read of the same study |

The list of views (`content/<contentKey>/views/index.json.gz`):

```json
[
  { "viewId": "default", "rules": "@cornerstonejs/metadata default@5.22", "created": "20261103T120000" },
  { "viewId": "training", "rules": "rules/training-v3.json", "created": "20261120T090000" }
]
```

The display-set index of one view (`views/default/index.json.gz`) is the "series list" of that
view. A viewer uses it in the same way as a DICOMweb series query: for the study browser and for
the hanging protocol.

```json
[
  {
    "DisplaySetUID": "2.25.31415926535897932384626433832795028841",
    "SeriesNumber": 1,
    "Modality": "CT",
    "SeriesDescription": "SCOUT",
    "SOPClassUID": "1.2.840.10008.5.1.4.1.1.2",
    "NumberOfFrames": 2,
    "isReconstructable": false,
    "splitNumber": 1,
    "href": "../../displaysets/2.25.31415926535897932384626433832795028841/metadata.json.gz",
    "thumbnail": "../../displaysets/2.25.31415926535897932384626433832795028841/thumbnail.jxl"
  },
  {
    "DisplaySetUID": "2.25.27182818284590452353602874713526624977",
    "SeriesNumber": 1,
    "Modality": "CT",
    "SeriesDescription": "AXIAL 1.25mm",
    "NumberOfFrames": 240,
    "isReconstructable": true,
    "splitNumber": 2,
    "href": "../../displaysets/2.25.27182818284590452353602874713526624977/metadata.json.gz",
    "thumbnail": "../../displaysets/2.25.27182818284590452353602874713526624977/thumbnail.jxl"
  }
]
```

One acquired series gave two display sets in this view: the scout and the axial stack. A
`training` view can give different display sets from the same images, for example the axial
stack without its first 20 slices. The two views then refer to two different display-set
documents, and both documents refer to the same pixel storage.

A display set can also take frames from more than one series. An example is a PET-CT fusion
pair, or a stack that a device split over two series. The `_pixels` section of
[§7](#7-image-storage) supports this case, because each frame names its own storage.

### 6.5 Patient documents

A patient document is a statement about identity: "these studies belong to this patient". The
publisher of the profile makes the statement, not the content.

```json
{
  "_meta": { "format": "federated-patient", "version": "0.1", "profile": "teaching" },
  "Patient": {
    "PatientName": { "Alphabetic": "Case^0042" },
    "PatientID": "TF-0042",
    "IssuerOfPatientID": "TEACHING-FILE"
  },
  "_studies": [
    { "StudyInstanceUID": "2.25.9912...", "StudyDate": "20000315", "ModalitiesInStudy": ["CT"],
      "href": "../../studies/2.25.9912.../index.json.gz" },
    { "StudyInstanceUID": "2.25.4471...", "StudyDate": "19990210", "ModalitiesInStudy": ["CT"],
      "href": "https://other.example.org/dicomweb/identity/teaching/studies/2.25.4471.../index.json.gz" }
  ]
}
```

- The clinical patient `Doe^Jane` (profile `original`) and the teaching-file patient `Case^0042`
  (profile `teaching`) each have a patient document. Both reach the same content. Neither name is
  in the content.
- A study `href` can point to a different root or a different server (see [Q1](#q1)).
- A separate service owns the patient documents (see [§6.9](#69-ownership-of-the-documents)).
  `federatedmetadata patient --from-instances` is a reference implementation. It makes the
  patient documents of the `original` profile from the patient attributes of the received
  instances, for a deployment that has no such service.

### 6.6 Display-set document

Example: the axial CT display set, with 240 frames.

```json
{
  "_meta": {
    "format": "federated-displayset", "version": "0.1", "standard": "2026b",
    "displaySetUID": "2.25.27182818284590452353602874713526624977", "frames": 240
  },
  "SOPCommon":        { "SOPClassUID": "1.2.840.10008.5.1.4.1.1.2" },
  "GeneralSeries":    { "Modality": "CT", "SeriesNumber": 1, "SeriesDescription": "AXIAL 1.25mm" },
  "GeneralEquipment": { "Manufacturer": "GE MEDICAL SYSTEMS", "ManufacturerModelName": "Revolution CT" },
  "GeneralImage":     {
    "ImageType": ["ORIGINAL", "PRIMARY", "AXIAL"],
    "AcquisitionTime": { "_values": ["101502.120", "101502.620", "..."] }
  },
  "ImagePixel":       {
    "Rows": 512, "Columns": 512, "SamplesPerPixel": 1,
    "BitsAllocated": 16, "BitsStored": 12, "HighBit": 11, "PixelRepresentation": 1,
    "PhotometricInterpretation": "MONOCHROME2"
  },
  "PixelMeasuresSequence":    { "PixelSpacing": [0.703, 0.703], "SliceThickness": 1.25 },
  "PlaneOrientationSequence": { "ImageOrientationPatient": [1, 0, 0, 0, 1, 0] },
  "PlanePositionSequence":    { "ImagePositionPatient": [-180, -180, { "_linear": { "start": -120.5, "step": -1.25 } }] },
  "FrameVOILUTSequence":      { "WindowCenter": 40, "WindowWidth": 400 },
  "PixelValueTransformationSequence": { "RescaleIntercept": -1024, "RescaleSlope": 1, "RescaleType": "HU" },
  "0043:GEMS_PARM_01":        { "creator": "GEMS_PARM_01", "reservedBlock": 16, "x27": ["/1.0:1"] },
  "_vrMap": { "0043:GEMS_PARM_01": { "x27": "SH" } },

  "_pixels": {
    "TransferSyntaxUID": "1.2.840.10008.1.2.4.80",
    "files": ["../../pixels/p3Hd8sLq0Yw2/0.mht", "../../pixels/p3Hd8sLq0Yw2/1.mht"],
    "file":   { "_values": [0, 0, 0, "...", 1, 1] },
    "offset": { "_values": [411342, 616753, 820931, "..."] },
    "length": { "_values": [205411, 204178, 203990, "..."] }
  }
}
```

The document has no `StudyInstanceUID`, no `SeriesInstanceUID`, no `SOPInstanceUID`, no
`InstanceNumber`, no dates and no series identity. `AcquisitionTime` is a time of day, and it has
no meaning without the date of the study document. The pixel paths use the opaque storage key.

The offsets start after the two scout frames, because the scout frames are first in the storage
of the series. The scout display set refers to the start of the same file.

### 6.7 Instance map

The instance map of one display set, in one profile, gives the original identity of each frame.
It uses the same frame index as the display-set document, and the same value encoding.

`identity/original/studies/1.2.840.113619.2.55.3.4/instances/2.25.27182818284590452353602874713526624977.json.gz`:

```json
{
  "_meta": {
    "format": "federated-instances", "version": "0.1", "profile": "original",
    "displaySetUID": "2.25.27182818284590452353602874713526624977", "frames": 240
  },
  "SOPCommon":     { "SOPInstanceUID": { "_template": "1.2.840.113619.2.55.3.4.1.{}", "_linear": { "start": 3, "step": 1 } } },
  "GeneralSeries": { "SeriesInstanceUID": "1.2.840.113619.2.55.3.4.1" },
  "GeneralImage":  { "InstanceNumber": { "_linear": { "start": 1, "step": 1 } }, "ContentDate": "20261103" },
  "_frame": 1
}
```

`_frame` is the 1-based frame number in the source instance. It is not a DICOM attribute, so it
has a `_` key. It is `1` for single-frame instances, and a linear value for the frames of one
multi-frame instance.

The same display set in the `research-a` profile has replacement UIDs. Replacement UIDs usually
have no pattern, so the map uses `_values`:

```json
{
  "_meta": {
    "format": "federated-instances", "version": "0.1", "profile": "research-a",
    "displaySetUID": "2.25.27182818284590452353602874713526624977", "frames": 240
  },
  "SOPCommon":     { "SOPInstanceUID": { "_values": ["2.25.30111...", "2.25.89120...", "..."] } },
  "GeneralSeries": { "SeriesInstanceUID": "2.25.20553847119430271556283409178261138811" },
  "GeneralImage":  { "InstanceNumber": { "_linear": { "start": 1, "step": 1 } }, "ContentDate": "20000315" },
  "_frame": 1
}
```

The main user of the instance map is the key mapper of the server (see
[§6.8](#68-frame-paths-and-the-key-mapper)). A client needs the instance map only to show the
original UIDs, or to get a frame with a standard DICOMweb request as a fallback. A client with no
instance map can show, measure and segment all the images, because a reference inside the study
uses a frame path, not a UID.

### 6.8 Frame paths and the key mapper

A reference from one object of a study to a frame of the same study (a measurement, a
segmentation, a key image, a display set) uses a **frame path**, and not a `SOPInstanceUID`. A
frame path is made from simple numbers of the content:

```text
<storageKey>/<instance>/<frame>          for example   p3Hd8sLq0Yw2/3/1
```

- `storageKey` has the job of a series UID. It is the opaque key of the pixel storage of the
  series.
- `instance` has the job of a SOP instance UID. It is the 1-based number of the instance in the
  pixel storage of the series (the storage order of [§7](#7-image-storage)). It never changes when
  an instance is added, because new instances go at the end.
- `frame` is the 1-based frame number in the instance.

A frame path holds no identity, and it is the same in all profiles and all views. A display set
gives the frame path of each frame compactly, because the numbers are usually linear:

```json
"_frames": { "storageKey": "p3Hd8sLq0Yw2", "instance": { "_linear": { "start": 3, "step": 1 } }, "frame": 1 }
```

The pixel storage of each series has a frame index (`pixels/<storageKey>/index.json.gz`). The
frame index gives the file, the offset and the length of each frame path. So a frame path resolves
to bytes without a display set, and a reference stays valid when a view splits the series in a
different way.

A **key mapper** on the server converts frame paths to original UIDs, and back. It reads the
instance maps of a profile, or the keys of the archive directly. Clients do not do this
conversion:

- **Import.** A client sends a SEG, an RTSTRUCT or an SR object that refers to original UIDs. The
  key mapper changes each `(SOPInstanceUID, frame number)` to a frame path, for the given profile.
- **Export.** A client asks for the result of a display set, in a given profile, for a given
  destination. The key mapper changes each frame path to the `(SOPInstanceUID, frame number)` of
  that profile, and the server sends the DICOM objects.

So the client does not need to read the instance maps to make or show a reference. A client that
cannot read any profile (for example the AI pipeline) can still make a segmentation, and the
server can export it later with the UIDs of the correct profile (see [Q3](#q3)).

### 6.9 Ownership of the documents

`federatedmetadata` is a library and a reference command. It does not own the identity of a
study. In a full deployment:

- A **separate service** owns the patient documents, the study documents, and the display-set
  documents and views that are published for each profile. That service selects which studies
  belong to a patient, which profiles exist, and which views each profile shows. It can call the
  `federatedmetadata` package to make the documents.
- The **archive component** stores the content: the pixel storage, the frame indexes, the
  display-set documents and the thumbnails. It runs the key mapper.
- The original patient and study data is stored in some place, but the default archive component
  does not have to include it. A deployment that keeps the original data in a different store
  publishes no `original` profile from the archive.

A small deployment with no separate service uses the reference commands of
[§2](#2-the-module-and-the-command) for all the documents.

## 7. Image storage

The pixel storage belongs to the acquired series. It does not belong to a display set, a view or
a profile. Each frame is stored one time, and each display set that shows the frame refers to it.

- The frames of one series go into a small number of files of about 64 MB each, in
  `content/<contentKey>/pixels/<storageKey>/`. At the first write, the order is the order of the
  instances in the series (`InstanceNumber`, then the frame number).
- **A frame-level pixel file never changes after it is written.** An instance that arrives later
  goes into a new file of the same series storage. The writer does not append to an existing file,
  and it does not write an existing file again. The new instance gets the next number, so the
  number of each instance in the storage (the `instance` of a frame path,
  [§6.8](#68-frame-paths-and-the-key-mapper)) never changes.
- Only the frame index (`pixels/<storageKey>/index.json.gz`) is written again, to add the new frame
  paths. A CDN or a client can cache each pixel file with no limit of time.
- A series that gets one instance at a time (for example, a slow upload) can get many small files.
  `federatedmetadata` can write a new, combined set of files later, under a new storage key, but
  it does not change the old files (see [Q9](#q9)).
- Each file is a `multipart/related` body (`.mht`), as create-dicomweb writes for frames today.
  The part headers hold no `Content-Location` with an original UID.
- The `_pixels` section of a display set gives the file, the byte offset and the length of each
  of its frames. A display set can use frames in any order, frames from part of a series, and
  frames from more than one series.
- A client gets one frame with an HTTP `Range` request. When the display set has the same order
  as the storage, the client gets the full display set with one request for each file. When the
  order is different, the client joins the ranges that are next to each other, and the number of
  requests stays small.
- A new view writes no image data. A new profile writes no image data.
- When the data is uncompressed, all the frames have the same size, and the offsets are
  computed values:

  ```json
  "file":   { "_linear": { "start": 0, "step": 1, "repeat": 128 } },
  "offset": { "_linear": { "start": 0, "step": 524288, "period": 128 } }
  ```

  (128 frames of 512 × 512 × 2 bytes in each 64 MB file. A display set that starts in the
  middle of the storage has a different `start`.)

### 7.1 Display-set thumbnail

Each display set has exactly one thumbnail, at one direct path:

```text
content/<contentKey>/displaysets/<displaySetUID>/thumbnail.jxl    image/jxl
```

A client gets the thumbnail with one request, from the display-set index, and it does not read
the display-set document or any pixel data first.

- **Format.** JPEG XL only. The encoder is the JPEG XL codec of `@cornerstonejs/dicom-codec`
  (`codecs/jpegxl.js`, on `@cornerstonejs/codec-libjxl`). It is WebAssembly, so the package needs
  no native image library. A browser without native JPEG XL support decodes the thumbnail with the
  JPEG XL decoder that Cornerstone3D already loads (`@cornerstonejs/codec-libjxl`).
- **One size, lossy.** The long side is 512 px. A browser can scale one 512 px image down for a
  small thumbnail strip, and up to a usable preview. The encode is lossy, with a Butteraugli
  distance of about 4. That is much more lossy than the "visually lossless" default of the codec
  (distance 1.0). A thumbnail is only for recognition, not for diagnosis.
- **Progressive.** A JPEG XL stream can give a lower resolution preview from its first bytes. A
  client that needs a very small thumbnail can read only the first part of the file with a
  `Range` request.
- **Which frame.** The middle frame of the display set, in the display-set order, as the
  `--series-thumbnail` option of create-dicomweb does today. A display set of one multi-frame
  instance uses its middle frame. A non-image display set (SR, SEG, PDF) has no thumbnail, or a
  fixed icon for its type (see [Q15](#q15)).
- **Window.** The thumbnail uses the window of the middle frame (`FrameVOILUTSequence`), else a
  window from the pixel values. The rendered image is 8-bit.
- **Shared with the display set.** Two views that share a display set also share its thumbnail.
  A new view writes thumbnails only for its new display sets. A new profile writes no thumbnails.
- **Burned-in text.** The thumbnail is content. But pixel data can hold burned-in text: a name or
  a date, mostly in US, SC and some XA and CR images. When `BurnedInAnnotation` is `YES`, or the
  SOP class is a secondary capture, the writer does not write a thumbnail (see [Q15](#q15)). The
  same risk applies to the pixel storage itself (see [Q2](#q2)).

### 7.2 Alternative: the brick format

A reconstructable display set (a CT, MR or PET volume) can store its pixel data as **bricks**:
3D blocks of the volume, one file for each brick. The `_pixels` section then describes a grid of
bricks, and not a list of frames:

```json
"_pixels": {
  "layout": "bricks",
  "volume": [512, 512, 512],
  "brick":  [128, 128, 128],
  "dtype": "int16",
  "codec": "zstd",
  "uri": "../../bricks/<volumeKey>/{level}/{x}_{y}_{z}",
  "levels": [1, 2, 4]
}
```

- The grid and the URI template replace the per-frame `offset` and `length` lists. The brick of a
  voxel is a computation, so the metadata stays small for any volume size.
- `levels` gives a pyramid of lower resolutions. A client can show a full volume at half or
  quarter resolution after a small download, and then load the full resolution. Level 2 adds
  about 1/8 of the size, and level 4 adds about 1/64.
- A client can load only the bricks of a region, for example for a zoomed MPR view.

A brick contains voxels of a sorted, regular volume. So a brick set belongs to a frame set and
its order, not to the series. To keep the "store one time" rule, the brick set has the key
`volumeKey`: a keyed hash of the ordered frame list. Two display sets, also in two views, that
make the same volume share the bricks. A display set that uses only some of the frames of a
volume (for example the training view without the first 20 slices) can use the same bricks with
a slice range. It does not need new bricks (see [Q11](#q11)).

Bricks are the only pixel storage that a new instance can change. A new slice in the middle of a
volume changes the voxels of each brick that holds that slice position, and a new slice at the
end can change the size of the grid. The frame-level files of §7 do not change. Two ways to write
the new volume:

- **A new brick set.** The new volume has a new frame list, so it gets a new `volumeKey`, and the
  writer writes all its bricks. The old bricks do not change, and the display sets that refer to
  them stay valid. The cost is a second copy of the volume until the old brick set is deleted.
- **Write the changed bricks again.** The writer keeps the `volumeKey`, and writes only the bricks
  that the new slice changes. The cost is a pixel file that changes: a CDN or a client can have an
  old copy, and a display set of the old volume reads the new voxels.

This proposal prefers a new brick set, so that all pixel files stay immutable. A volume that
often gets new instances (for example, a slow upload) can get its bricks only after the series is
stable (see [Q11](#q11)).

The brick size controls the number of files. The goal is "not too many and not too few" files:
about 1 to 16 MB for each file, and tens of files for each volume, not hundreds.

| Volume (16-bit) | Brick | Bytes per brick (raw) | Files (full resolution) | Note |
| --- | --- | --- | --- | --- |
| 512 × 512 × 512 (256 MB) | 64³ | 512 KB | 512 | too many, the same count as one file for each frame |
| 512 × 512 × 512 | 128³ | 4 MB | 64 | good |
| 512 × 512 × 512 | 256³ | 32 MB | 8 | good for a full load, slow for a region |
| 512 × 512 × 2 000 (1 GB) | 128³ | 4 MB | 256 | acceptable |
| 512 × 512 × 2 000 | 256 × 256 × 128 | 16 MB | 64 | good |
| 256 × 256 × 30 MR (4 MB) | one brick | 4 MB | 1 | a small volume is one file |
| 512 × 512 × 16 slab | 512 × 512 × 16 | 8 MB | 32 for 512 slices | a "slab brick" (see below) |

The brick size can come from a target size: the encoder selects the brick shape that gives about
4 to 16 MB for each brick, and it keeps the shape close to a cube.

Costs and limits of the brick format:

- **One slice needs many bricks.** A 2D view of one axial slice at full resolution needs all the
  bricks of one z layer: 16 bricks of 4 MB (64 MB) for one 512 KB slice, with 128³ bricks. The
  first image comes later than with frame files, unless the client shows a lower pyramid level
  first. A **slab brick** (the full x and y size, and a small z depth, for example 16 slices) keeps
  the slice access cheap, and it still gives a small number of files. A slab brick is a good
  default for a stack viewer. A cube brick is a good default for MPR and 3D.
- **The compression changes.** The DICOM transfer syntaxes (JPEG-LS, HTJ2K) are 2D codecs. A brick
  uses a general codec (for example zstd), or it stores 2D compressed slices inside the brick. A
  lossless zstd brick is usually larger than HTJ2K lossless, by about 10 to 30 %.
- **The bricks are not DICOM.** A DICOMweb frames request cannot read a brick with no conversion.
  The per-instance frame files must stay for standard clients (see [Q8](#q8)).
- **The volume must be regular.** A display set with uneven spacing, a tilted gantry, or frames of
  different sizes is not a regular grid. Such a display set, and each non-reconstructable display
  set (cine, CR, DX, MG), uses the frame files of the series storage.
- **The bricks are a second copy.** When the series storage of §7 also stays, the volume is stored
  two times. Bricks as the only storage for a volume series are possible. Then each display set of
  that series must use the brick set, also for a stack view.

The recommendation: use the series frame files of §7 as the base storage for all series. Add
bricks, with slab bricks as the default, for reconstructable volumes when the brick size gives the
file counts above. See [Q11](#q11).

## 8. Size estimates

These are rough estimates. They assume about 5 KB of DICOM JSON for each CT or MR instance,
after bulk data is removed, and that gzip compresses repeated JSON by about 10 to 15 times.
Real data varies, mostly because of private tags.

### Metadata

The instance UIDs are now in the instance map, so the display-set document is smaller. Most of
the remaining cost of random UIDs moves to the instance map, one map for each profile.

| Case | Today: series metadata (gzip) | Display set (gzip) | Instance map, one profile (gzip) |
| --- | --- | --- | --- |
| CT axial, 512 single-frame instances, counter UIDs | 200 KB | 2 KB | 0.3 KB |
| CT axial, 512 instances, random UIDs, varying mA and time | 200 KB | 6 KB | 14 KB |
| Same, de-identified profile (replacement UIDs) | — | (shared) | 14 KB |
| Enhanced CT, 1 instance, 500 frames | 50 KB | 3 KB | 0.3 KB |
| MR study, 12 series, 2 000 instances, 25 display sets | 800 KB | 25 KB (all) | 55 KB (all) |
| US cine, 1 instance, 120 frames | 3 KB | 3 KB | 0.2 KB |
| MG, 4 images (4 display sets) | 6 KB | 6 KB | 0.5 KB |

The main costs that remain:

- UIDs that do not follow a pattern: about 60 bytes for each frame, and gzip does not compress
  random digits well. A replacement UID of a de-identified profile never follows a pattern.
- Values that really vary (times, tube current): a few bytes for each frame.
- The pixel offsets of compressed data: about 15 bytes for each frame.

The JSON parse time on the client falls by about the same factor as the raw size.

### Profile and view documents

- Study document: about 1 KB. It does not grow with the number of display sets.
- Series index: about 200 bytes for each series. Series identity: about 300 to 500 bytes for each
  series. A client with full access needs one more request for each series, or the server can
  combine the series identity objects of a study into one object (see [Q12](#q12)).
- Patient Study object: about 100 bytes.
- Display-set index of one view: about 300 bytes for each display set. A study with 25 display
  sets is about 8 KB raw, or 2 KB with gzip.
- A second view: the index (about 8 KB), plus only the display-set documents that differ from
  the documents of the first view. No image data.
- A second profile of a 2 000-instance study: about 60 KB (mostly the replacement UIDs in the
  instance maps). No image data, no display sets, no thumbnails.
- Patient document: about 300 bytes for each study. A patient with 30 studies is about 9 KB raw,
  or about 2 KB with gzip.

### Pixel files

CT, 512 frames of 512 × 512 × 16 bits:

| | Today | Federated |
| --- | --- | --- |
| Uncompressed | 512 files, 256 MB | 4 files of 64 MB |
| JPEG-LS lossless (about 2.5:1) | 512 files, about 100 MB | 2 files |
| Requests for the full volume | 512 | 2 to 4 (or a smaller number of large range requests) |
| Bricks, 128³ (§7.2) | — | 64 files of about 4 MB, plus 8 + 1 files for pyramid levels 2 and 4 |
| Slab bricks, 16 slices (§7.2) | — | 32 files of about 8 MB |
| Cost of a second view | — | 0 bytes of image data, plus the thumbnails of its new display sets |
| Cost of a second profile | — | 0 bytes of image data |

The bytes are the same. The gain is in the number of objects:

- Object storage charges for each PUT and each GET. As an example, for 1 million studies of
  2 000 frames, the number of objects falls from about 2 billion to about 10 million.
- Each upload and each request has a fixed latency. A small number of large requests uses the
  bandwidth better than many small requests.

### Thumbnails

A 512 px JPEG XL thumbnail of a CT or MR slice, at a Butteraugli distance of about 4, is about
10 to 25 KB. A study with 25 display sets is about 250 to 600 KB of thumbnails. The first 2 to
4 KB of each file give a progressive preview of about 64 to 128 px.

A study browser with 25 display sets needs 25 small requests, in parallel. Today it needs a series
metadata request and a frame request for each series before it can draw one thumbnail.

## 9. Updates

A new instance changes the split of its series. The server must then do these steps:

1. Write the frames of the new instance into a new pixel file of the storage of its series. Do not
   change an existing pixel file. Write the frame index of the series again, with the new frame
   paths.
2. When the new instance changes a volume that has bricks, write the bricks of the new volume (see
   [§7.2](#72-alternative-the-brick-format)).
3. For each view that the server maintains, run the split again for that series. Write the
   display-set documents and thumbnails that are new.
4. For each profile, write the instance maps of the new display sets, and the series index and
   series identity of the series.
5. Write each view index again, then the study document of each profile.

The current generation key (`seriesGenerationKey`) and the rules of
[`derived-data-updates.md`](../specs/derived-data-updates.md) apply: the server writes the
new files first, then the index that refers to them. A display-set UID comes from the content,
so a display set that does not change keeps its UID, its document and its thumbnail.

A de-identified profile is made again from its rule file, with the same stable replacement UIDs.
A view that a reader made by hand (for example `read-1`) is not made again by a rule. The server
keeps it as it is, and marks it as older than the data (see [Q7](#q7)).

The patient documents do not change when an instance arrives, except for a new study.

## 10. Reuse

- The split: `groupInstancesBySplitRules`, `createDisplaySetSplitRules` and
  `defaultDisplaySetSplitRules` of `@cornerstonejs/metadata`. Do not make a local copy.
- The naturalize step and the frame view: `naturalizeDataset` and `frameDataset` of dcmjs 1.x.
- The readers of the DICOMweb tree (`FileDicomWebReader`, `createBuildReader`) and the multipart
  writer of `packages/create-dicomweb/lib/`. The new package depends on create-dicomweb. It does
  not copy that code.
- The generation key (`seriesGenerationKey`) for `update`.
- The thumbnail: the `--series-thumbnail` code of `thumbnailMain` and `getRenderedBuffer` of
  `@radicalimaging/cs3d` for the rendering, and the lossy JPEG XL encode of
  `@cornerstonejs/dicom-codec` for the file.
- The de-identification rules and the stable replacement UIDs of `federatedmetadata profile`:
  check whether the anonymize command of `@dcmjs-org/commands` can supply them, before new code is
  written (see [Q2](#q2)).

## 11. Open questions

<a id="q1"></a>**Q1. Patient documents across servers.** Decided: a separate service owns the
patient documents, the study documents and the published display-set documents (see
[§6.9](#69-ownership-of-the-documents)). The original patient and study data is stored in some
place, but the default archive component does not have to include it. `federatedmetadata patient`
stays as a reference implementation for a small deployment.

<a id="q2"></a>**Q2. The tier table and de-identification.** The table of
[§6.1](#61-content-identity-profiles-and-access-methods) is a first draft. Some open points:

- Start from the profiles of PS3.15 Annex E (the Basic Application Level Confidentiality
  Profile and its options)? The profiles already list the identifying attributes, and they
  say which attributes the "Retain Longitudinal Temporal Information" and "Retain Device
  Identity" options keep. Each option is close to one tier or one profile.
- The rule file of `federatedmetadata profile`: the format of `@dcmjs-org/commands` anonymize,
  or a new format?
- The Patient Study module: a separate object, as this proposal does, or a part of the
  study document? `PatientAge` and `PatientWeight` do not identify a patient alone, but they help
  to identify a patient together with other data.
- Free text in the content: `SeriesDescription`, `ProtocolName`, `ImageComments` can hold names or
  sites. Must the writer move them to the series identity when a rule finds a match, or must the
  content keep them?
- Burned-in text in the pixel storage: the content is shared by all profiles, so a profile cannot
  remove burned-in text. Must a series with burned-in text stay out of the shared content, and
  be stored only for the profiles that may see it?
- Is `patientKey` a hash of `IssuerOfPatientID` and `PatientID`, or a free key that the
  publisher of the patient document selects?

<a id="q3"></a>**Q3. References and the display-set UID.** Direction: a reference inside the study
uses a frame path (`<storageKey>/<instance>/<frame>`), and a server-side key mapper converts frame
paths to original UIDs on import and export (see [§6.8](#68-frame-paths-and-the-key-mapper)). A
measurement then does not depend on the display-set UID, so a new split does not break it. Still
open:

- Is the frame path the right "simple number" identifier? An alternative is a numeric series UID
  and SOP instance UID of the content (for example `2.25.<contentKey>.<series>.<instance>`), which
  has the form of a UID, so that existing DICOM code can use it with no change.
- The key mapper API: what does a client send for an export ("this display set, this profile, to
  this destination")? Is an export to an outside system allowed with the `original` profile only?
- The display-set UID: it now matters less. Is a UID from the content (shared between views, but
  new when an instance arrives) still the right choice?

<a id="q4"></a>**Q4. The group rules ([§5](#5-attribute-groups)).** Decided: the Legacy Converted
Enhanced mapping applies to all SOP classes, first. Then the general modules, from the most
general to the more specific. Then the modules of the IOD, for the attributes that remain. Still
open:

- The exact list and order of the general modules. C.7 and C.12 are the first candidates, but some
  C.7 modules are used by few IODs.
- Is `Unassigned` enough for the attributes that no module includes, or must the private elements
  with no creator have their own group?
- Does a new edition of the standard that moves an attribute change the group? The
  `_meta.standard` value tells a reader which table the writer used.

<a id="q5"></a>**Q5. Lossy limits of the encoder.** Must the encoder always be lossless? An
option could accept a linear position with a small error (for example, 0.001 mm) to get a much
smaller document for a series with jitter in the slice positions.

<a id="q6"></a>**Q6. The location of the reader.** Must `valueAt` and `frameAt` go into dcmjs
1.x, next to `frameDataset`? Or into `@cornerstonejs/metadata`, next to the split? The format is
a dcmjs format with an extension, so dcmjs is the first choice.

<a id="q7"></a>**Q7. Views and new data.** A view made by a rule set can be made again when new
data arrives. A view that a reader made can not. Must a hand-made view stay as it is, with a mark
"older than the data"? Must the client check the rule version in the view list against its own
rule version, and split again when the versions differ?

<a id="q8"></a>**Q8. Two copies of the data.** The proposal keeps the per-instance DICOMweb files
and adds the series pixel storage, so the pixel data is stored two times. The per-instance files
also hold all the identity, under the original UIDs. Do we need an option to write the federated
files only, and to make the standard frame requests of the `original` profile from the pixel
storage (a server-side map from `instances/<sop>/frames/<n>` to a file and a byte range, through
the instance maps)?

<a id="q9"></a>**Q9. Chunk size and the order of the frames.** Is 64 MB a good default for the
pixel files? The series storage uses the instance order. Is that order good enough for the most
common display sets, or must the storage use the order of the `default` view, so that the most
common display set is one contiguous range? A series that gets its instances one at a time gets
many small files, because a pixel file never changes. Must a later step combine them into a new
storage set, and how does that step move the frame paths of the old storage key to the new one?

<a id="q10"></a>**Q10. Sequences that vary.** A value inside a group can vary. Must
a full sequence (for example, a `ReferencedImageSequence` that is different in each frame) use
`_values` of items, or must the encoder look inside the items? A reference to another instance is
instance identity, so it goes into the instance map, and not into the display set.

<a id="q11"></a>**Q11. Bricks.** Sub-questions:

- Bricks as an addition to the series storage (a second copy), or as the only storage of a
  volume series?
- Slab bricks or cube bricks as the default, or both, with the cube bricks only for MPR and 3D?
- The brick codec: zstd for the full brick, or 2D HTJ2K slices inside the brick, so that the
  decoders of Cornerstone3D apply?
- Is a pyramid of lower resolutions part of the first version?
- Is there an existing brick layout to follow (for example the chunks of OME-Zarr, or the
  precomputed format of Neuroglancer), so that other tools can read the bricks?
- A new instance that changes a volume: write a new brick set (immutable files, a second copy for
  some time), or write the changed bricks again (one copy, but a file that changes)? When does the
  writer delete an old brick set? Must the writer wait until a series is stable (for example, no
  new instance for some minutes) before it makes bricks?

<a id="q12"></a>**Q12. One series identity object for each series, or one for the study?** One
object for each series gives fine access control, for example to hide the institution of one
outside series. One object for the study gives one request. Must the series identity objects
stay separate, with an optional combined object?

<a id="q13"></a>**Q13. The secret and the paths.** The opaque keys need a secret of the
deployment.

- Who holds the secret, and what happens to the keys when the secret changes? A new secret moves
  all the content to new paths.
- Must the `original` profile also be served at `studies/<studyUID>/federated/`, next to the
  DICOMweb files? That path shows the original study UID, which is acceptable for a clinical
  access method only.
- Is an HMAC of the UID enough, or must the content key be random, with the map from study to
  content key kept only in the profiles?

<a id="q14"></a>**Q14. A separate step, or a step of the store.** As a separate command,
`federatedmetadata` reads the series metadata and the frame files again after create-dicomweb
wrote them. For a large archive, that is a second pass over all the data. Two options:

- (a) Keep the separate command for the preliminary format. Later, let create-dicomweb and the
  webserver call the package when the data arrives.
- (b) Later, also let `federatedmetadata` read Part 10 files directly, for an archive that needs
  the federated files only, and no per-instance DICOMweb files (see [Q8](#q8)).

At what version of the format does the package become a dependency of create-dicomweb?

<a id="q15"></a>**Q15. Thumbnails.** Sub-questions:

- Is a Butteraugli distance of about 4 at 512 px the correct balance? A test on a set of CT, MR,
  CR and US images can select the value.
- Non-image display sets: a fixed icon for each type (SR, SEG, PDF), a rendered first page for a
  PDF, or no thumbnail?
- Burned-in text: write no thumbnail, as this proposal does, or trust `BurnedInAnnotation`, which
  is often missing? Or put the thumbnail of such a display set into the profiles?

<a id="q16"></a>**Q16. Views for each profile.** Views are content, and all profiles can use all
views. Must a profile be able to limit the views (for example, the `teaching` profile shows only
the `final` view)? Must a profile be able to hide a display set, for example a series with
burned-in text?
