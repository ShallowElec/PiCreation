#!/bin/sh
# Keeps `picreation-server serve …` running where nothing else does, as in a rented container without systemd: the
# install's run.sh runs this, app/run.sh, as `run.sh serve --root <dir> …`. A server that stopped for an update (exit
# 75) is started again at once, by the run.sh of the version now in place; one that failed, after 5 seconds; one stopped
# on purpose (exit 0, as after SIGTERM) is not. SIGTERM or SIGINT to this script is passed on to the server, which this
# script waits for, and ends both.
app=$(dirname -- "$(readlink -f -- "$0")")
child=
stopping=
stop() {
  stopping=1
  [ -n "$child" ] && kill -TERM "$child" 2>/dev/null
}
trap stop TERM INT
while :; do
  "$app/bin/picreation-server" "$@" &
  child=$!
  # A trapped signal ends `wait` early: wait again until the server has exited.
  status=0
  wait "$child" || status=$?
  while [ -n "$stopping" ] && kill -0 "$child" 2>/dev/null; do
    wait "$child" || true
  done
  [ -n "$stopping" ] && exit 0
  [ "$status" -eq 0 ] && exit 0
  # The update renamed this script's version away and put the new one at the same path; the same process goes on.
  [ "$status" -eq 75 ] && exec "$app/run.sh" "$@"
  echo "picreation-server exited with $status; starting it again in 5 seconds" >&2
  sleep 5
done
