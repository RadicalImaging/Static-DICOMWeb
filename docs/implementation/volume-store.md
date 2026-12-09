# Implementation: Zarr volume store

Status: draft. The pull request #130 adds the code in
`packages/create-dicomweb/lib/alternates/` (`volumeSeries.mjs`, `chunkStore.mjs`,
`chunkPacking.mjs`, `zarrFormat.mjs`, `jpegxlCodec.mjs`, `seriesGeometry.mjs`) and in
`packages/static-wado-webserver/lib/controllers/server/byteRangeRequest.mjs`.

This document applies the user requirements of
[Specification: Zarr volume store of a series](../specs/volume-store.md) (`VOL-U`) to the code.
You can change an implementation requirement (`VOL-I`) freely when a better approach appears.
Record the change in this document.

## Implementation requirements

### Layout

- **VOL-I-1** The store of volume `{n}` is one OME-Zarr 0.5 group (Zarr v3) under
  `studies/{study}/series/{series}/volumes/{n}/`. The files are (`VOL-U-8`, `VOL-U-9`):

  | Path under the volume root | Zarr part | Content | Media type |
  |---|---|---|---|
  | `zarr.json` | Group metadata | `attributes.ome` (multiscales) and `attributes.dicom` (VOL-I-2) | `application/json` |
  | `{level}/zarr.json` (`0`, `1`, ...) | Array metadata | `shape`, `data_type`, `chunk_grid` (the shard shape), `codecs` (VOL-I-3) | `application/json` |
  | `{level}/c/{z}/{y}/{x}` (grayscale), `{level}/c/0/{z}/{y}/{x}` (colour) | Shard | Inner chunk codestreams, then the shard index (VOL-I-8) | `application/octet-stream` |

- **VOL-I-2** The group `zarr.json` holds (`VOL-U-6`, `VOL-U-7`, `VOL-U-13`):
  - `attributes.ome.version` = `"0.5"`, and one `multiscales` entry. The axes are `z`, `y`, `x`
    (`type` `space`, `unit` `millimeter`). A colour store adds the axis `c` (`type` `channel`)
    first. Each stored level has one dataset (`path` `"0"`, `"1"`, ...) with a `scale` and a
    `translation` in mm. `type` is `"mean"`.
  - For a level with the factors `f` (relative to level 0) and the level 0 spacing `s`, on each
    axis: `scale = s * f` and `translation = s * (f - 1) / 2`. The origin is the centre of voxel 0
    of level 0. The `c` axis has scale 1 and translation 0.
  - `attributes.dicom`: `StudyInstanceUID`, `SeriesInstanceUID`, `FrameOfReferenceUID`,
    `ImageOrientationPatient`, `ImagePositionPatient` (of voxel 0), `slices` (one
    `{SOPInstanceUID, frame}` for each z index), `RescaleSlope`, `RescaleIntercept`,
    `PhotometricInterpretation`, `BitsAllocated`, `BitsStored`, `HighBit`, `PixelRepresentation`,
    `sourceKey` (VOL-I-10), `volume` (the `{n}` of the store) and `volumeCount`.
  - z increases along the cross product of the row and the column direction cosines of
    `ImageOrientationPatient`. y follows the column direction and x follows the row direction.
- **VOL-I-3** Each array `zarr.json` has `chunk_key_encoding` `default` with the separator `/`,
  `fill_value` 0, `dimension_names` (`z`, `y`, `x`, with `c` first for colour), and one
  `sharding_indexed` codec with `index_codecs` = `bytes` (little endian) and `crc32c`, and
  `index_location` `end` (`VOL-U-9`).
  - `data_type` is `uint8` for 8-bit data and `uint16` for 16-bit data. JPEG-LS has no signed
    mode, so the store keeps a signed sample as its 16-bit (or 8-bit) pattern. A reader applies
    `PixelRepresentation`, `BitsStored` and `HighBit` of `attributes.dicom`, as for a DICOM
    frame (`VOL-U-4`, `VOL-U-7`).

### Levels

- **VOL-I-4** The level plan comes from the voxel spacing (`VOL-U-10`):
  - Each step halves an axis when its spacing is less than the largest spacing divided by
    sqrt(2). When no axis qualifies, the step halves all three axes.
  - A halved axis of odd size rounds up, so the last row, column or slice stays.
  - The plan adds levels while the largest axis of the level is at least the chunk size (64),
    and while the largest factor is at most 32.
  - The store keeps level 0, and each level with a factor product of 8 or more. A level with a
    smaller product (for example the first 2 x 2 x 1 step of thick slices) feeds the next level
    only.
  - A coarse level is a box average of the finer level: equal weights, the average of the true
    values (BitsStored, HighBit, PixelRepresentation applied), `Math.round`, and the samples
    that `PixelPaddingValue` marks are left out. A box with only padding samples gives the
    padding value. A colour level averages each channel.

### Chunks and shards

- **VOL-I-5** The shard shape follows a voxel budget of 64 x 512 x 512 = 16,777,216 voxels
  (`SHARD_VOXEL_BUDGET`). A colour store counts voxels, not samples (`VOL-U-10`).
  - Each side of the shard is a whole number of inner chunks, and the shard is clamped to the
    level (rounded up to whole inner chunks).
  - The shard covers the y-x plane first: the number of inner chunks in x and in y grows, as
    square as possible, while the product stays in the budget. Then z takes the rest of the
    budget.
  - A level that fits in the budget is one shard, so one file.
  - Example, a near-isotropic CT of 2464 x 512 x 512 voxels (z, y, x): level 0 has shards of
    64 x 512 x 512 (39 files). Level 1 (1232 x 256 x 256) has shards of 256 x 256 x 256
    (5 files). Level 2 (616 x 128 x 128) and each coarser level is one file. With 7 `zarr.json`
    files, the store has 55 files. A test checks this example (`chunkPacking.jest.mjs`).
- **VOL-I-6** The inner chunk is 64 x 64 x 64 (`--zarr-chunk-size` changes it), clamped to the
  level. A level of at most 2 x 64^3 voxels is one inner chunk with the shape of the level.
  Zarr uses a regular chunk grid, so an edge chunk has the full chunk shape. The writer puts the
  fill value 0 in the voxels outside the level. The array `shape` gives the true size.

### Codecs

- **VOL-I-7** The inner codec chains (`VOL-U-4`, `VOL-U-9`):

  | Data | Chain | Codestream |
  |---|---|---|
  | Grayscale, `z-minor` | `transpose` [1,0,2], `reshape` [[0,1],[2]], `jpegls` {near: 0} | One JPEG-LS image, 64 wide, 4096 rows (row y*64+z) |
  | Grayscale, `plane-major` | `reshape` [[0,1],[2]], `jpegls` {near: 0} | One JPEG-LS image, 64 wide, 4096 rows (row z*64+y) |
  | RGB, `plane-major` | `transpose` [1,2,3,0], `reshape` [[0,1],[2],[3]], `jpegxl` | One JPEG XL image, 64 wide, 4096 rows, 3 interleaved samples |

  - A grayscale level uses `z-minor` when its slice spacing is at most sqrt(2) times its larger
    in-plane spacing, and `plane-major` in the other cases. Each level selects its own chain.
  - The JPEG-LS encoder is CharLS through `@cornerstonejs/dicom-codec` (`NEAR` 0). The
    codestream has no SPIFF header.
  - The JPEG XL encoder is `@cornerstonejs/codec-libjxl` 1.2.0: lossless, effort 7, a bare
    codestream. The `jpegxl` configuration follows the closed set of the open zarr-extensions
    PR #70: `lossless` true, `distance` 0, `effort` 7, `decodingspeed` 0, `photometric` `rgb`,
    `primaries` `srgb`, `transfer` `srgb`, `bitspersample` 8, `usecontainer` false.
  - The names `jpegls` and `reshape` are not in the Zarr core. `jpegxl` is an open proposal.
    zarr-python 3.4.2 has no `reshape` codec. A reader must register these three codecs.

### Shard format

- **VOL-I-8** A shard file is the Zarr v3 `sharding_indexed` format (`VOL-U-9`):
  - The codestreams of the inner chunks, in C order of the inner chunk grid of the shard.
  - Then the index: one pair (offset, nbytes) of little-endian uint64 for each inner chunk, in
    C order. An inner chunk outside the level has offset = nbytes = 2^64 - 1.
  - Then the CRC32C (Castagnoli) of the index, as a little-endian uint32.
  - A reader gets the index with one suffix range request (the last 16 x n + 4 bytes), and then
    one range request for each inner chunk.

### Write, source key and discovery

- **VOL-I-9** The writer reads each frame once, in z order, and keeps one slab of one inner chunk
  depth for each level. The writer holds the encoded chunks of a shard until the last slab of the
  shard. The writer writes the shards and the array `zarr.json` files first, and the group
  `zarr.json` last. Before a new store, the writer deletes the old `volumes/` directory
  (`VOL-U-3`, `VOL-U-13`).
- **VOL-I-10** `sourceKey` is the SHA-256 (hex) of the sorted lines `{SOPInstanceUID}/{frame}` of
  all frames of the series. The command skips a store with the same key, unless `--force` is
  given. The command replaces a store with a different key (`VOL-U-3`, `VOL-U-13`).
- **VOL-I-11** After the store, the command writes `(0009,10E0) UR ZarrVolumeURI` =
  `series/{seriesUID}/volumes/1/zarr.json` (relative to the study) into the metadata of each
  instance, under the private creator `RadicalImaging` (block `(0009,0010)`, VR `LO`). Then the
  command calls `seriesSummary` with `{ force: true }`, so that the series metadata gets the
  attribute (`VOL-U-12`). `transcode` also calls `seriesSummary` with `{ force: true }`, so that
  the series metadata gets the new transfer syntax.

### Eligibility and frames

- **VOL-I-12** `buildSeriesGeometry` applies `VOL-U-5`. It reads the position, the orientation
  and the rescale values of each frame (from the per-frame functional groups, then the shared
  functional groups, then the instance). An absent `RescaleSlope` is 1 and an absent
  `RescaleIntercept` is 0. The values must be equal for all frames. Colour must be
  `SamplesPerPixel` 3, `PhotometricInterpretation` `RGB`, `BitsAllocated` 8.
- **VOL-I-13** The writer decodes each frame with the decoder of `static-wado-creator`
  (`codecFrame.decodeFrameToBytes`). A native RGB frame with `PlanarConfiguration` 1 is planar.
  The writer converts the other RGB frames (interleaved) to planar. The writer does not change
  `frames/` (`VOL-U-11`).

### Web server

- **VOL-I-14** The route `/studies/:studyUID/series/:seriesUID/volumes/{*path}` uses
  `volumeFileRequest` (`VOL-U-14`). The controller sets `application/json` for a name that ends
  in `/zarr.json`, and `application/octet-stream` for the other names. A request with a `Range`
  header gets a `206` response from the range handler of `byteRangeRequest.mjs`. The range
  handler accepts `start-end`, `start-` and the suffix form `-length`, and reads only the bytes
  of the range. A range that the file cannot satisfy gets `416` with `Content-Range: bytes */{size}`.
  A `Range` header that does not parse, and a request with no `Range` header, go to the static
  file handler.
- **VOL-I-15** `resolveUnderRoot` resolves each request path under the DICOMweb root. A path with
  a `..` segment (also percent-encoded), a backslash, or a NUL gets `404` (`VOL-U-14`).

## Tests

- `zarrStore.jest.mjs`: a synthetic grayscale volume (both chains) and a synthetic RGB volume.
  The writer writes the store. A small reader in the test parses each shard index, checks the
  CRC32C, decodes each inner chunk, undoes the chain, and compares level 0 voxel for voxel with
  the source, edge chunks included (`VOL-I-6`, `VOL-I-7`, `VOL-I-8`).
- `chunkPacking.jest.mjs`: the level plan (`VOL-I-4`) and the shard example (`VOL-I-5`).
- `volumeEligibility.jest.mjs`: the eligibility rules, with the rescale rule (`VOL-I-12`).
- `byteRangeRequest.jest.mjs` (web server): a suffix range of a shard and the `416` ranges
  (`VOL-I-14`), and the paths that leave the root (`VOL-I-15`).
- `volumeStoreCommand.jest.mjs`: the first run tags each instance and the series metadata, and a
  rerun does not rewrite the store (`VOL-I-10`, `VOL-I-11`).
- Outside CI: a Python script opens a store with zarr-python 3.4.2, reads each level, and compares
  each level with the source frames and with a box average that the script computes.
