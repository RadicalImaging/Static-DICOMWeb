# Implementation documents

This directory holds the implementation requirements: how the code applies the design
requirements of a specification in [`docs/specs/`](../specs/README.md). An implementation
document also holds the cause of a defect, the tests, the deployment guidance, and the order
of delivery.

An implementation document does not add a user requirement or a design requirement. If an
implementation item needs a new rule, add the rule to the specification first.

You can change an implementation requirement freely when a better approach appears. Record
the change in the implementation document.

| Implementation | Prefix | Specification |
| --- | --- | --- |
| [Series index rebuild](series-index-rebuild.md) | `SQR-I` | [Updates of derived data](../specs/derived-data-updates.md) |
| [Lambda DICOMweb proxy](lambda-proxy.md) | `PRX-IMP` | [Lambda DICOMweb proxy](../specs/lambda-proxy.md) |
| [Zarr volume store](volume-store.md) | `VOL-I` | [Zarr volume store](../specs/volume-store.md) |
| [Frame renditions and transcode](alternate-renditions.md) | `ALT-I` | [Frame renditions and transcode](../specs/alternate-renditions.md) |
| [Command line tools](command-line-tools.md) | `CLI-I` | [Results of the command line tools](../specs/command-line-tools.md) |
| [Federated display-set metadata](federated-metadata.md) (draft) | `FED-I` | [Federated display-set metadata](../specs/federated-metadata.md) |
