# check-status

This branch holds one file, `checks.json`: the latest result of each
scheduled or main-branch check in this repo. It is written by
`scripts/record-check.mjs` (on `main`) from a separate `record-status`
job, so the checks themselves stay read-only.

It exists so checks report to the daily sites brief instead of emailing
anyone. Never merge this branch into `main` and never edit it by hand.
