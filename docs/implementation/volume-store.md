# Implementation: Zarr volume store

Status: draft. The pull request #130 adds the code in
`packages/create-dicomweb/lib/alternates/` (`volumeSeries.mjs`, `chunkStore.mjs`,
`chunkPacking.mjs`, `zarrFormat.mjs`, `jpegxlCodec.mjs`, `seriesGeometry.mjs`), in
`packages/create-dicomweb/lib/instance/readFramePixelData.mjs` (`frameFileStamp`), and in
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
  - `data_type` is `uint8` or `uint16` for unsigned data, and `int8` or `int16` for signed data
    (`PixelRepresentation` 1). A colour store is `uint8` (`VOL-U-9`).
  - The store keeps sample values. The writer applies `BitsStored`, `HighBit` and
    `PixelRepresentation` when it reads a frame (`storeValueModel` in `volumeSeries.mjs`). Thus
    a signed sample is sign-extended: `BitsStored` 12 data of -1000 is `int16` -1000 at every
    level. A reader does not apply these attributes again. `attributes.dicom` describes the
    stored values: `BitsStored` of the frames, and `HighBit` = `BitsStored` - 1
    (`VOL-U-4`, `VOL-U-7`, `VOL-U-9`).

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
  | Grayscale, `z-minor` | `transpose` [1,0,2], `reshape` [[0,1],[2]], `jpegls` (VOL-I-16) | One JPEG-LS image, 64 wide, 4096 rows (row y*64+z) |
  | Grayscale, `plane-major` | `reshape` [[0,1],[2]], `jpegls` (VOL-I-16) | One JPEG-LS image, 64 wide, 4096 rows (row z*64+y) |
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
  - `jpegxlCodec.mjs` calls `@cornerstonejs/codec-libjxl` 1.2.0 directly. The JPEG XL encoder
    of dicom-codec 1.1.6 resolves codec-libjxl 1.1.1.
- **VOL-I-16** The `jpegls` codec (a proposal of this repository for zarr-extensions) is an
  `array -> bytes` codec. It encodes a 2D array as one JPEG-LS codestream (ISO/IEC 14495-1) with
  no SPIFF header. The configuration has these fields (`VOL-U-4`, `VOL-U-9`):

  | Field | Value | Meaning |
  |---|---|---|
  | `near` | Integer, `0` in this store | The JPEG-LS `NEAR` parameter. `0` is lossless. |
  | `signed` | `"twos-complement"`, or absent | Absent: the samples are unsigned, and the array data type is `uint8` or `uint16`. `"twos-complement"`: the array data type is `int8` or `int16`. The encoder gives the two's complement bits of each sample to JPEG-LS as an unsigned sample of the same size. The decoder reads the decoded bits back as signed. |

  A reader rejects another field, or another value of `signed`. JPEG-LS has no signed samples,
  so the codec puts the sign in the configuration. With `near` 0 the bits come back unchanged.
- **VOL-I-17** A lossy encoding of signed data must not use `signed` `"twos-complement"`. The
  lossy error at the jump between -1 and 0 (bits `0xFFFF` and `0x0000`) is the full sample
  range. A lossy chain first adds the offset 2^(`BitsStored` - 1) (32768 for 16 bits, 2048 for
  12 bits), so that all values are positive. The chain records the offset with the registered
  zarr-extensions codecs, before the lossy codec:
  `cast_value` {`data_type`: `int32`}, then `scale_offset` {`offset`: -2^(`BitsStored` - 1)},
  then `cast_value` {`data_type`: `uint16`} (`uint8` for 8 bits). `scale_offset` computes in the
  data type of its input, so the first `cast_value` prevents an overflow of `int16`. The store has
  no lossy volume chain today, so no code applies this rule (`VOL-U-9`).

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
  depth for each stored level. A level that the store does not keep holds only the planes of one
  reduction (1 or 2). The writer holds the encoded chunks of a shard until the last slab of the
  shard. The writer writes the shards and the array `zarr.json` files first, and the group
  `zarr.json` last (`VOL-U-3`, `VOL-U-13`).
  - The writer writes the new store in `volumes.tmp/`. Then it renames `volumes/` to
    `volumes.old/`, renames `volumes.tmp/` to `volumes/`, and deletes `volumes.old/`. The tags of
    VOL-I-11 thus point to a missing file only between the two renames. When the second rename
    fails, the writer renames `volumes.old/` back to `volumes/`, and the command fails. The
    `transcode` command uses the same swap for `frames/`.
  - A crash between the two renames leaves no `volumes/`. Before the eligibility check, the
    writer calls `recoverReplaceDirectory`. When `volumes/` is missing and `volumes.tmp/` holds
    the group `zarr.json` of each of the `volumeCount` volumes that `1/zarr.json` declares, the
    writer renames `volumes.tmp/` to `volumes/`. Otherwise it deletes `volumes.tmp/` and renames
    `volumes.old/` back. A completed store has no `complete.json`, so the writer then writes the
    store again and tags the instances.
  - After the tags and `seriesSummary`, the writer writes `volumes/complete.json`:
    `{ sourceKey, volumeCount, taggedInstances }`. This file marks a complete store.
- **VOL-I-10** `sourceKey` is the SHA-256 (hex) of the sorted lines
  `{SOPInstanceUID}/{frame} {size}@{mtimeMs}` of all frames of the series. `{size}` and
  `{mtimeMs}` come from a `stat` of the file that holds the frame (`frameFileStamp`). A `stat` is
  cheaper than a hash of the instance metadata, and the instance metadata changes when VOL-I-11
  writes the tag. The first line is `format {STORE_FORMAT_VERSION} chunk {chunkSize}`, so a
  change of the store format (version 2: `HighBit` of the stored values) or of the chunk size
  makes the key different. The command skips the series only when `volumes/complete.json` has the same
  key, unless `--force` is given. The command replaces a store with a different key, or with no
  marker (`VOL-U-3`, `VOL-U-13`).
  - A store covers the whole series. A later change will store the series with federated
    metadata, so that a store can cover a part of a series. This change does not do that.
- **VOL-I-11** After the store, the command writes `(0009,10E0) UR ZarrVolumeURI` =
  `series/{seriesUID}/volumes/1/zarr.json` (relative to the study) into the metadata of each
  instance, under the private creator `RadicalImaging` (block `(0009,0010)`, VR `LO`). Then the
  command calls `seriesSummary` with `{ force: true }`, so that the series metadata gets the
  attribute (`VOL-U-12`).
  - When no instance metadata file gets the attribute, the series fails (`process.exitCode` 1,
    CLI-U1), and the command writes no `complete.json`. The next run writes the store again.
  - When the series is not eligible, the command deletes `volumes/`. It removes the attribute
    from each instance whose series metadata has the attribute, and calls `seriesSummary` with
    `{ force: true }` (`VOL-U-13`). `transcode` also calls `seriesSummary` with `{ force: true }`, so that
  the series metadata gets the new transfer syntax.

### Eligibility and frames

- **VOL-I-12** `buildSeriesGeometry` applies `VOL-U-5`. It reads the position, the orientation
  and the rescale values of each frame (from the per-frame functional groups, then the shared
  functional groups, then the instance). An absent `RescaleSlope` is 1 and an absent
  `RescaleIntercept` is 0. The values must be equal for all frames. `PixelSpacing` comes from
  the same sources (`readPixelSpacing`). It must be present, and equal for all frames within 1%
  of the smaller spacing. The voxel spacing is [column spacing, row spacing, slice spacing].
  Colour must be
  `SamplesPerPixel` 3, `PhotometricInterpretation` `RGB`, `BitsAllocated` 8.
  - The frames at one position sort by `InstanceNumber`, then by frame number, then by SOP
    Instance UID (`byFrameIndex`). Volume `{n}` takes frame `{n}` of each position. For an
    enhanced multi-frame series with one instance, this is the frame number order (`VOL-U-8`).
- **VOL-I-13** The writer decodes each frame with the decoder of `static-wado-creator`
  (`codecFrame.decodeFrameToBytes`). A native RGB frame with `PlanarConfiguration` 1 is planar.
  The writer converts the other RGB frames (interleaved) to planar. The writer does not change
  `frames/` (`VOL-U-11`).

### Web server

- **VOL-I-14** The route `/studies/:studyUID/series/:seriesUID/volumes/{*path}` uses
  `volumeFileRequest` (`VOL-U-14`). The controller sets `application/json` for a name that ends
  in `/zarr.json`, and `application/octet-stream` for the other names. A request with a `Range`
  header gets a `206` response from the range handler of `byteRangeRequest.mjs`. The range
  handler accepts `start-end`, `start-` and the suffix form `-length`, and streams only the
  bytes of the range (`fs.createReadStream` with `start` and `end`, and `Content-Length`). A range that the file cannot satisfy gets `416` with `Content-Range: bytes */{size}`.
  A `Range` header that does not parse, and a request with no `Range` header, go to the static
  file handler.
- **VOL-I-15** `resolveUnderRoot` resolves each request path under the DICOMweb root. A path with
  a `..` segment (also percent-encoded), a backslash, or a NUL gets `404`. The root itself is
  accepted, so `GET /dicomweb/` answers as before the check. A middleware of the studies router
  applies the check to each request, and the range handlers apply it again (`VOL-U-15`).

## Tests

- `zarrStore.jest.mjs`: a synthetic grayscale volume (both chains), a synthetic signed 12-bit
  volume, and a synthetic RGB volume. The writer writes the store. A small reader in the test
  parses each shard index, checks the CRC32C, decodes each inner chunk, undoes the chain, and
  compares level 0 voxel for voxel with the source, edge chunks included (`VOL-I-6`, `VOL-I-7`,
  `VOL-I-8`). The signed test checks `int16`, the `signed` field, and -1000 at level 0 and
  level 1 (`VOL-I-3`, `VOL-I-16`).
- `chunkPacking.jest.mjs`: the level plan (`VOL-I-4`) and the shard example (`VOL-I-5`).
- `volumeEligibility.jest.mjs`: the eligibility rules, with the rescale rule and the
  `PixelSpacing` rule, also from the per-frame functional groups (`VOL-I-12`).
- `replaceDirectory.jest.mjs`: the swap, the rollback of a failed swap, and the recovery after a
  crash between the two renames (`VOL-I-9`, `ALT-I-10`).
- `byteRangeRequest.jest.mjs` (web server): a suffix range of a shard and the `416` ranges
  (`VOL-I-14`), and the paths that leave the root (`VOL-I-15`). Each path test writes the file
  that the path names without the check, so each test fails when the check is removed.
- `volumeStoreCommand.jest.mjs`: the first run tags each instance and the series metadata and
  writes `complete.json`, a rerun does not rewrite the store, and a changed frame file makes the
  store stale. A series that becomes ineligible loses the store and the tags. A tree with no
  instance metadata fails and gets no marker (`VOL-I-9`, `VOL-I-10`, `VOL-I-11`). The same
  file tests that a changed frame file gets a new `jls/` frame (`ALT-I-5`).
- Outside CI: a Python script opens a store with zarr-python 3.4.2, reads each level, and compares
  each level with the source frames and with a box average that the script computes. Its `jpegls`
  codec reads the `signed` field.
