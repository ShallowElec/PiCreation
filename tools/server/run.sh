#!/bin/sh
# Keeps the PiCreation server running where nothing else does: `run.sh serve --root <dir> …` in its install.
# `picreation-server update` replaces app/ and never this file, so it only runs the run.sh of the version in place,
# app/run.sh, in this same process, which signals reach.
exec "$(dirname -- "$(readlink -f -- "$0")")/app/run.sh" "$@"
