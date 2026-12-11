# Implementation: federated display-set metadata

Status: draft, format version 0.1. This document holds the implementation requirements (prefix
`FED-I`) for the specification
[`docs/specs/federated-metadata.md`](../specs/federated-metadata.md) (prefix `FED-U`). The design
discussion is in [`docs/proposals/federated-metadata.md`](../proposals/federated-metadata.md).

## Scope

You can change an implementation requirement freely when a better approach appears. Record the
change here. Each requirement cites the user requirements that it satisfies.

The code is in `packages/federated-metadata`. The package is `private` at version `0.1.0`, so the
release does not publish it yet. The code in `lib/format/` (the encoder and the reader) moves to
the public library `@dcmjs-org/federated` when that library exists (proposal Q6).

## What the first version does

The first version makes the **metadata** of the federated form, in memory and from the command:

- The split into display sets, the display-set documents, the display-set index (`default` view).
- The `original` profile: the study document, the Patient Study object, the series index, the
  shared series identity objects, and an instance map for each display set.
- The patient document and its FHIR form.
- The private UID index of the study, and the numbering of studies, series and instances.

Not yet: the pixel storage, the frame index, the thumbnails, the bricks, the other profiles, the
`update` command, views other than `default`, and the bulk-data form of a large sequence. A display
set gives the frame path of each frame (`_frames`), but no `_pixels` section.

## § Implementation requirements

### API and command

- **FED-I-1** (FED-U-1, FED-U-2) `federateStudy(instances, options)` is the in-memory API. The
  input is the naturalized instances of one study (dcmjs 1.x). The options are `uids` (`content`,
  the default, or `original`, see FED-I-16), `root` (the UID root of the local system), `study`
  (the study number), `uidIndex` (the UID index of an earlier run), `patientSalt`, `splitRules`,
  `profile` (default `original`) and `layout` (`split`, the default, or `single`, see FED-I-19).
  `root` and `study` are required for `uids: 'content'`. An unknown `uids` or `layout` value
  throws an error. The result is `{ files, uidIndex, patientKey }`, with no `uidIndex` for the
  single layout. `files` is a `Map` from a relative path to a JSON document. A path has no `.gz`.
  The API does no I/O.
- **FED-I-16** (FED-U-16) With `uids: 'original'`, `federateStudy` keeps the original UIDs. Each
  UID in a content sequence stays as it is, also a UID outside the study, so no attribute moves to
  the instance map for a reference. The content paths use the `StudyInstanceUID`
  (`content/<StudyInstanceUID>/`), and the result has no `local/` file. The document structure,
  the groups, the tiers and the frame paths (`_frames`) are the same as with content UIDs. The
  display-set UID is different from the display-set UID with content UIDs, because the study UID
  in its hash is different (FED-I-11). The command uses content UIDs, except with
  `--layout single` (FED-I-19).
- **FED-I-19** (FED-U-18) With `layout: 'single'` (only with `uids: 'original'`), `federateStudy`
  writes these files, and no `content/`, `identity/` or `local/` file:
  - `studies/<StudyInstanceUID>/federated/series.json`: the series query. `_links.study` and
    `_links.patient` are relative links. Each entry of `series` holds the fields of the series
    index, the series identity groups in `document`, and a `displaySets` list with the fields of
    the view and an `href`.
  - `studies/<StudyInstanceUID>/federated/study.json`: the study groups and the Patient Study
    groups. When there is no patient salt, the file also holds the `Patient` groups (FED-I-8).
  - `studies/<StudyInstanceUID>/federated/displaysets/<DisplaySetUID>.json`: the groups of the
    display set and of its instance map, with `_indexes`, `_frames` and `_vrMap` of the display
    set, and `_meta.format` `federated-displayset-single`. The two documents have no attribute in
    common (FED-I-6), so the join changes no value.
  - `patients/<patientKey>/index.json` and `patient.fhir.json`, when there is a patient salt.

  A client reads the series query first. The series query links the study file, the patient file
  and one file for each display set, and the client reads these files in parallel. So the client
  gets each frame in two request rounds. The reader order is the display-set file, the series
  `document`, the study file, the patient file. The paths sit under `studies/` like the DICOMweb
  tree, so a deployment can write them into the DICOMweb tree itself.
  `federatedmetadata create --layout single` writes this layout. The command also writes
  `<output>/local/` (FED-I-14): `config.json` with the patient salt, and a study number for each
  study in `local/studies.json`. The single layout does not use the study number, and the command
  writes no UID index for it. A deployment must not publish `local/`, also when the output root is
  the DICOMweb tree.
- **FED-I-13** (FED-U-10, FED-U-11) `federatedmetadata create [studyUIDs...] --dicomdir <tree>
  --output <root> [--split-rules <file>] [--no-patient] [--layout split|single]` reads the series
  metadata of a DICOMweb tree (`studies/<uid>/series/<uid>/metadata.gz`), and writes the files of
  `federateStudy` into the separate output root, gzipped, as `<path>.gz`. It writes each file to a
  temporary name first, then renames the file. Only one writer runs on an output root at one time.
- **FED-I-14** (FED-U-7, FED-U-8) The command keeps the private state in `<output>/local/`:
  - `config.json.gz`: the UID root (`2.25.` and a UUID, made at the first run) and the patient
    salt (32 random bytes). Later runs use the same values.
  - `studies.json.gz`: the study number of each original `StudyInstanceUID`, and the next number.
  - `studies/<study>/uid-index.json.gz`: the UID index of each study (FED-I-10).

  Nothing in `local/` is for clients. A deployment must not publish `local/`.

### Value encoding and reader

- **FED-I-2** (FED-U-3, FED-U-17) `encodeValues(values, { indexes })` encodes the values of one
  attribute over the frames of a display set. A single value wins at once. Otherwise the encoder
  makes each of these forms, and the smallest form (as JSON) that gives back each original value
  wins; on equal size the earlier form wins:
  - one form for each component;
  - text template (`_template` with `_linear`);
  - linear (`_linear` with `start`, `step`, and optional `repeat`, `period` and `precision`);
  - cyclic (`_cycle`);
  - runs (`_runs`, see below);
  - lookup by a grouping index (`_by`, see below);
  - value with exceptions (`_value` and `_except`).

  `_values` (one value for each frame) is used only when no other form gives back the values. A
  form with exceptions accepts at most 10 % of the frames as exceptions. `precision` is the number
  of decimals of the input. The reader rounds to it, so a linear form of decimal positions is
  exact. A frame without the attribute gets the marker `{ "_absent": true }`, and the reader gives
  back no attribute for it. An empty attribute stays `null`, so absent and empty stay apart.

  `_runs` is run-length encoding: a list of `[count, value]` for each run of equal values. A run
  value is a plain value, never a form.

  `_by` is a lookup: `{ "_by": "<index>", "_values": [...] }`. A grouping index of the display set
  gives each frame a group; the groups are 0-based table positions. The table value of a group is
  itself encoded over the frames of that group, in frame order, and the reader evaluates it with
  the rank of the frame in its group (0-based). The groups do not need to be contiguous.

  The display set holds its grouping indexes in `_indexes`, each encoded like an attribute
  (usually `_runs`). A grouping index is only a grouping: it holds no instance number, no UID and
  no other meaning, so a content document can hold it. The instance map uses the indexes of its
  display set. The first version has one index, `instance`: the 0-based group of the instance of
  each frame, in display-set order. So a value that changes once for each instance (for example
  `TotalPixelMatrixRows` or `ExtendedOffsetTable` of a WSI level) is one value for each instance,
  and a tile position is a linear or cyclic form inside its instance. Later indexes can come from
  the dimensions of a display set (echo, b-value, temporal position, focal plane, optical path).
- **FED-I-3** (FED-U-3) `valueAt(value, i, indexes)` expands one value for frame index `i`.
  `frameAt(i, ...documents)` joins the groups of the documents, resolves `_ref`, and returns a
  plain naturalized dataset. It takes the grouping indexes from the `_indexes` of the documents.
  A value is an encoded form only when it has one of the keys `_value`, `_values`, `_linear`,
  `_cycle`, `_runs`, `_by`, `_except`, `_ref` or `_absent`, so a sequence item with `_vrMap` is not
  a form. The reader finds the run of a frame with a binary search over the run starts. For a
  `_runs` index it also gets the rank of the frame from the runs; it computes these tables one time
  for each `_runs` list. For an index of another form, it computes the group and the rank of the
  frames in one pass, up to the frame asked, and keeps the result.

  When two documents have an attribute, the first document wins, also when its value is absent
  for the frame. The caller gives the documents from the most specific to the least specific: the
  display set, the instance map, the series identity, the study document, the Patient Study
  object, the patient document. A frame that has no element of a private block gets no block.

  (FED-U-10) The reader throws an error when a document has a `_meta.version` that is not a known
  version (`0.1`). Each federated document that is an object, except the FHIR `Patient` resource,
  has `_meta` with `format` and `version`. The view index and the series index are arrays, and
  have no `_meta` yet.

- **FED-I-18** (FED-U-2, FED-U-3) `frameReader(...documents)` (class `DisplaySetReader`) is the
  reader for a client. It takes the documents in the order of FED-I-3, and resolves them one time
  into a map from each attribute to its encoded value. `frame(i)` gives a frame on demand: a thin
  `Proxy` over a `FrameView` that holds only the reader and the frame index. Property access, `in`,
  `delete` and assignment call `getAttribute`, `hasAttribute` and `setAttribute` of the view
  (`view(i)` gives the view itself). The view decodes an attribute on each read, and decodes only
  the attributes that the caller reads; `for...in`, `Object.keys` and `JSON.stringify` decode
  each attribute. The view keeps no copy of a read value, because a cache for each frame costs more
  memory than the decode costs time (sm, 861 923 frames, 7 attributes read from each frame:
  170 MB with a `Map` cache, 246 MB with a plain-object cache, 43 MB with no cache). It keeps only
  the values that the caller sets, on that frame only. A value that is the same on each frame
  comes back as the same shared object, and a value that changes from frame to frame is a new
  object on each read, so a client changes a value by assignment, not in place.
  `frameAt` gives the same attributes as a plain object, for one frame.

### Groups and tiers

- **FED-I-4** (FED-U-9) `groupOf(keyword)` gives the group of an attribute: first the functional
  group macros of the Legacy Converted Enhanced mapping, then the general modules, from the most
  general. A private block key is its own group. The other attributes go to `Unassigned`. The first
  table is a hand-made subset, with `_meta.standard` `subset-0.1`. It has no IOD modules (rule 4 of
  the proposal). `PatientComments` is in the group `PatientStudy`.
- **FED-I-5** (FED-U-9) The group table only grows. When a later table gives an attribute a new
  group, the old location keeps the value or holds `{ "_ref": "<group>" }`.
- **FED-I-6** (FED-U-4, FED-U-5) `tierOf(keyword)` selects the document of a top-level attribute:
  patient, Patient Study, study, series identity, instance map, content, or dropped (the pixel
  data and the functional group sequences). An attribute that the table does not list follows its
  VR: a UID that is not a class UID, and a date (`DA`, `DT`), go to the instance map. So
  `FrameOfReferenceUID` is in the instance map, and a client with no profile does not get it
  (proposal Q18). A person name goes to the series identity. The rest is content. The table is a
  hand-made start. It must grow to PS3.15 Annex E before version 1.
- **FED-I-12** (FED-U-4, FED-U-6) In a content sequence, the writer changes each identifying UID
  (a `UI` attribute that is not a class UID) of the study, of a series or of an instance to its
  content UID. When a sequence holds any other identifying UID (for example a reference to an
  instance outside the study), the whole attribute goes to the instance map with its original
  values. A value with no changed UID stays the same object, so it keeps its dcmjs form (for
  example a PN value in a sequence item).
- **FED-I-17** (FED-U-3) The study document, the Patient Study object and the patient document
  come from the first instance of the study, and a series identity from the first instance of its
  series. When a frame of a display set has a different value for an attribute of these documents,
  or does not have the attribute, the instance map holds the attribute for all frames of the
  display set (with `_runs`, usually one value for each instance). Through FED-I-3, the instance
  map then wins over the shared document. Examples from real data: a `StudyTime` of `122019` in
  one series and `122019.00` in another, or a `PatientSize` in only some instances.

  Not yet covered: the command merges the patient document over the studies of a patient, and the
  newest study wins (FED-I-8). A frame of an older study then gets the patient attributes of the
  newest study.

### Documents and numbers

- **FED-I-7** (FED-U-5) Each series has a series identity. Series with the same identity share one
  object, `series/identity/<n>.json`. The series index links each series to its object. The
  `SeriesInstanceUID` is in the series index, not in the shared object.
- **FED-I-8** (FED-U-7) The `patientKey` is the first 40 hex digits of HMAC-SHA256 of
  `<IssuerOfPatientID>|<PatientID>`, with the patient salt. The command merges the patient document
  of each study into the existing document. The study with the latest `StudyDate` and `StudyTime`
  gives the patient attributes. The study list holds each study one time. The merge throws an
  error when the existing document has a `_meta.version` that is not the current format version.

  When there is no patient salt (no `patientSalt`, or `--no-patient` in the command), the writer
  makes no patient document. The study document of the profile then holds the `Patient` groups of
  the first instance, so the reader finds the patient attributes in the study document (FED-I-3).
  FED-I-17 still compares each frame with the first instance.

  The study document of the profile has these relative links in `_links`: `content`, `series`,
  `instances`, `patientStudy`, and `patient` when there is a patient document
  (`../../patients/<patientKey>/index.json`). A client cannot compute the `patientKey`, because
  the client does not have the patient salt, so the client uses `_links.patient`.
- **FED-I-9** (FED-U-7) The FHIR form is an R5 `Patient` resource with `id` = `patientKey`:
  `identifier` (with `system` `urn:oid:` from an ISO `UniversalEntityID`, and `assigner`),
  `name` (one entry for each of the Alphabetic, Ideographic and Phonetic parts; the Ideographic and
  Phonetic entries have the `iso21090-EN-representation` extension), `telecom`, `gender`,
  `birthDate`, `address`, and `EthnicGroup` as a local extension
  (`urn:dicom:federated-metadata:EthnicGroup`, a placeholder). `PatientBirthTime` is not mapped yet.
- **FED-I-10** (FED-U-6, FED-U-8) Each series gets the next series number in the order of the
  input. Each instance gets the next instance number in its series, in `InstanceNumber` order. The
  numbers of an earlier UID index never change. A new instance goes at the end. The content UID is
  `<root>.<study>.<series>.<instance>`. The UID index gives, for each series, the
  `SeriesInstanceUID`, the `count` of instances, and the `SOPInstanceUID` of each instance number,
  with the value encoding.
- **FED-I-11** (FED-U-1, FED-U-4) The display-set UID is `2.25.` and a UUID (version 8) made from
  SHA-256 of the study UID of the documents, the rule id and the frame paths of the display set.
  With content UIDs, the study UID is the content study UID (`<root>.<study>`). With original
  UIDs, the study UID is the original `StudyInstanceUID`. Two studies with the same structure have
  the same frame paths, so the study UID makes their display-set UIDs different. With content UIDs,
  the hash never takes the original `StudyInstanceUID`, so the display-set UID does not link the
  content to the original study. The same study, the same frames and the same rule give the same
  UID. A display set
  that gets a new instance has other frame paths, so it gets a new UID. The writer does not remove
  the file of the old display-set UID (proposal Q20).
- **FED-I-15** (FED-U-1) The split uses `groupInstancesBySplitRules` and
  `defaultDisplaySetSplitRules` of `@cornerstonejs/metadata`, for each series. The instances that
  match no rule make one display set with the rule id `unmatched`. A multi-frame instance gives one
  frame for each `NumberOfFrames`, through `frameDataset` of dcmjs. The default rules put all the
  instances of a whole-slide (SM) series in one display set, and the writer keeps them together
  (FED-U-17). In a `TILED_FULL` instance, the tile position of a frame stays implicit: the writer
  stores no per-frame position, and the client computes the position from the frame number and the
  tile matrix, as for DICOMweb.

## File layout

The paths of `federateStudy` (the command adds `.gz`):

```text
content/<study>/views/default/index.json                        display-set index
content/<study>/displaysets/<displaySetUID>/metadata.json       display-set document
identity/original/studies/<StudyInstanceUID>/index.json         study document
identity/original/studies/<StudyInstanceUID>/patient-study.json Patient Study object
identity/original/studies/<StudyInstanceUID>/series/index.json  series index
identity/original/studies/<StudyInstanceUID>/series/identity/<n>.json   shared series identity
identity/original/studies/<StudyInstanceUID>/instances/<displaySetUID>.json   instance map
identity/original/patients/<patientKey>/index.json              patient document
identity/original/patients/<patientKey>/patient.fhir.json       FHIR Patient resource
local/studies/<study>/uid-index.json                            UID index (private)
```

The paths of the single layout (FED-I-19):

```text
studies/<StudyInstanceUID>/federated/series.json                    series query
studies/<StudyInstanceUID>/federated/study.json                     study, Patient Study
studies/<StudyInstanceUID>/federated/displaysets/<displaySetUID>.json   display set
patients/<patientKey>/index.json                                    patient document
patients/<patientKey>/patient.fhir.json                             FHIR Patient resource
local/config.json                                                   root, salt (private)
```

## Tests

`packages/federated-metadata/test/` (run `pnpm --filter @radicalimaging/federated-metadata test`):

- The encoder gives back the original values for each form, and uses the compact forms for
  positions and counter UIDs (FED-U-3).
- The encoder encodes the tile positions of a WSI pyramid by level through the `instance`
  grouping (FED-U-17), and a group that is not contiguous (interleaved echoes) through its rank.
- `federateStudy` on a CT study with a scout, an axial stack and an enhanced multi-frame series:
  the display sets (FED-U-1), no identity and no original UID in the content (FED-U-4), the frames
  of the content and the instance map give back the original attributes (FED-U-3), references
  (FED-U-6), the patient and FHIR documents, and the patient attributes in the study document when
  there is no patient document (FED-U-7), stable numbers after a new instance
  (FED-U-8), the original-UID mode (FED-U-16), the single layout (FED-U-18), the rejection of an
  unknown format version (FED-U-10), and a study or patient value that differs in one instance
  (FED-U-3, FED-I-17).
- `createMain` with the single layout merges two studies of one patient into one patient document
  (FED-U-7).

A manual check: `federatedmetadata create --dicomdir testdata/dicomweb --output <tmp>` writes the
four test studies, and no content file holds an original UID or a patient ID.

A manual round-trip check on 14 local studies (CT, PET/CT, MR, US, SEG, RTSTRUCT, SR, enhanced
multi-frame and two WSI studies of up to 862 000 frames): with `uids: 'original'`, `frameAt` of
each checked frame equals `frameDataset` of the source instance, except the attributes of the
dropped tier. The comparison is strict: `null` and absent differ, and a frame must have no extra
attribute.

The [benchmark](../../packages/federated-metadata/benchmark/README.md) gives the scripts, the
results of this check for both layouts, and the read time, memory and size against DICOMweb.
