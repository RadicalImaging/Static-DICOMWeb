# Implementation: results of the command line tools

Status: CLI-I1 to CLI-I7 implemented.

This document applies the user requirements of
[Results of the command line tools](../specs/command-line-tools.md) (`CLI-U`) to the code.
You can change an implementation requirement (`CLI-I`) freely when a better approach appears.
Record the change in this document.

## Cause

Pull request #146 changed `dirScanner` (static-wado-util). An unreadable path now goes to
`options.onError`, and the scan continues. `mkdicomweb` (`StaticWado.js`) and the `lei`
command (`leiMain.mjs`) count that path as failed, but nothing set `process.exitCode`. Before
#146, the error stopped the process with exit code `1`. `mkdicomweb` also never set an exit
code for a file that is not DICOM.

With `--delete-failed`, `Failure()` (`resultsReport.ts`) called `unlinkSync` for each failed
path. For an unreadable directory, the call threw `EISDIR` (Linux) or `EPERM` (Windows), and
the import stopped. A file with a temporary `EIO` was deleted.

## § Implementation requirements

### CLI-I1. `mkdicomweb` (static-wado-creator)

- `Failure()` counts its calls in the property `count` of the function that it returns.
- `StaticWado.executeCommand` sets `process.exitCode = 1` when that count is above `0`. Only
  the CLI calls `executeCommand`. The SCP server (`DcmjsDimseScp.mjs`) uses `StaticWado`
  in-process and does not call `executeCommand`, so the server gets no exit code.
- `Failure()` gets the error as its fourth argument. With `deleteFailed`, it deletes the file
  only when the error has no `code`. A parse error has no `code`. A system error (`EACCES`,
  `EIO`, `ENOSPC`, `EISDIR`) has a `code`. The `onError` callback of `processFiles` gives the
  `lstat` or `readdir` error, so an unreadable path is never deleted.

### CLI-I2. The `lei` command (healthlake)

- `leiConvert` declares `n` with `let`. Before, the assignment to an undeclared variable threw
  a `ReferenceError` in strict ESM, and the command could not run.
- `leiConvert` catches the error of each file conversion and counts it as failed, because
  `dirScanner` logs a callback error and does not report it.
- `leiConvert` sets `process.exitCode = 1` when one or more paths failed.

### CLI-I3. The progress bar (static-wado-util)

`createProgressReporter` limits the filled part of the bar to its length. A failed path that
the first count did not see takes the processed count above the total. Before, `'-'.repeat()`
then threw a `RangeError`, and that error gave the exit code `1` by accident.

### CLI-I4. Options that repeat (static-wado-util)

An option definition with `repeat: true` gets the parser `repeatable` (`program/index.js`). A
commander variadic option (`<value...>`) also takes the arguments of the command, so no option
uses it (CLI-U3). `rejectExcessArguments` of a configuration makes an unused argument an error.
`deployConfig`, `dicomWebScpConfig` and `curieStoreConfig` set it. `mkdicomwebConfig` does not,
because its commands read undeclared arguments. The option has no effect on a command that takes a
list of arguments, so `studiesMain` compares each study with the names of the deployments.

### CLI-I5. `createdicomweb delete`

- `deleteStudyFiles` (create-dicomweb) does the delete. A server can call it. It prints no result:
  it returns the missing UIDs and the data that stays. `deleteMain` only prints that result.
- `planDelete` (static-wado-util) applies the selection rules of CLI-U4 for both commands. It
  counts the UIDs of the directories and of the index files, so a second run finds what an
  interrupted run removed (CLI-U5). A series with no instance is the rest of such a run. Local
  metadata that gives no UID can be corrupt, so that series stays.
- When no series with data is left, `deleteStudyFiles` sets the counts of the study to 0, because `studyMain`
  builds nothing for such a study. It writes `series/index.json` last, for a second run.
  When the delete also selects nothing, it changes no file.
- `deleteStudyFiles` deletes `series-singleton.json` and the study `index.json` first, then the data.
  `studyMain` then builds each missing file. The series `metadata` stays until the build,
  because it can be the only copy of the metadata of an instance.
- `removeVolumeStore` deletes the volume store and clears the volume URI of the instances.
- The command updates `studies/index.json` only when the file exists. It changes only the entry of
  its study (`keepOthers` of `indexSummary`).

### CLI-I6. `deploydicomweb delete`

- `deleteStudyObjects` (static-wado-util) does the delete and returns the same result. It needs only
  the operations of the store (`S3Ops`), and no command line option or deployment configuration, so
  a lambda can call it. `deleteDeploy` makes the `S3Ops`, and `deleteMain` prints the result.
- `deleteStudyObjects` changes the index objects first, and then deletes the data (CLI-U5, CLI-U6).
- `S3Ops.updateJson` writes with `If-Match`, and reads the object again after a `412` or `409`.
  An update of the studies list thus never loses the change of another writer.
- `S3Ops.deleteTree` deletes the object of the path before the objects below it, because a second
  run finds a UID only from the objects below it.
- A missing series index gives an error after the delete, because the counts stay wrong.
- `S3Ops.deleteTree` uses the prefix `<key>/` and the exact key, so UID `1.2` never matches
  `1.23`. `listPages` throws each error, and `S3Ops.dir` does not.
- The command needs the permissions `s3:ListBucket`, `s3:GetObject`, `s3:PutObject` and
  `s3:DeleteObject`.

### CLI-I7. The selection of the deployment

`selectDeployments` (`commonMain.mjs` of static-wado-deploy) applies CLI-U8 for all the commands.
A deployment is the default when it has `default: true`. Only a deployment with the group of the
command (`rootGroup` or `clientGroup`) can be used. Two defaults for one group are an error, and a
default without the group is an error. The `update` command takes only one deployment.

## Tests

1. `processFiles.jest.js`, "exits with 1 after an unreadable path" (CLI-U1). The real
   `executeCommand`, `processFiles` and `Failure` scan a directory with an unreadable file and
   a readable file. The exit code is `1`.
2. `processFiles.jest.js`, "deletes only a file with bad data for --delete-failed" (CLI-U2).
   One file is unreadable (`EACCES`), one file fails with a parse error, and one file fails
   with `EIO`. Only the file with the parse error is deleted.
3. `repeatOptions.jest.mjs` (CLI-U3), `planDelete.jest.mjs` (CLI-U4), `deleteStudyFiles.jest.mjs` and
   `deleteStudyObjects.jest.mjs` (CLI-U4 to CLI-U7). The last one uses an S3 client in memory.
4. `commonMain.jest.mjs` (CLI-U8).

A probe with `bun mkdicomweb instance -o out in`, where `in` holds a DICOM file, a file that is
not DICOM, and a directory that the user cannot read: the exit code is `1` with `--quiet`,
with `--quiet --delete-failed`, and with the progress bar. `--delete-failed` deleted only the
file that is not DICOM.
