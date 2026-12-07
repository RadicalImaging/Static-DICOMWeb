#!/bin/bash
# Builds the DICOMweb tree and the two federated layouts of one dataset.
# usage: FEDBENCH=<dir> run.sh <name> <source dir>...
set -e
cd "$(dirname "$0")/../../.."
B=${FEDBENCH:?set FEDBENCH to the benchmark directory}; N=$1; shift
D=$B/$N/dicomweb
rm -rf "$B/$N"; mkdir -p "$B/$N"
CD="bun packages/create-dicomweb/bin/createdicomweb.mjs"
FM="node --max-old-space-size=16000 packages/federated-metadata/bin/federatedmetadata.mjs"
$CD create -q --dicomdir "$D" "$@" > "$B/$N/create.log" 2>&1
for s in $(ls "$D/studies" | grep -v -e index.json -e "^temp$"); do
  $CD series -q --force --dicomdir "$D" "$s" >> "$B/$N/meta.log" 2>&1
  $CD study -q --force --dicomdir "$D" "$s" >> "$B/$N/meta.log" 2>&1
done
$FM create --dicomdir "$D" --output "$B/$N/fed" > "$B/$N/fed.log" 2>&1
$FM create --layout single --dicomdir "$D" --output "$B/$N/single" > "$B/$N/single.log" 2>&1
