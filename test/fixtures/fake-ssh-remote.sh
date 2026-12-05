#!/usr/bin/env bash
# fake-ssh.sh, with the remote command in its own session, as on a real box: killing the local box-exec's process
# group leaves the remote side to notice the closed connection, as sshd's would.
while [[ $# -gt 0 ]]; do
  case "$1" in
    -J|-o|-p|-i|-l) shift 2 ;;
    -*) shift ;;
    *) break ;;
  esac
done
shift
exec setsid bash -c "$*"
