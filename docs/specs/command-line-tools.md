# Specification: results of the command line tools

Status: implemented for `createdicomweb`, `mkdicomweb` and the `lei` command of the
healthlake tools. The other tools are not checked (see "Known limitations").

## Scope

This specification states what a command line tool tells its caller about its inputs, how a
tool reads an option that repeats, and what the delete commands delete. An
input is a path on the command line, or a file in a directory of such a path. A caller is a
person, or a script that runs the tool. The specification applies to each tool of this
repository that reads inputs: `createdicomweb`, `mkdicomweb`, and the healthlake tools. CLI-U3
applies to each tool that has options that repeat, also `dicomwebscp`. CLI-U4 to CLI-U8 apply to
the delete commands and to `deploydicomweb`. No other requirement applies to a server, for example
`dicomwebserver` or `dicomwebscp`.

The specification has one requirement section:

- `§ User requirements` (prefix `CLI-U`) state what the caller of a tool must get. Change a
  user requirement only when it describes the behaviour wrongly, or when the intended
  user-facing behaviour changes.

The implementation requirements (prefix `CLI-I`) are not in this document. They are in
[`docs/implementation/command-line-tools.md`](../implementation/command-line-tools.md). An
implementation that is inconvenient is never a reason to change a user requirement.

[Updates of derived data](derived-data-updates.md) (SQR-U5) states the result of each file
for the upload commands `createdicomweb instance`, `create` and `stow`. Those commands also
follow this specification.

## § User requirements

- **CLI-U1. A failed input gives a non-zero exit code.** Each command line tool exits with a
  code that is not `0` when the tool did not process one or more of its inputs. An input path
  that does not exist, or that the tool cannot read, is an input that the tool did not
  process. A file that is not DICOM is also an input that the tool did not process. The tool
  continues with the other inputs, and reports each failed input.
- **CLI-U2. An option that deletes failed inputs deletes only bad data.** An option that
  deletes failed inputs, for example `--delete-failed`, deletes only a file that the tool read
  and could not store. The option never deletes a directory, or a path that the tool could not
  read. The option also keeps a file that failed because of a system error, for example
  `EIO`, or `ENOSPC` on the output storage. Such an error says nothing about the data of the
  file.
- **CLI-U3. An option takes one value each time, and repeats.** The caller gives an option with
  more than one value as `-d a -d b`. An argument after the value belongs to the command, so
  `deploydicomweb studies A -d prod B` deploys the studies A and B. The first value replaces the
  default values of the option. `deploydicomweb`, `dicomwebscp` and `curiestore` give an error for
  an argument that their command does not use. Before, `-d a b` gave two values: a script that uses this form must change to
  `-d a -d b`. `deploydicomweb studies` gives an error for a study that has the name of a
  deployment, and for `*` together with other studies.
- **CLI-U4. A delete command deletes only the data that the caller names.** `createdicomweb
  delete <studyUID>` deletes from a local tree, and `deploydicomweb delete <studyUID>` deletes
  from a deployment.
  - `--series` deletes each named series. `--all-series` deletes the whole study, with its
    bulkdata and its entry in the studies list.
  - `--instance` deletes each named instance. With `--instance`, the option `--series` names the
    series that the tool searches, and the tool does not delete that series.
  - A series that loses its last instance is deleted. A delete with `--instance` also deletes a
    series that it searches and that has no instance.
  - A study that loses its last series stays, with its bulkdata and its entry in the studies list.
    The entry shows no series. The tool tells the caller how to delete the rest: with
    `--all-series`, or with `--delete-empty-study` in addition to the other options.
  - A command with none of these options, or with `--all-series` and `--series` or
    `--instance`, gives an error and deletes nothing.
- **CLI-U5. After a delete, no query lists the deleted data.** The metadata, the index files and
  the counts of the series, of the study and of the studies list agree with the data that stays.
  The tool also deletes a thumbnail or a volume store that can show a deleted instance. When a
  delete stops before the end, the caller can run the same command again to complete it. A UID
  that the study does not have gives a non-zero exit code (CLI-U1). This includes a UID that the
  first run deleted. When the tool cannot update the counts, the exit code is also not `0`.
- **CLI-U6. The delete from a deployment needs no local copy.** `deploydicomweb delete` reads and
  changes only the deployment. With `--dry-run`, it changes nothing and lists the changes.
- **CLI-U7. The tool tells the caller which data stays.** The series of a study share the
  bulkdata of the study. A delete of a part of a study keeps the bulkdata, which can contain
  patient data, and the tool gives a warning. The tool also gives a warning when the metadata copies
  of `mkdicomweb` stay, because they have the patient data of the deleted instances.
  `--all-series` deletes the bulkdata and these copies.
- **CLI-U8. `deploydicomweb` never selects more than one deployment on its own.** The rule applies
  to each command that uploads to, retrieves from, or deletes from a deployment.
  - `-d` names each deployment. An unknown name gives an error, and the tool changes nothing.
  - Without `-d`, the tool uses the deployment that the configuration marks as the default. When
    the command cannot use that deployment, the tool gives an error.
  - Without `-d` and without a default, the tool uses the only deployment that the command can
    use. When there are more, the tool gives an error that lists their names, and changes nothing.
    Before, the tool used every deployment.

## Known limitations

- A delete is not safe while a server or a different tool writes the same study of a local tree.
- A cache in front of a deployment, for example CloudFront, can serve deleted objects until they
  expire. A bucket with versions keeps the old versions of the deleted objects.
- A delete of a part of a study does not change the `deduplicated/` and `instances/` directories
  that `mkdicomweb` uses. They hold patient data, and a later `mkdicomweb` run can make the deleted
  data again from them. `--all-series` does not find them when `--path-deduplicated` or
  `--path-instances` gave them a different name.
- `createdicomweb delete` gives an error for a study directory that is a link.
- `createdicomweb delete` gives an error, and deletes nothing, when it must build the metadata of
  a series again and an instance of that series has no directory. `mkdicomweb` can make such a
  series. The delete of the whole study has no such limit.
- The delete commands accept only a UID of digits and dots.
- A local delete of a whole study can stop after it deleted the study, and before it updated the
  studies list. Run the delete again with `--all-series` to remove the entry.
- The delete commands do not support a tree that `mkdicomweb` made with
  `--hash-study-uid-path`. They do not find the study. A local delete with `--all-series` then
  removes the entry of the study from the studies list, and keeps the data.
- The exit codes of `deploydicomweb` and of the `curiestore` commands other than `lei` are
  not checked against CLI-U1.
- The `healthlakestore` bin does not start, and `commonMain` does not wait for a deployment
  (issue #149).
