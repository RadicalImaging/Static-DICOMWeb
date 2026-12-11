# Specification: Zarr volume store of a series

Status: draft. The pull request #130 adds the volume store.

## Scope

The `alternates` operation of `createdicomweb` can write a volume store for a series. A volume
store is a lossless 3D copy of the pixel data of the series, with coarser copies for a fast first
display. The store uses the standard formats Zarr v3 and OME-Zarr 0.5. A viewer can get a plane in
any orientation, or a low-resolution 3D view, with a small number of HTTP requests.

This specification holds the user requirements (prefix `VOL-U`). Change a user requirement only
when it describes the behaviour wrongly, or when the intended user-facing behaviour changes. An
implementation that is inconvenient is never a reason to change a user requirement.

The implementation requirements (prefix `VOL-I`) are in
[Implementation: Zarr volume store](../implementation/volume-store.md). Each implementation
requirement cites the user requirements that it satisfies.

## User requirements

### Command

- **VOL-U-1** The user runs `createdicomweb alternates <studyUID> --zarr` on a DICOMweb tree that
  `createdicomweb create` wrote. The command writes a volume store for each eligible series of the
  study. The option `--series-uid <uid>` limits the command to one series.
- **VOL-U-2** The command does not stop when a series is not eligible. The command logs the
  series and the reason, and continues with the next series. The exit code is 0 when no series
  fails. The exit code is 1 when the command cannot write the store of an eligible series.
- **VOL-U-3** The command does not write a store again when a current store exists. The option
  `--force` writes the store again.

### Content

- **VOL-U-4** The store is lossless. Level 0 of the store holds the same stored values as the
  frames of the series, voxel for voxel. Each coarser level is an average of level 0. The user can
  compare level 0 with the frames to check this.
- **VOL-U-5** A grayscale series and an RGB series (8 bits for each sample) are eligible when
  their frames make one regular 3D grid. These series are not eligible:
  - a series with fewer than 16 positions along the slice normal;
  - a series with frames that are not parallel, or with a gap or a shear (gantry tilt) between
    the slices;
  - a series with a different number of frames at different positions;
  - a series with a different `RescaleSlope` or `RescaleIntercept` between frames;
  - a series with no `PixelSpacing`, or with a different `PixelSpacing` between frames;
  - a palette colour series, a YBR colour series, and a series with other sample sizes.
- **VOL-U-6** The store gives the user the position of each voxel in the patient. The user can
  find the spacing in mm of each level, the offset of each coarser level, the patient position and
  orientation of voxel 0, and the SOP Instance UID and frame number of each slice.
- **VOL-U-7** The store gives the rescale values (`RescaleSlope`, `RescaleIntercept`) and the
  pixel description (`PhotometricInterpretation`, `BitsStored`, `PixelRepresentation`) of the
  series. A reader can thus get the real-world values from the stored values.

### Location and format

- **VOL-U-8** The store of a series is at `studies/{study}/series/{series}/volumes/1/`. A series
  with more than one frame at each position (for example a series with time points) gets one store
  for each frame index: `volumes/1/`, `volumes/2/`, and so on. Store `{n}` holds frame `{n}` of
  each position, in the order of `InstanceNumber`.
- **VOL-U-9** A standard OME-Zarr 0.5 reader can open the store when the reader has the codecs
  `jpegls` (JPEG-LS), `jpegxl` (JPEG XL) and `reshape`. The store uses no other custom format.
  The reader gets the stored values of the series with no DICOM-specific step: a signed series
  (`PixelRepresentation` 1) gives signed values, for example -1000.
- **VOL-U-10** A reader gets a low-resolution copy of the whole volume with few requests, and
  gets the full resolution with few files. The coarse levels are small, and a coarse level is one
  file when it is small enough.

### Source data

- **VOL-U-11** The command does not change `frames/` or the other renditions of the instances.
  The command changes only the metadata of the instances and of the series (see `VOL-U-12`).
- **VOL-U-12** After the command, the metadata of each instance of the series, and the series
  metadata that a client gets, holds the relative URI of the store in the private attribute
  `(0009,10E0)` (private creator `RadicalImaging`). A client finds the store from the metadata.
  When the command cannot write the attribute into the metadata of any instance, the command
  fails for the series (exit code 1), and the next run writes the store again.
- **VOL-U-13** The store is derived data. A later upload of a new or changed instance does not
  update the store. The store records a key of the instances that it came from. A user can find a
  stale store with this key. The next run of `alternates --zarr` replaces a stale store, also
  without `--force`. When the series is no longer eligible, the next run deletes the store and
  the attribute of `VOL-U-12`.

### Web server

- **VOL-U-14** The web server of Static-DICOMWeb serves the files of the store. A client can get
  a part of a file with an HTTP `Range` request. The server gives `application/json` for a
  `zarr.json` file and `application/octet-stream` for the other files.
- **VOL-U-15** A request to the web server never gets a file outside the DICOMweb data
  directory. This applies to each file that the server gives for a study: the store, the frames,
  the renditions and the metadata.
