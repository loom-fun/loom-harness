#!/usr/bin/env bash
# A stand-in for ssh in tests: drops the options and the destination and runs the remote command on this machine
# (rsync -e uses it the same way).
while [[ $# -gt 0 ]]; do
  case "$1" in
    -J|-o|-p|-i|-l) shift 2 ;;
    -*) shift ;;
    *) break ;;
  esac
done
shift
exec bash -c "$*"
