# local-self-think

DSH / dsh-go native self-thinking plugin. Keeps project goals, verbatim user messages, corrections and hard constraints across long sessions and context compaction.

## Install

Place this directory at $DSH_HOME/dsh-go/plugins/local-self-think and enable include:local-self-think via plugin manager, or run: dsh plugin --profile web add local-self-think

## Compaction

Automatic compaction uses dsh-live-compact (compaction-spine), configured with thresholdRatio: 0.541 in the profile cordis.patch.yml.
