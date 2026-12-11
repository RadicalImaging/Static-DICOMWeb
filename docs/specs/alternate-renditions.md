# Specification: frame renditions and the transcode of the primary frames

Status: draft. The pull request #130 adds the frame renditions and `transcode`.

## Scope

The `alternates` operation of `createdicomweb` can write more copies of the frames of a study
next to `frames/`. Each copy is a rendition: the same frames in a different encoding, or at a
lower resolution. The `transcode` operation of `createdicomweb` replaces the primary `frames/`
with a smaller lossless encoding. The volume store (`alternates --zarr`) has its own
specification: [Specification: Zarr volume store of a series](volume-store.md).

This specification holds the user requirements (prefix `ALT-U`). Change a user requirement only
when it describes the behaviour wrongly, or when the intended user-facing behaviour changes. An
implementation that is inconvenient is never a reason to change a user requirement.

The implementation requirements (prefix `ALT-I`) are in
[Implementation: frame renditions and transcode](../implementation/alternate-renditions.md). Each
implementation requirement cites the user requirements that it satisfies.

## User requirements

### Frame renditions

- **ALT-U-1** The user runs `createdicomweb alternates <studyUID>` on a DICOMweb tree that
  `createdicomweb create` wrote. The user selects one or more renditions with these options:

  | Option | Rendition | Transfer syntax | Content |
  | --- | --- | --- | --- |
  | `--jls` | `jls/` | `1.2.840.10008.1.2.4.80` | Full resolution, JPEG-LS lossless |
  | `--jls-thumbnail` | `jlsThumbnail/` | `1.2.840.10008.1.2.4.80` | Rows and columns divided by 4, JPEG-LS lossless |
  | `--htj2k` | `htj2k/` | `1.2.840.10008.1.2.4.202` | Full resolution, HTJ2K lossless, RPCL progression order |
  | `--htj2k-lossy` | `htj2kLossy/` | `1.2.840.10008.1.2.4.203` | Full resolution, HTJ2K lossy |

  The option `--series-uid <uid>` limits the command to one series.
- **ALT-U-2** A client gets frame `{n}` of a rendition at
  `studies/{study}/series/{series}/instances/{instance}/{rendition}/{n}`. The response has the
  same `multipart/related` form as `frames/{n}`, and gives the transfer syntax of the table in
  ALT-U-1. A client that reads `frames/` can read a rendition when it changes only the path.
- **ALT-U-3** The lossless renditions hold the same stored values as `frames/`. The
  `htj2kLossy/` rendition is not lossless. A user must not use `htj2kLossy/` for a diagnosis that
  needs the exact values.
- **ALT-U-4** The command does not change `frames/`. A rendition frame that exists is not
  written again, unless the user gives `--force`, or unless the frame in `frames/` changed after
  the command wrote the rendition frame. The pixel data of an instance must not change. A second
  store of an instance with different pixel data is an error. Each rewrite of `frames/` makes the
  next run write the renditions again. A recode of the instance (for example `transcode`)
  rewrites `frames/`. A second store of the same instance also rewrites `frames/`. When the new
  copy of an instance has fewer frames, the frames after the new frame count stay in `frames/`
  and in the renditions. The command does not detect a change that keeps an older file time, for
  example a restore from a backup. Use `--force` after such a change.
- **ALT-U-5** The renditions are for grayscale frames only. The command logs each instance that
  it cannot encode, and the reason, and continues. Such an instance does not change the exit
  code. The exit code is 1 when the command cannot write a rendition of an instance that it can
  encode (CLI-U1 of [Results of the command line tools](command-line-tools.md)).

### Reduced renditions

- **ALT-U-6** A reduced rendition (`jlsThumbnail/`, and the thumbnail that `mkdicomweb
  --alternate-thumbnail` writes) shows the average of each block of the frame, not one sample of
  each block. Fine structure thus does not make false patterns in the reduced image. This is a
  change from earlier releases: the reduced renditions of a tree that an earlier release wrote
  have different values.
- **ALT-U-7** A reduced rendition averages the real pixel values. Padding (`PixelPaddingValue`)
  does not change the average of a block that also holds image pixels. A segmentation label map
  keeps a label of the block, and never gets a label that is not in the block.

### Transcode of the primary frames

- **ALT-U-8** The user runs `createdicomweb transcode <studyUID>` to replace the uncompressed
  grayscale `frames/` of a study with JPEG-LS lossless (`1.2.840.10008.1.2.4.80`). The option
  `--series-uid <uid>` limits the command to one series. The frames hold the same stored values
  after the transcode. A client sees the new transfer syntax in the metadata of the instance and
  of the series.
- **ALT-U-9** `transcode` does not change a colour instance, or an instance that is already
  compressed. When `transcode` cannot encode all frames of an instance, the frames of that
  instance stay as they were. When `transcode` stops during the replacement of the frames of an
  instance (for example, the process crashes), the next run of `transcode` completes the
  replacement or puts the old frames back. No instance stays without frames. The exit code is 1
  when `transcode` cannot read or encode an instance (CLI-U1).
