#!/usr/bin/env bash
# loom_submit stage step for qwen4 (laptop side, docs/submit.md): put a commit's package on the box, once per commit.
#
# The staged dir DEST holds pkg/ (the package at COMMIT, weights linked in from PARAM_SRC, not copied), scripts/ (the
# gates at COMMIT) and submit/ (this recipe's bench and gate adapters, from this directory). DEST/.loom-staged holds the
# commit; a dir that already has it is left alone, so the champion is staged once. Every copy lands in DEST.part first and
# is renamed at the end, so a broken transfer never looks staged.
#
#   stage.sh ssh --ssh "SSH COMMAND PREFIX" --commit SHA --dest DIR --param-src DIR [--tokenizer FILE] [--repo DIR]
#       a Linux box over ssh: git archive | ssh tar -x. SSH COMMAND PREFIX is how this laptop reaches the box,
#       e.g. "ssh -o BatchMode=yes mybox".
#   stage.sh cli --ship "SHIP CMD" --exec "EXEC CMD" --src DIR --commit SHA --dest DIR --param-src DIR [--tokenizer FILE] [--repo DIR]
#       a Windows machine driven by a lab CLI: SHIP CMD checks the commit out into DIR on the machine ({repo} and
#       {commit} are filled in), EXEC CMD runs a PowerShell script read from stdin there.
#
# Exit 0 staged (or already staged); non-zero with the reason otherwise (a stage failure is a compile-class failure of
# the candidate only when the commit itself is broken; a transfer failure is infra).
set -euo pipefail

mode="${1:-}"; shift || true
repo=.; commit=""; dest=""; param=""; tok=""; sshcmd=""; ship=""; execcmd=""; src=""; paths="pkg scripts"
while [ $# -gt 0 ]; do
  case "$1" in
    --repo) repo="$2"; shift 2 ;;
    --commit) commit="$2"; shift 2 ;;
    --dest) dest="$2"; shift 2 ;;
    --param-src) param="$2"; shift 2 ;;
    --tokenizer) tok="${2-}"; shift; [ $# -gt 0 ] && shift ;;
    --ssh) sshcmd="$2"; shift 2 ;;
    --ship) ship="$2"; shift 2 ;;
    --exec) execcmd="$2"; shift 2 ;;
    --src) src="$2"; shift 2 ;;
    --paths) paths="$2"; shift 2 ;;
    *) echo "stage.sh: unknown argument $1" >&2; exit 2 ;;
  esac
done
here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
[ -n "$commit" ] && [ -n "$dest" ] && [ -n "$param" ] || { echo "stage.sh: --commit, --dest and --param-src are required" >&2; exit 2; }
commit="$(git -C "$repo" rev-parse --verify "$commit^{commit}")"

case "$mode" in
ssh)
  [ -n "$sshcmd" ] || { echo "stage.sh ssh: --ssh is required" >&2; exit 2; }
  q() { printf "'%s'" "${1//\'/\'\\\'\'}"; }
  # shellcheck disable=SC2086
  if $sshcmd "test \"\$(cat $(q "$dest")/.loom-staged 2>/dev/null)\" = $commit"; then
    echo "STAGED $commit at $dest (cached)"; exit 0
  fi
  part="$dest.part"
  # shellcheck disable=SC2086,SC2046
  git -C "$repo" archive --format=tar "$commit" $paths | $sshcmd "rm -rf $(q "$part") && mkdir -p $(q "$part") && tar -xf - -C $(q "$part")"
  # shellcheck disable=SC2086
  tar -C "$here" -cf - qwen4_abba.py qwen4_gate.py | $sshcmd "mkdir -p $(q "$part/submit") && tar -xf - -C $(q "$part/submit")"
  # shellcheck disable=SC2086
  $sshcmd "set -e; cd $(q "$part"); rm -rf pkg/parameter; ln -s $(q "$param") pkg/parameter; \
    if [ -n $(q "$tok") ] && [ ! -e pkg/tokenizer.json ]; then ln -s $(q "$tok") pkg/tokenizer.json; fi; \
    echo $commit > .loom-staged; rm -rf $(q "$dest"); mv $(q "$part") $(q "$dest")"
  echo "STAGED $commit at $dest"
  ;;
cli)
  [ -n "$ship" ] && [ -n "$execcmd" ] && [ -n "$src" ] || { echo "stage.sh cli: --ship, --exec and --src are required" >&2; exit 2; }
  ps() { printf "'%s'" "${1//\'/\'\'}"; }
  # shellcheck disable=SC2086
  if printf '%s\n' "if ((Get-Content -ErrorAction SilentlyContinue (Join-Path $(ps "$dest") '.loom-staged')) -eq '$commit') { exit 0 } else { exit 1 }" | $execcmd >/dev/null; then
    echo "STAGED $commit at $dest (cached)"; exit 0
  fi
  shipcmd="${ship//\{repo\}/$repo}"; shipcmd="${shipcmd//\{commit\}/$commit}"
  # shellcheck disable=SC2086
  $shipcmd
  b64() { base64 -w0 "$here/$1"; }
  # robocopy exits below 8 on success; the parameter junction is never followed (/XD), the weights stay where they are.
  # shellcheck disable=SC2086
  cat <<PS | $execcmd
\$ErrorActionPreference = 'Stop'
\$dest = $(ps "$dest"); \$part = "\$dest.part"; \$src = $(ps "$src")
# A junction is removed on its own first, so the recursive delete never walks into the weights.
function Remove-Staged(\$d) { if (Test-Path "\$d\\pkg\\parameter") { cmd /c rmdir "\$d\\pkg\\parameter" | Out-Null }; if (Test-Path \$d) { cmd /c rmdir /s /q "\$d" | Out-Null } }
Remove-Staged \$part
New-Item -ItemType Directory -Force -Path "\$part\\submit" | Out-Null
foreach (\$d in $(printf "'%s'," $paths | sed 's/,$//')) {
  robocopy "\$src\\\$d" "\$part\\\$d" /E /XD parameter /NFL /NDL /NJH /NJS /NP | Out-Null
  if (\$LASTEXITCODE -ge 8) { Write-Output "robocopy \$d failed (\$LASTEXITCODE)"; exit 1 }
}
[IO.File]::WriteAllBytes("\$part\\submit\\qwen4_abba.py", [Convert]::FromBase64String('$(b64 qwen4_abba.py)'))
[IO.File]::WriteAllBytes("\$part\\submit\\qwen4_gate.py", [Convert]::FromBase64String('$(b64 qwen4_gate.py)'))
cmd /c mklink /J "\$part\\pkg\\parameter" $(ps "$param") | Out-Null
if (\$LASTEXITCODE) { Write-Output "junction to the weights failed"; exit 1 }
\$tok = $(ps "$tok")
if (\$tok -and -not (Test-Path "\$part\\pkg\\tokenizer.json")) { cmd /c mklink /H "\$part\\pkg\\tokenizer.json" "\$tok" | Out-Null }
Set-Content -Path "\$part\\.loom-staged" -Value '$commit'
Remove-Staged \$dest
Rename-Item -Path \$part -NewName (Split-Path \$dest -Leaf)
Write-Output "STAGED $commit at \$dest"
exit 0
PS
  ;;
*)
  echo "usage: stage.sh ssh|cli ... (see the header)" >&2; exit 2 ;;
esac
