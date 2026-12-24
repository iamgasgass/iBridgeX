#!/bin/sh
# iBridgeX's Companion @VERSION@ for macOS. Started with
#
#   curl -fsSL https://iamgasgass.github.io/iBridgeX/companion.sh | sh
#
# It downloads companion.pl, checks it is the one this script was published
# with, and runs it with macOS's own Perl. Nothing is installed; what it keeps
# is in ~/Library/Application Support/iBridgeX. Ctrl-C stops it.

main() {
  set -eu
  site="${IBRIDGEX_SITE:-https://iamgasgass.github.io/iBridgeX}"
  sum=@SHA256@
  if [ "$(uname -s)" != Darwin ] && [ -z "${IBRIDGEX_SITE:-}" ]; then
    echo "iBridgeX's Companion runs on macOS." >&2
    exit 1
  fi
  if [ "$(id -u)" = 0 ] && [ -z "${IBRIDGEX_SITE:-}" ]; then
    echo "Run it as yourself, without sudo." >&2
    exit 1
  fi
  if [ -n "${IBRIDGEX_HOME:-}" ]; then home=$IBRIDGEX_HOME; else home="$HOME/Library/Application Support/iBridgeX"; fi
  umask 077
  mkdir -p "$home"
  new="$home/companion.pl.$$"
  trap 'rm -f "$new"' EXIT
  curl -fsSL --retry 2 "$site/companion.pl?$sum" -o "$new"
  got=$(shasum -a 256 "$new" | cut -d ' ' -f 1)
  if [ "$got" != "$sum" ]; then
    echo "The download isn't the published version. If iBridgeX was updated just now, try again in a few minutes." >&2
    exit 1
  fi
  mv -f "$new" "$home/companion.pl"
  trap - EXIT
  export IBRIDGEX_HOME="$home" IBRIDGEX_SITE="$site"
  exec perl "$home/companion.pl" </dev/null
}

# In a function, so a download cut short runs nothing.
main
