# Specification: federated display-set metadata

Status: draft, format version 0.1 (preliminary). The requirements wait for confirmation as a set.
The column "State" of each table tells what the first version does.

## Scope

A study is stored in a DICOMweb tree. The federated metadata is a second, optional form of the same
study. It gives a client the display sets of the study directly, and it keeps the content of the
study apart from the identity of the patient and of the study.

This specification holds the user requirements (prefix `FED-U`). Change a user requirement only
when it describes the behaviour wrongly, or when the intended user-facing behaviour changes. An
implementation that is inconvenient is never a reason to change a user requirement.

The implementation requirements (prefix `FED-I`) are in
[`docs/implementation/federated-metadata.md`](../implementation/federated-metadata.md). The design
discussion and the open questions are in the proposal,
[`docs/proposals/federated-metadata.md`](../proposals/federated-metadata.md).

Terms:

- **Content**: the images and the metadata that a viewer needs to show them.
- **Identity**: the data that links the content to a person, a place, a date, or an original DICOM
  object.
- **Profile**: one version of the identity of a study, for example the original identity, or a
  de-identified version for one research site.
- **Access method**: one way to reach the data, with its own permissions. An access method gives
  the content and zero or more profiles.

## § User requirements

Display sets:

| Id | Requirement | State |
| --- | --- | --- |
| FED-U-1 | A client gets the display sets of a study without reading each instance. The server makes the display sets with a rule set that the deployment can configure. Each display set has its own identifier. | done |
| FED-U-2 | A client gets the metadata of all the frames of one display set in one document. | done |
| FED-U-3 | A client can get back each original attribute value of each frame exactly, from the content and from the identity that its access method can read. | done for one study; for a patient with more than one study, a frame of an older study gets the patient attributes of the newest study |
| FED-U-17 | All the pyramid levels of one whole-slide image are one display set. The metadata of a level is not repeated for each tile of the level. | done |

Content and identity:

| Id | Requirement | State |
| --- | --- | --- |
| FED-U-4 | The content holds no patient identity, no study identity, no series identity and no original UID. The content alone identifies nothing. | done for the attributes of the identity table; series-level identity and burned-in text are out of scope (FED-U-14) |
| FED-U-5 | The identity of a study is in profiles. The access method decides which profiles a client can read. A client that can read no profile can still show, measure and segment the images. | done for the `original` profile; other profiles not yet |
| FED-U-6 | A reference from one object of a study to an image of the same study stays valid for a client that can read no profile. A reference to data outside the study stays with the identity. | done |
| FED-U-7 | A client can find a patient and the studies of that patient, because DICOMweb has no query at the patient level. The patient is also available as a standard FHIR `Patient` resource. A deployment can switch off the patient documents. | done; the newest study gives the patient attributes |
| FED-U-16 | A user in memory (for example a viewer or a test) can make the same documents with the original UIDs, with no private store of the original values. These documents are not content in the sense of FED-U-4, and a deployment must not publish them as content. | done |
| FED-U-18 | A deployment that serves the original data, with the same access as its DICOMweb tree, can publish the federated metadata with the original UIDs. A client reads one series query of the study first. The series query lists the study file, the patient file and one file for each display set. The client then reads these files in parallel, and each frame is complete from them. These files are not content in the sense of FED-U-4. | done |
| FED-U-14 | Series-level identity (for example the institution, or names in free text) and text that is burned into the pixel data are outside the scope of this version. The deployment removes them before, or accepts them for each access method. | rule |

Stability:

| Id | Requirement | State |
| --- | --- | --- |
| FED-U-8 | The identifiers of the content never change when new data arrives. A reference that a client made stays valid. | done |
| FED-U-9 | The location of an attribute in a document never changes between versions of the format. A reader knows where to find an attribute with no lookup. | rule; the first group table is a subset |
| FED-U-10 | Each document states the version of the format. A reader rejects a version that it does not know. A deployment that does not use the format sees no change, and the DICOMweb tree stays standard. | done |
| FED-U-11 | A deployment can publish the DICOMweb tree, the federated files, or both. | done |

Images:

| Id | Requirement | State |
| --- | --- | --- |
| FED-U-12 | Each image display set has one thumbnail at a direct address. A non-image display set shows a fixed icon for its type. | not yet |
| FED-U-13 | A client gets the images of a display set with a small number of requests, not one request for each frame. A client can get one frame alone. | not yet |
| FED-U-15 | A client can get a volume at lower resolutions first, and then at full resolution. | not yet |
