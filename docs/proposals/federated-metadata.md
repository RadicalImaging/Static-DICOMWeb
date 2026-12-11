# Proposal: federated display-set metadata (`federatedmetadata`)

Status: proposal, for discussion. A first version of the metadata part is in
`packages/federated-metadata`. The draft specification is
[`docs/specs/federated-metadata.md`](../specs/federated-metadata.md), and the implementation
requirements are in [`docs/implementation/federated-metadata.md`](../implementation/federated-metadata.md).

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
  identity, no study identity, no series identity and no original UIDs. Content uses simple
  increasing numbers for the study, the series and the instances. Content is stored one time.
- **Identity** is everything that links the content to a person, a place, a date or an original
  DICOM object. Identity is in **identity profiles**. A study can have more than one profile, for
  example the original identity, a de-identified version for a research site, and a teaching-file
  version. All the profiles of a study refer to the same content.

The documents, from the most identifying to the least identifying:

| Document | Part | Holds | Does not hold |
| --- | --- | --- | --- |
| Patient | profile | the patient module, and a list of the studies of that patient; also as a FHIR `Patient` resource | study identity, content |
| Study | profile | the study identity (`StudyInstanceUID`, `AccessionNumber`, `StudyDate`, ...), and a link to the content | patient identity |
| Series index | profile | the `SeriesInstanceUID` and the storage key of each series | patient identity |
| Series identity | profile | the identifying attributes of one series (`InstitutionName`, `StationName`, ...) | patient identity, study identity |
| Instance map | profile | for each frame of one display set: `SOPInstanceUID`, `InstanceNumber`, `SeriesInstanceUID`, the frame number in the source instance | patient identity, study identity |
| UID index | local system | the map from the content UIDs to the UIDs of the original data, for local and remote series; not exposed by default | patient identity |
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
- **Each image display set has one JPEG XL thumbnail**, at a direct path. A non-image display
  set uses a fixed icon for its type.

## 2. The module and the command

The work goes into two new packages:

- **`@dcmjs-org/federated`**, a public library in the dcmjs-org organization. It holds the
  public reader (`valueAt`, `frameAt`) and the public writer of the format. The writer takes
  the output stream of the dcmjs naturalize step directly. The format cannot go into dcmjs
  core until the DICOM Standards Committee accepts it, but a public reader and writer let other
  tools use the format now (see [Q6](#q6)).
- **`@radicalimaging/federated-metadata`** (`packages/federated-metadata`), with the command
  `federatedmetadata`. It uses `@dcmjs-org/federated`, and adds the split, the pixel storage,
  the thumbnails and the profiles.

Separate packages let us publish the format as a preliminary format:

- The packages start at version `0.x`. A change to the format is a minor release of the
  packages. The change does not need a release of create-dicomweb or of the webserver.
- The documents give `"_meta": { "version": "0.1" }`. A reader rejects a version that it does not
  know. When the format is stable, the version becomes `1`.
- create-dicomweb does not change. A deployment that does not use the format sees no change.

`federatedmetadata` reads an existing DICOMweb tree, as create-dicomweb writes it (the series
metadata and the frame files). It writes the federated files into **a separate root**
(`--output`), not into the DICOMweb tree. So a deployment can upload the DICOMweb tree, the
federated root, or both (see [Q8](#q8)). A standard DICOMweb client continues to work.

```text
federatedmetadata create  [studyUID...] --dicomdir ~/dicomweb --output ~/federated [--split-rules rules.json] [--pixel-chunk-size 64M] [--no-patient]
federatedmetadata update  [studyUID...] --dicomdir ~/dicomweb --output ~/federated [--no-patient]
federatedmetadata profile <studyUID> --output ~/federated --profile research-a --deidentify research-a.json
federatedmetadata patient --output ~/federated --profile original [--from-instances | --file patients.json]
```

The writer runs on the full data of a series at one time. Only one writer runs on an output root
at one time (see [Q13](#q13)).

- `create` writes the content of the given studies, or of all the studies in the tree, again.
  It also writes the `original` profile and the `default` display-set index.
- `create` and `update` also write the patient documents of the `original` profile, from the
  patient attributes of the stored instances (see [§6.5](#65-patient-documents)). This is the
  default. `--no-patient` skips the patient documents, for example when a separate service owns
  them (see [§6.9](#69-ownership-of-the-documents)).
- `update` writes only what changed since the last run. It compares the generation key of each
  series (`seriesGenerationKey`) with the key that the last run recorded (see [§9](#9-updates)).
  A cron job or a notification of the webserver can run `update`.
- More views than `default` are outside the initial scope. References of a separate service
  define the views, not local references (see [Q16](#q16)). So the first version has no `view`
  command.
- `profile` writes a de-identified profile of a study (see [§6.2](#62-identity-profiles)). It
  writes no content.
- `--split-rules <file>` gives a JSON rule set in the `@cornerstonejs/metadata` format. When you
  do not give the option, the command uses `defaultDisplaySetSplitRules`. A config-point setting
  can also give the rule set.
- `--pixel-chunk-size` gives the maximum size of one pixel file (see [§7](#7-image-storage)).
- `patient` writes the patient documents of one profile. It is a separate command, because a
  patient document is a statement about identity, not about the data (see
  [§6.5](#65-patient-documents)). `--from-instances` uses the patient attributes of the stored
  instances. `--file` uses a list that a teaching-file tool or an anonymization tool gives. Use it
  for a profile other than `original`, or to write the patient documents again with no change to
  the content.

For now, `federatedmetadata` stays a separate command (see [Q14](#q14)). When the format is
stable, create-dicomweb and the webserver can call the package directly, so that the federated
files are written when the data arrives.

## 3. File layout

```text
content/<study>/                                       content: no identity, no original UIDs
    views/default/index.json.gz                         display-set index (the default split)
    displaysets/<displaySetUID>/metadata.json.gz        display-set document
    displaysets/<displaySetUID>/bulk/<keyword>.json.gz  a large sequence of the display set (§4.5)
    displaysets/<displaySetUID>/thumbnail.jxl           one thumbnail (image display sets only)
    pixels/<series>/0.mht  1.mht ...                    pixel storage of one series
    pixels/<series>/index.json.gz                       frame index: frame path -> file, offset, length
    pixels/<series>/brick/manifest.json                 brick store of a volume series (§7.2)
    pixels/<series>/brick/<level>/...                   bricks

identity/<profileId>/                                   one identity profile
    patients/<patientKey>/index.json.gz                 patient document (naturalized, with the study list)
    patients/<patientKey>/patient.fhir.json.gz          the same patient as a FHIR Patient resource
    studies/<studyUID>/index.json.gz                    study document: study identity, link to content
    studies/<studyUID>/patient-study.json.gz            Patient Study object (age, weight, size, comments)
    studies/<studyUID>/series/index.json.gz             series index: SeriesInstanceUID -> series number
    studies/<studyUID>/series/identity/<n>.json.gz      series identity, shared by identical series
    studies/<studyUID>/instances/<displaySetUID>.json.gz   instance map of one display set

local/                                                  local system only; not exposed by default
    studies.json.gz                                     original StudyInstanceUID -> study number
    studies/<study>/uid-index.json.gz                   UID index: numbers and content UIDs -> original UIDs
```

- `<study>` and `<series>` are simple increasing numbers, not hashes (see [Q13](#q13)). The local
  system gives the next study number to each new study, and the next series number in the study
  to each new series, in the order of arrival. It never uses a number again. The numbers are
  references into the indexes of `local/`, which is the private store of the original values.
  A number alone identifies nothing.
- `<studyUID>` and `<seriesUID>` in a profile are the UIDs **of that profile**. In the `original`
  profile they are the original UIDs. In a de-identified profile they are the replacement UIDs.
- Each profile is under one prefix, `identity/<profileId>/`. One access rule for the path prefix
  (for example a CloudFront behavior or a bucket policy) can allow or block a full profile.
- `patientKey` is a keyed hash of `IssuerOfPatientID` and `PatientID`, with a salt of the
  deployment. A person who has the patient ID cannot compute the key without the salt.

### The display-set UID

The display-set UID is `2.25.` followed by a number made from a hash of the content of the display
set: the content study UID, the ordered list of the frame paths of its frames, and the attributes
that the rule adds. The frame paths are the same in two studies with the same structure, so the
content study UID makes the UID different for each study. The content study UID and the frame
paths are local numbers, so the hash does not link the content back to the original objects.
Then:

- a second run on the same data gives the same UID;
- two views that make the same display set get the same UID, and share the document;
- a bookmark, a measurement or a hanging protocol that refers to the display set continues to
  work while the display set does not change.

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
| Runs | Run-length encoding: `[count, value]` for each run of equal plain values. | `{ "_runs": [[150, "101200"], [150, "101200.00"]] }` |
| Lookup by a grouping index | `_values[group]` for the group of the frame in the grouping index `_by` of the display set (`_indexes`). Each table value is one of these forms, read with the rank of the frame in its group. A grouping index is only a grouping, with 0-based groups. The first index is `instance`. Added after the WSI benchmark: all the levels of a slide are one display set, and a level value must not repeat for each tile. | `{ "_by": "instance", "_values": [215040, { "_linear": { "start": 1, "step": 256, "period": 840 } }] }` |
| Array of the forms above | One form for each component of a multi-valued attribute. | `[-180, -180, { "_linear": { "start": -120.5, "step": -1.25 } }]` |
| Array of values | The full list, one value for each frame. | `{ "_values": [212, 215, 219] }` |
| Reference | The value is in a different group of the same document (see [§5](#5-attribute-groups)). | `{ "_ref": "GeneralImage" }` |
| Absent | The frame does not have the attribute. The reader gives back no attribute. An empty attribute stays `null`. | `{ "_absent": true }` |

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
values. This rule holds also for the positions and the other geometry. A lossy option (for
example, a linear position with a small error) is a possible future idea, but nothing in this
proposal uses it. Decimal strings (`DS`) need care. A linear form is accepted only when each computed
value gives the original text, at the precision of the original text. Else the encoder uses
`_values`. A round-trip test (encode, then expand, then compare) is the main test of the
encoder.

### 4.4 How a reader expands a value

The client code is small:

```js
function valueAt(v, i, indexes) {
  if (Array.isArray(v)) return v.map(c => valueAt(c, i, indexes));  // per component
  if (v === null || typeof v !== "object" || !hasUnderscoreKey(v)) return v; // plain value
  if (v._absent) return undefined;
  if (v._except && i in v._except) return v._except[i];
  if (v._by) {                                                      // lookup by group
    const [group, rank] = groupAndRank(indexes[v._by], i);          // rank: position in the group
    return valueAt(v._values[group], rank, indexes);
  }
  if (v._values) return v._values[i];
  if (v._runs) {                                                    // [count, value] runs
    let start = 0;
    for (const [count, value] of v._runs) {
      if (i < start + count) return value;
      start += count;
    }
  }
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
`frameDataset()` of dcmjs (see [§5](#5-attribute-groups)). `frameAt` follows a `_ref` value to
the group that it names. These functions go into the public library `@dcmjs-org/federated`, so
that OHIF, the server and other tools all use one copy (see [§2](#2-the-module-and-the-command)).

### 4.5 Sequences

A sequence can vary over the frames, as a value can. The encoder uses the size of the encoded
sequence to select one of two forms:

- **A small sequence is inline.** When the items are the same in all frames, the sequence is a
  plain naturalized sequence. When the items vary, the encoder applies the forms of §4.2 to each
  attribute in the items, if all the items have the same shape. Else it uses `_values` with one
  list of items for each frame.
- **A large sequence is bulk data.** The sequence value is a link to a separate JSON file, with
  one entry for each frame or for each instance. The client gets the file only when it needs the
  sequence.

  ```json
  "ReferencedImageSequence": { "BulkDataURI": "bulk/ReferencedImageSequence.json.gz", "_per": "frame" }
  ```

  The bulk file uses the same value encoding. A size limit of the encoded sequence (for example
  4 KB for each display set) selects the form. Tests on real data set the limit.

A sequence item can refer to a different instance, for example in `ReferencedImageSequence` or
`SourceImageSequence`. The display set must not depend on a separate instance map for these
references. So the writer changes each reference inside the study to the content UID and the
frame number (see [§6.8](#68-frame-paths-content-uids-and-the-uid-index)). The reference then holds no
original identity, and it stays in the display set.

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

**The location of an attribute never changes.** A reader must always know where to find an
attribute, with no lookup. So the group table only grows:

- When an attribute has a group in one version of the table, it keeps that group in all later
  versions, also when a new edition of the standard moves the attribute to a different module.
- An attribute that a later edition adds to a module (for example an attribute that was in
  `Unassigned`) gets its new group. The old location also stays.
- When an attribute has two locations, the writer writes the value in one location, and a
  reference in the other location: `{ "_ref": "GeneralImage" }`. The writer can also write the
  value in both locations. A copy of a value is better than a location that changes.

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
| Patient identity | patient document | `PatientName`, `PatientID`, `IssuerOfPatientID`, `OtherPatientIDsSequence`, `PatientBirthDate`, `PatientSex`, `PatientAddress`, `EthnicGroup` |
| Patient Study | `patient-study.json.gz` | `PatientAge`, `PatientWeight`, `PatientSize`, `PatientComments` |
| Study identity | study document | `StudyInstanceUID`, `AccessionNumber`, `IssuerOfAccessionNumberSequence`, `StudyID`, `StudyDate`, `StudyTime`, `StudyDescription`, `ReferringPhysicianName` |
| Series identity | series index, series identity | `SeriesInstanceUID`, `InstitutionName`, `InstitutionAddress`, `InstitutionalDepartmentName`, `StationName`, `DeviceSerialNumber`, `OperatorsName`, `PerformingPhysicianName`, `SeriesDate`, `AcquisitionDate` |
| Instance identity | instance map | `SOPInstanceUID`, `InstanceNumber`, the frame number in the source instance, the `SeriesInstanceUID` of each frame, `ContentDate`, `AcquisitionDateTime`, references to objects outside the study |
| Content | view index, display set, pixels, thumbnail | everything else: geometry, pixel description, acquisition parameters, `Modality`, `SeriesNumber`, `SeriesDescription`, times of day |

The rules:

- The study document holds study identity, and no patient identity.
- The content holds no patient identity, no study identity, no series identity and no instance
  identity. The content paths use local numbers, so the paths also identify nothing. A reference
  to an instance inside the study uses a content UID, so it is content (see
  [§4.5](#45-sequences)).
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

The Patient Study object is always a separate object. Its values are about the patient **at the
time of the study**: the age, the weight, the size, and the comments. So they are study data, not
patient identity. `PatientWeight` and `PatientSize` are also needed for PET SUV, and an anonymized
profile often must keep them. PS3.3 puts `PatientComments` in the Patient module, but this format
puts it in the Patient Study object, because the comments are about the patient at the time of
the study.

Series-level identity (for example `InstitutionName`, or free text in `SeriesDescription`) and
burned-in text in the pixel data are out of scope for this format. The format assumes one of two
cases: an external de-identifier ran before `federatedmetadata`, or the series-level identity is
acceptable for each access method that can read the content. A later version can manage this data
(see [Q2](#q2)).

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

All the profiles of a study refer to the same `content/<study>/`. A new profile writes only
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
    "content": "../../../../content/17/",
    "series": "series/index.json.gz",
    "instances": "instances/",
    "patientStudy": "patient-study.json.gz",
    "patient": "../../patients/<patientKey>/index.json.gz"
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
  "_links": { "content": "../../../../content/17/", "series": "series/index.json.gz",
              "instances": "instances/", "patientStudy": "patient-study.json.gz" }
}
```

The Patient Study object (`patient-study.json.gz`):

```json
{ "PatientStudy": { "PatientAge": "054Y", "PatientWeight": 72.5, "PatientSize": 1.68,
                    "PatientComments": "Post-op, day 3" } }
```

The series index of a profile lists the acquired series, with the UIDs of that profile. It links
each series to its series number in the content, and to its series identity object:

```json
[
  {
    "SeriesInstanceUID": "1.2.840.113619.2.55.3.4.1",
    "SeriesNumber": 1,
    "Modality": "CT",
    "NumberOfSeriesRelatedInstances": 242,
    "series": 1,
    "identity": "identity/1.json.gz"
  },
  {
    "SeriesInstanceUID": "1.2.840.113619.2.55.3.4.99",
    "SeriesNumber": 99,
    "Modality": "SR",
    "NumberOfSeriesRelatedInstances": 1,
    "series": 2,
    "identity": "identity/1.json.gz"
  }
]
```

Each series has its own series identity, because two series can have different identity. But
series often have the same identity (the same institution, station and operator). The writer
writes one object for each different identity, and the series index links each series to the
object that has its values. In the example, the CT and the SR share `identity/1.json.gz`. A series
with a different identity gets the next object, `identity/2.json.gz`. The `SeriesInstanceUID` is
in the series index, not in the shared object.

A series identity object (`series/identity/1.json.gz`):

```json
{
  "GeneralSeries": {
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
all profiles can use them.

The first version writes only the `default` view: the display-set index of the default split.
More views are outside the initial scope. When they come, references of a separate service define
them, not local references (see [Q16](#q16)). The examples show the idea:

| View | Made by |
| --- | --- |
| `default` | the default rule set of `@cornerstonejs/metadata` |
| `mpr` | a rule set that keeps only reconstructable volumes |
| `read-1`, `read-2` | two readers of a double read, each with their own selection or rule set |
| `training`, `final` | a training read and the final read of the same study |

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

A non-image display set (SR, SEG, PDF) has no `thumbnail` link. The client shows a fixed icon for
its type (see [§7.1](#71-display-set-thumbnail)).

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
- By default, `create` and `update` write the patient documents of the `original` profile from
  the patient attributes of the received instances. A deployment where a separate service owns
  the patient documents gives `--no-patient` (see [§6.9](#69-ownership-of-the-documents)).

#### The FHIR form

Each patient document is also written as a FHIR `Patient` resource, in the latest published FHIR
release (R5, 5.0.0, at the time of writing), next to the naturalized form. DICOMweb has no query
at the patient level, so the FHIR form gives clients a standard patient resource. The study
document gets no FHIR form in this change.

```json
{
  "resourceType": "Patient",
  "id": "9f3c1a...",
  "meta": { "source": "federatedmetadata/0.1#original" },
  "identifier": [
    { "system": "urn:oid:1.2.840.99999.1", "value": "MRN-12345",
      "assigner": { "display": "HOSPITAL-A" } }
  ],
  "name": [ { "text": "Jane Doe", "family": "Doe", "given": ["Jane"] } ],
  "gender": "female",
  "birthDate": "1970-04-12"
}
```

The core attributes of the DICOM Patient module map directly to FHIR:

| DICOM | FHIR `Patient` |
| --- | --- |
| `PatientID`, `IssuerOfPatientID` (and its `UniversalEntityID`) | `identifier.value`, `identifier.system` (`urn:oid:...`) or `identifier.assigner` |
| `OtherPatientIDsSequence` | more `identifier` entries |
| `PatientName` (Alphabetic) | `name.family`, `name.given`, `name.prefix`, `name.suffix`, `name.text` |
| `PatientBirthDate` (`YYYYMMDD`) | `birthDate` (`YYYY-MM-DD`) |
| `PatientBirthTime` | the standard `patient-birthTime` extension on `birthDate` |
| `PatientSex` `M` / `F` / `O` / empty | `gender` `male` / `female` / `other` / `unknown` |
| `PatientAddress`, `PatientTelephoneNumbers` | `address.text`, `telecom` |

So a FHIR resource works for the identity of the patient. Some data needs more care:

- The Ideographic and Phonetic parts of `PatientName`. Each part is a separate `name` entry. The
  standard `use` codes of FHIR (`official`, `usual`, `old`, ...) have no code for these parts, so
  each entry also gets the standard `iso21090-EN-representation` extension, with the code `ABC`
  (alphabetic), `IDE` (ideographic) or `SYL` (phonetic).
- `EthnicGroup`. FHIR has no core element, so a local extension holds it.
- The study list (`_studies`). A FHIR `Patient` does not list its studies. A FHIR client finds the
  studies from `ImagingStudy.subject`. The naturalized form keeps `_studies`.
- The Patient Study object (`PatientAge`, `PatientWeight`, `PatientSize`, `PatientComments`).
  These values are about the patient at the time of one study, so they are not in `Patient`. They
  stay in `patient-study.json.gz`. A FHIR form of them is an `Observation` for each study.

When two studies have different patient attributes for the same `patientKey` (for example after a
name change), the newest study wins: the study with the latest `StudyDate` and `StudyTime`. The
patient documents that `federatedmetadata` writes are a local first version. Later, an external
system will give reliable patient attributes, and the local version gives input to that external
system.

The `id` of the resource is the `patientKey`. A FHIR `id` has a limit of 64 characters
(`[A-Za-z0-9\-.]`), so the hash of the `patientKey` must fit in that limit. A server that serves
the file sets the content type `application/fhir+json; fhirVersion=5.0`.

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
    "files": ["../../pixels/1/0.mht", "../../pixels/1/1.mht"],
    "file":   { "_values": [0, 0, 0, "...", 1, 1] },
    "offset": { "_values": [411342, 616753, 820931, "..."] },
    "length": { "_values": [205411, 204178, 203990, "..."] }
  }
}
```

The document has no `StudyInstanceUID`, no `SeriesInstanceUID`, no `SOPInstanceUID`, no
`InstanceNumber`, no dates and no series identity. `AcquisitionTime` is a time of day, and it has
no meaning without the date of the study document. The pixel paths use the study and series numbers.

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

A client needs the instance map only to show the UIDs of a profile, or to get a frame with a
standard DICOMweb request as a fallback. A client with no instance map can show, measure and
segment all the images, because a reference inside the study uses a frame path or a content UID
(see [§6.8](#68-frame-paths-content-uids-and-the-uid-index)).

### 6.8 Frame paths, content UIDs and the UID index

A reference from one object of a study to a frame of the same study (a measurement, a
segmentation, a key image, a display set, a sequence item) does not use an original
`SOPInstanceUID`. It uses simple increasing numbers. Each number is a reference into the indexes
of the private store of the original values (`local/`).

#### Frame paths

A **frame path** gives a frame of the study:

```text
<series>/<instance>/<frame>          for example   1/3/1
```

- `series` is the series number in the study (see [§3](#3-file-layout)).
- `instance` is the 1-based number of the instance in the series, in the storage order of
  [§7](#7-image-storage). It never changes when an instance is added, because new instances go at
  the end.
- `frame` is the 1-based frame number in the instance.

A frame path holds no identity, and it is the same in all profiles and all views. A display set
gives the frame path of each frame compactly, because the numbers are usually linear:

```json
"_frames": { "series": 1, "instance": { "_linear": { "start": 3, "step": 1 } }, "frame": 1 }
```

The pixel storage of each series has a frame index (`pixels/<series>/index.json.gz`). The frame
index gives the file, the offset and the length of each frame path. So a frame path resolves to
bytes without a display set, and a reference stays valid when a view splits the series in a
different way.

#### Content UIDs

A **content UID** is the same numbers in the form of a standard DICOM UID, so that existing DICOM
code can use it with no change:

```text
study:     <root>.<study>
series:    <root>.<study>.<series>
instance:  <root>.<study>.<series>.<instance>

for example, with the root 2.25.70412...9931 of system 2
study 17                          2.25.70412...9931.17
CT, series 1 (remote, on system 1)   2.25.70412...9931.17.1      instance 3:  2.25.70412...9931.17.1.3
SEG X, series 2 (local)              2.25.70412...9931.17.2
SEG Y, series 3 (remote, on system 3) 2.25.70412...9931.17.3
```

- `<root>` is the UID root of the local system: a registered root of the organization, or
  `2.25.` and a UUID that the system makes one time at setup.
- The numbering is by instance. A reference to a frame uses the instance UID and the frame
  number, as a standard DICOM frame reference does.
- The local system numbers each series that it serves for the study, local or remote, in the order
  in which it first sees the series.

A `2.25` root has up to 43 characters. Then `.<study>.<series>.<instance>` has 21 characters or
fewer, for the limit of 64: for example up to 9 digits for the study, 4 for the series and 5 for
the instance. A registered root is shorter, and leaves more digits.

The series of one study can be on different systems, and each viewer can see a different subset
of them:

| Series | Stored on | Viewer A sees | Viewer B sees | Viewer C sees |
| --- | --- | --- | --- | --- |
| CT, as received | system 1 | yes | yes | yes |
| SEG from segmentation system X | system 2 | yes | yes | no |
| SEG from segmentation system Y | system 3 | no | yes | yes |

Each system has its own root, so the content UIDs of different systems never collide. A system
gives its own content UIDs to the series that it serves, and these UIDs do not depend on the
subset that a viewer sees. A different system gives different content UIDs to the same series.
A reference between two systems goes through the original UIDs, with the UID index of each system.
No federation-wide number or secret is necessary.

#### The UID index

The private store of the original values is in `local/`:

- `local/studies.json.gz` maps each original `StudyInstanceUID` to its study number, and holds the
  next study number.
- `local/studies/<study>/uid-index.json.gz`, the **UID index** of one study, maps each series
  number and each instance number to the original UIDs, for the local series and for the remote
  series.

```json
{
  "_meta": { "format": "federated-uid-index", "version": "0.1", "root": "2.25.70412...9931" },
  "study": 17,
  "StudyInstanceUID": "1.2.840.113619.2.55.3.1234",
  "series": [
    { "series": 1, "SeriesInstanceUID": "1.2.840.113619.2.55.3.1234.5",
      "source": { "remote": "https://system-1.example.org/dicomweb" },
      "SOPInstanceUID": { "_values": ["1.2.840.113619.2.55.3.1234.5.1", "1.2.840.113619.2.55.3.1234.5.2", "..."] } },
    { "series": 2, "SeriesInstanceUID": "2.25.3398...",
      "source": { "local": "pixels/2/" },
      "SOPInstanceUID": { "_template": "2.25.3398...1.{}", "_linear": { "start": 1, "step": 1 } } }
  ]
}
```

- The UID index uses the value encoding of [§4](#4-the-value-encoding), indexed by the instance
  number, so a series of original UIDs that follow a pattern stays small.
- Private processes of the local system use the UID index. A process can map the content UIDs to
  a different set of UIDs, or get the original UIDs back.
- The UID index is not exposed by default. A deployment can expose the UID index to a selected
  access method.
- The content UIDs are the same in each profile of one system. They hold no identity, but a person
  who can read two profiles can join the profiles with them. The shared content paths already
  permit this join.

#### Export, and the key mapper

The API of the key mapper is not defined yet (see [Q3](#q3)). For now, an export sends the raw
files: the content and the profile documents, as they are stored.

Later, an export sends the raw files **and** a mapping file for the request. The mapping file has
the same format as the UID index, but it maps the numbers to the UIDs that the request asks for:
the original UIDs, the UIDs of a profile, or the UIDs for one destination. The same mapping can
convert an imported object (a SEG, an RTSTRUCT or an SR) from its UIDs to frame paths. This part
is not worked out yet.

So a client does not need the original UIDs to make or show a reference. A client that cannot
read any profile (for example the AI pipeline) can still make a segmentation with content UIDs,
and a later export can give it the UIDs of the correct profile.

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
[§2](#2-the-module-and-the-command) for all the documents. `create` and `update` write the patient
documents of the `original` profile by default. A deployment with a separate service gives
`--no-patient`, so that the archive does not write a second, different patient document.

## 7. Image storage

The pixel storage belongs to the acquired series. It does not belong to a display set, a view or
a profile. Each frame is stored one time, and each display set that shows the frame refers to it.

- The frames of one series go into a small number of files of about 64 MB each, in
  `content/<study>/pixels/<series>/`. At the first write, the order is the order of the
  instances in the series (`InstanceNumber`, then the frame number). The 64 MB size and the store
  order are the starting values. Tests on real data will select the final values (see
  [Q9](#q9)).
- **A frame-level pixel file never changes after it is written.** An instance that arrives later
  goes into a new file of the same series storage. The writer does not append to an existing file,
  and it does not write an existing file again. The new instance gets the next number, so the
  number of each instance in the storage (the `instance` of a frame path,
  [§6.8](#68-frame-paths-content-uids-and-the-uid-index)) never changes.
- Only the frame index (`pixels/<series>/index.json.gz`) is written again, to add the new frame
  paths. A CDN or a client can cache each pixel file with no limit of time.
- A series that gets one instance at a time (for example, a slow upload) can get many small files.
  A later step can combine them into a new set of files, but it does not change the old files
  (see [Q9](#q9)).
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
content/<study>/displaysets/<displaySetUID>/thumbnail.jxl    image/jxl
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
  instance uses its middle frame.
- **Non-image display sets.** A non-image display set (SR, SEG, PDF) has no thumbnail file. The
  client shows a fixed icon for the type. The writer does not store an icon for each display set.
- **Window.** The thumbnail uses the window of the middle frame (`FrameVOILUTSequence`), else a
  window from the pixel values. The rendered image is 8-bit.
- **Shared with the display set.** Two views that share a display set also share its thumbnail.
  A new view writes thumbnails only for its new display sets. A new profile writes no thumbnails.
- **Burned-in text.** The thumbnail is content, and it can show burned-in text, as the pixel
  storage can. This format does not manage burned-in text (see
  [§6.1](#61-content-identity-profiles-and-access-methods)), so the writer writes a thumbnail for
  each image display set.

### 7.2 The brick format

A volume series (a CT, MR or PET volume on a regular grid) also gets its pixel data as
**bricks**: 3D blocks of the volume, with a pyramid of lower resolutions. The brick format is the
brick store of create-dicomweb PR #130 (`createdicomweb alternates --brick`), which was tested with
Cornerstone3D. This proposal uses that store, and does not define a second brick format:

- **Codec.** Each brick is one JPEG-LS codestream (or HTJ2K, with `--brick-codec`), packed as a
  2D image. The row order (`z-minor`, or `plane-major` for thick slices) suits the JPEG-LS
  predictor. The decoders of Cornerstone3D apply with no new codec.
- **Levels.** Each level reduces an axis by the voxel spacing, not by one fixed factor, and uses a
  box average. Isotropic data gets the levels `d1`, `d2`, `d4`. Thick-slice data reduces the
  in-plane axes first (for example `d8_8_2`).
- **Layout.** `brick/{level}/{t###}/{k###}/y{ky}x{kx}.jls`. The `{t###}` part is only for a series
  with a time axis. A brick has its true extent, with no padding. A small level is one brick.
- **Manifest.** `brick/manifest.json` gives the axes, the size of each level, the factors, the
  brick size, the order, the spacing and the transfer syntax. The writer writes it last, so the
  manifest marks a complete store.
- **Eligibility.** The writer skips a series that is color, single-frame, has fewer than 16
  slices, has all frames at one position, or is not on a regular grid (uneven spacing, a tilted
  gantry, frames that are not coplanar). Such a series uses only the frame files of §7.

In the federated layout, the brick store of a series is at `content/<study>/pixels/<series>/brick/`.
A display set of the volume refers to the manifest, and gives its slice range in the volume:

```json
"_bricks": { "manifest": "../../pixels/1/brick/manifest.json", "slices": [0, 240] }
```

A display set that uses only some of the slices (for example a view without the first 20 slices)
uses the same bricks with a different slice range. It does not need new bricks.

**Writes.** The writer runs on the full data of a series at one time. So it writes the bricks of
the series at write time, from the full series, with no special logic to write changed bricks
again. When a series changes, the next write makes the brick store of the series again, and
writes the manifest last.

**Bricks and frame files.** For now, the bricks are in addition to the frame files of §7, and
clients can still get each frame. Later, bricks can become the only storage for volume data. Then
each display set of a volume series must use the bricks, also for a stack view.

Costs of the brick format:

- **One slice needs many bricks.** A 2D view of one slice at full resolution needs all the bricks
  of one z layer. The client shows a lower level first, or it uses the frame files.
- **The bricks are not DICOM.** A DICOMweb frames request cannot read a brick with no conversion.
  While bricks are in addition to the frame files, standard clients use the frame files.
- **The bricks are a second copy** while the frame files also stay. PR #130 reports the cost of
  the brick store as a percentage of `frames/`.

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
  different identity. Series with the same identity share one object, so a study usually needs
  one or two series identity requests (see [Q12](#q12)).
- Patient Study object: about 100 bytes.
- Display-set index of one view: about 300 bytes for each display set. A study with 25 display
  sets is about 8 KB raw, or 2 KB with gzip.
- A second view: the index (about 8 KB), plus only the display-set documents that differ from
  the documents of the first view. No image data.
- A second profile of a 2 000-instance study: about 60 KB (mostly the replacement UIDs in the
  instance maps). No image data, no display sets, no thumbnails.
- Patient document: about 300 bytes for each study. A patient with 30 studies is about 9 KB raw,
  or about 2 KB with gzip. The FHIR `Patient` resource: about 400 to 600 bytes, with no study
  list.

### Pixel files

CT, 512 frames of 512 × 512 × 16 bits:

| | Today | Federated |
| --- | --- | --- |
| Uncompressed | 512 files, 256 MB | 4 files of 64 MB |
| JPEG-LS lossless (about 2.5:1) | 512 files, about 100 MB | 2 files |
| Requests for the full volume | 512 | 2 to 4 (or a smaller number of large range requests) |
| Bricks (§7.2) | — | the brick store of PR #130, in addition to the frame files; PR #130 reports its size as a percentage of `frames/` |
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
   paths. Write the UID index of the study again, with the new instance numbers.
2. When the series has a brick store, write the brick store again from the full series, and the
   manifest last (see [§7.2](#72-the-brick-format)).
3. Run the split again for that series. Write the display-set documents and thumbnails that are
   new.
4. For each profile, write the instance maps of the new display sets, and the series index and
   series identity of the series.
5. Write the display-set index again, then the study document of each profile.

The current generation key (`seriesGenerationKey`) and the rules of
[`derived-data-updates.md`](../specs/derived-data-updates.md) apply: the server writes the
new files first, then the index that refers to them. A display-set UID comes from the content,
so a display set that does not change keeps its UID, its document and its thumbnail.

A de-identified profile is made again from its rule file, with the same stable replacement UIDs.
The update of views other than `default` is outside the initial scope (see [Q7](#q7)).

The patient documents do not change when an instance arrives, except for a new study, or for new
patient attributes. In that case `update` writes both forms of the patient document of the
`original` profile again, unless `--no-patient` is given.

## 10. Reuse

- The split: `groupInstancesBySplitRules`, `createDisplaySetSplitRules` and
  `defaultDisplaySetSplitRules` of `@cornerstonejs/metadata`. Do not make a local copy.
- The naturalize step and the frame view: `naturalizeDataset` and `frameDataset` of dcmjs 1.x.
  The reader and the writer of the format go into `@dcmjs-org/federated` (see
  [§2](#2-the-module-and-the-command)).
- The brick store: the `alternates --brick` code of create-dicomweb PR #130. Do not write a second
  brick format.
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

The questions keep their original numbers. A question that is fully decided is in
[§12](#12-closed-questions). A question with decided parts and open parts is in both sections:
the open parts here, and the decided parts in §12.

| Question | State |
| --- | --- |
| Q1, Q2, Q4, Q5, Q6, Q8, Q10, Q11, Q12, Q13, Q14, Q16 | closed |
| Q3, Q9, Q15, Q17 | partly closed |
| Q7 | open, deferred |
| Q18, Q19, Q20 | open |

<a id="q3"></a>**Q3. References and the display-set UID.** The decided parts are in
[§12](#q3-closed). Still open:

- The display-set UID: this proposal now makes it from a hash of the study UID, the rule id and
  the frame paths of the display set, with no secret (see [§3](#the-display-set-uid)). The study
  UID is the content study UID, or the original `StudyInstanceUID` when the documents keep the
  original UIDs. Is that the right choice, now that the frame paths and the content UIDs carry the
  references?
- The UID index and the instance maps of the `original` profile both map to the original UIDs.
  Can the instance maps of the `original` profile come from the UID index, so that the writer
  keeps one source?
- Deferred: the API of the key mapper, and the details of the mapping file of an export (see
  [§6.8](#export-and-the-key-mapper)). These need a definition later, not now.

<a id="q7"></a>**Q7. Views and new data.** Deferred until there is some experience with the
library. A view made by a rule set can be made again when new data arrives. A view that a reader
made can not. Must a hand-made view stay as it is, with a mark "older than the data"? Must the
client check the rule version in the view list against its own rule version, and split again when
the versions differ?

<a id="q9"></a>**Q9. Chunk size and the order of the frames.** The decided part is in
[§12](#q9-closed). These points need tests on real data:

- The final size of a pixel file.
- Is the store order good enough for the most common display sets, or must the storage use the
  order of the `default` view, so that the most common display set is one contiguous range?
- A series that gets its instances one at a time gets many small files, because a pixel file
  never changes. Must a later step combine them into a new set of files, and how does that step
  keep the frame paths?

<a id="q15"></a>**Q15. Thumbnails.** The decided part is in [§12](#q15-closed). Still open: is a
Butteraugli distance of about 4 at 512 px the correct balance? A test on a set of CT, MR, CR and US
images can select the value.

<a id="q17"></a>**Q17. The single layout for the original data.** The decided part is in
[§12](#q17-closed). Still open:

- The paths of the single layout (`studies/<StudyInstanceUID>/federated/`) match the DICOMweb tree,
  so a deployment can write them into the DICOMweb tree itself. [Q8](#q8) removed that location
  for the `original` profile, because the federated files go into a separate root. Must the
  single layout also use a separate root, or can it go into the DICOMweb tree?
- The patient file is at `patients/<patientKey>/` at the root. Is that the correct location when
  the single layout goes into the DICOMweb tree?

<a id="q18"></a>**Q18. Content UIDs for the other UIDs of a study.** The writer gives a content UID
only to the study, the series and the instances. Each other UID of the study, for example
`FrameOfReferenceUID`, goes to the instance map. So a client that reads no profile does not get
the frame of reference of a series, and that client cannot register one series to another series.
How does the writer give these UIDs a content UID? The options:

- A hash of the original UID with a local secret. The writer needs no state, but the hash needs a
  secret, like the patientKey.
- A numbered slot in the UID index, for example `<root>.<study>.0.<n>`. The UID stays short, and
  the UID index gives the original UID back.

<a id="q19"></a>**Q19. Private blocks and identity inside sequences.** The content keeps the private
blocks, and the sequences that hold a name or a date (`PN`, `DA`, `DT`) in an item, for example the
`ContentSequence` of a structured report. The specification puts these values outside the scope of
the first version. Must the writer move the private blocks, and each sequence with a nested `PN`,
`DA` or `DT` value, to the instance map by default?

A known gap of the identity table: the tier table does not list these attributes yet, so they stay
in the content:

- the times (`TM`) `SeriesTime`, `AcquisitionTime` and `ContentTime`;
- the free-text patient attributes `AdditionalPatientHistory` and `MedicalAlerts`.

<a id="q20"></a>**Q20. The display-set UID and new data.** The display-set UID is a hash of the study
UID (the content study UID, or the original `StudyInstanceUID` when the documents keep the original
UIDs), the rule id and all the frame paths of the display set. A display set that gets a new instance gets a new
UID, and the file of the old UID stays. The content UIDs and the frame paths do not change. Must
the display-set UID stay the same when a display set gets new frames, for example a hash of the
rule id and of the first frame path only? How does the writer remove a display-set file that no
view lists any more?

## 12. Closed questions

Each closed question keeps its original number. A link to a closed question elsewhere in this
proposal comes here.

<a id="q1"></a>**Q1. Patient documents across servers.** Closed. Decisions:

- A separate service owns the patient documents, the study documents and the published
  display-set documents (see [§6.9](#69-ownership-of-the-documents)). The original patient and
  study data is stored in some place, but the default archive component does not have to
  include it.
- `create` and `update` write the patient documents of the `original` profile by default.
  `--no-patient` skips them. The patient attributes then go into the study document.
- Each patient document is written as a naturalized document and as a FHIR `Patient` resource
  (see [§6.5](#65-patient-documents)). One R5 file is sufficient.
- When studies have different patient attributes, the newest study wins locally. Later, an
  external system gives reliable patient attributes. The local patient documents give input to
  that external system.
- The Ideographic and Phonetic names are separate FHIR `name` entries. `EthnicGroup` is a local
  extension. `PatientComments` is study data, and goes in the Patient Study object.
- The study document gets no FHIR form (`ImagingStudy`) in this change. dcmjs has code that can
  make an `ImagingStudy`, if a later change needs one. The patient level needs a FHIR form,
  because DICOMweb has no query at the patient level.

<a id="q2"></a>**Q2. The tier table and de-identification.** Closed. Decisions:

- The tier table of [§6.1](#61-content-identity-profiles-and-access-methods) starts from the
  profiles of PS3.15 Annex E (the Basic Application Level Confidentiality Profile and its
  options). The profiles already list the identifying attributes, and they say which attributes
  the "Retain Longitudinal Temporal Information" and "Retain Device Identity" options keep. Each
  option is close to one tier or one profile.
- The Patient Study object is a separate object. `PatientAge`, `PatientWeight`, `PatientSize`
  and `PatientComments` are study data: the values at the time of the study.
- `patientKey` is a keyed hash of `IssuerOfPatientID` and `PatientID`, with a salt.
- The rule file of `federatedmetadata profile` uses the format of the anonymize command of
  `@dcmjs-org/commands`, if that format can be used again. If it cannot, propose the missing parts
  to dcmjs-commands first.
- Series-level identity (free text in `SeriesDescription`, `ProtocolName`, `ImageComments`, and
  the attributes of the series identity tier) and burned-in text are out of scope for now. The
  format assumes that an external de-identifier ran, or that this data is acceptable at the series
  level. This decision must be made again in a later version.

<a id="q3-closed"></a>**Q3. References and the display-set UID.** Partly closed (the open parts
are in [§11](#q3)). Decisions:

- The keys of each level (study, series, instance) are simple increasing numbers. Each number is
  a reference into the indexes of the private store of the original values (`local/`). See
  [§3](#3-file-layout) and [§6.8](#68-frame-paths-content-uids-and-the-uid-index).
- A reference inside the study uses a frame path (`<series>/<instance>/<frame>`), or the same
  numbers as a content UID (`<root>.<study>.<series>.<instance>`). The numbering is by instance. A
  reference to a frame uses the instance UID and the frame number.
- The local system numbers the local series and the remote series that it serves, in the order in
  which it first sees each series.
- The UID index of the local system maps the numbers to the original UIDs. Private processes use
  the UID index to map to different UIDs, or to get the original UIDs back. The UID index is not
  exposed by default, but a deployment can expose it.
- For now, an export sends the raw files. Later, an export sends the raw files and a mapping file
  for the request, in the same format as the UID index.

<a id="q4"></a>**Q4. The group rules ([§5](#5-attribute-groups)).** Closed. Decisions:

- The Legacy Converted Enhanced mapping applies to all SOP classes, first. Then the general
  modules, from the most general to the more specific. Then the modules of the IOD, for the
  attributes that remain.
- The location of an attribute never changes, so that a reader always knows where to find an
  attribute with no lookup. The group table only grows. A new edition of the standard does not
  move an attribute that already has a group.
- An attribute with two locations has its value in one location, and `{ "_ref": "<group>" }` in
  the other location. A copy of the value in both locations is also permitted. A copy is better
  than a location that changes.
- The first group table fixes the list and the order of the general modules, and the use of
  `Unassigned` for each attribute that no module includes. A later table only adds to them.

<a id="q5"></a>**Q5. Lossy limits of the encoder.** Closed. The encoding must be lossless, also
for the positions. A lossy option is a possible future idea, but nothing uses it now (see
[§4.3](#43-how-the-encoder-selects-a-form)).

<a id="q6"></a>**Q6. The location of the reader.** Closed. The reader (`valueAt`, `frameAt`) and a
writer go into a new public library, `@dcmjs-org/federated` (see
[§2](#2-the-module-and-the-command)). The writer takes the output stream of the naturalize step
directly. The format cannot go into dcmjs core until the DICOM Standards Committee accepts it.

<a id="q8"></a>**Q8. Two copies of the data.** Closed. For now, there are two copies: the
per-instance DICOMweb files and the federated files. The federated files go into a separate root,
so that a deployment can upload the DICOMweb tree, the federated root, or both (see
[§2](#2-the-module-and-the-command)). Because of the separate root, the earlier idea to serve the
`original` profile at `studies/<studyUID>/federated/` is removed.

<a id="q9-closed"></a>**Q9. Chunk size and the order of the frames.** Partly closed (the open
parts are in [§11](#q9)). Decision: start with pixel files of 64 MB, in the store order.

<a id="q10"></a>**Q10. Sequences that vary.** Closed, with the suggestion of
[§4.5](#45-sequences):

- A small sequence is inline. The encoder applies the value forms to the attributes in the items
  when the items have the same shape, else it uses `_values` of items.
- A large sequence is bulk data, with one entry for each frame or for each instance, in a separate
  file of the display set.
- The display set does not depend on a separate instance map for its references. A reference to
  an instance inside the study uses the content UID and the frame number, so it stays in the
  display set.
- Tests on real data set the size limit between the two forms.

<a id="q11"></a>**Q11. Bricks.** Closed. Decisions (see [§7.2](#72-the-brick-format)):

- The brick format is the JPEG-LS brick store of create-dicomweb PR #130. Not zstd, and not the
  precomputed format of Neuroglancer.
- For now, the bricks are in addition to the frame files. Later, bricks can become the only
  storage for volume data.
- The writer runs on the full data of a series at one time. So it writes the bricks at write time,
  with no special logic to write changed bricks again.

<a id="q12"></a>**Q12. One series identity object for each series, or one for the study?**
Closed. Each series has its own series identity, because each series can be different. Series with
the same identity share one object, and a series with a different identity gets the next object
(see [§6.3](#63-study-document-series-index-series-identity)).

<a id="q13"></a>**Q13. The secret and the paths.** Closed. The study and the series use ordered
values (simple increasing numbers), not secret keys. So there is no secret to hold or to change.
For now, only one writer runs on an output root at one time, so the counters need no lock between
writers.

<a id="q14"></a>**Q14. A separate step, or a step of the store.** Closed: (a). For now,
`federatedmetadata` stays a separate command.

<a id="q15-closed"></a>**Q15. Thumbnails.** Partly closed (the open part is in [§11](#q15)).
Decision: a non-image display set has a fixed icon for its type. The writer does not store an icon
for each display set.

<a id="q16"></a>**Q16. Views for each profile.** Closed. Views other than `default` are outside the
initial scope. When they come, references of a separate service define them, not local references.

<a id="q17-closed"></a>**Q17. The single layout for the original data.** Partly closed (the open
parts are in [§11](#q17)). Decisions:

- A deployment that serves the original data, with the same access as its DICOMweb tree, can
  publish a single layout with the original UIDs. These files are not content.
- A client reads the series query of the study first. The series query lists the study file, the
  patient file and one file for each display set. The client then reads these files in parallel.
- A display-set file holds the display set and its instance map. A frame is complete from the
  display-set file, the series identity in the series query, the study file and the patient file.
- The [benchmark](../../packages/federated-metadata/benchmark/README.md) gives the read time, the
  memory and the size of the single layout and of the split layout.
