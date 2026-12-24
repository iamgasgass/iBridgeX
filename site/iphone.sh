#!/bin/sh
# iBridgeX's Companion @VERSION@ for iPhone. Pasted into a-Shell or a-Shell mini:
#
#   curl -fsSL https://iamgasgass.github.io/iBridgeX/iphone.sh | sh
#
# It downloads companion.py, checks it is the one this script was published
# with, and runs it with a-Shell's own Python. What it keeps is in a-Shell's
# Documents, in .ibridgex.
#
# a-Shell's sh is dash: no exit (it could close the window), no heredoc (cat
# reads the terminal there), and Python on the last line, once all of this has
# been read.
SITE="${IBRIDGEX_SITE:-https://iamgasgass.github.io/iBridgeX}"
IN="${IBRIDGEX_HOME:-$HOME/Documents/.ibridgex}"
SUM=@SHA256@
if [ "$TERM_PROGRAM" != "a-Shell" ] && [ -z "$IBRIDGEX_SITE" ]; then
  echo "This line is for a-Shell, free on the App Store:"
  echo "open it on the iPhone and paste it there."
  echo "On a Mac use companion.sh instead."
else
  mkdir -p "$IN"
  rm -f "$IN/companion.new"
  curl -fsSL -o "$IN/companion.new" "$SITE/companion.py?$SUM"
  printf '%s\n' \
    'import hashlib, os, runpy, sys' \
    'folder, want = sys.argv[1:3]' \
    'new, ours = os.path.join(folder, "companion.new"), os.path.join(folder, "companion.py")' \
    'for path in (new, ours):' \
    '    try:' \
    '        with open(path, "rb") as f:' \
    '            good = hashlib.sha256(f.read()).hexdigest() == want' \
    '    except OSError:' \
    '        good = False' \
    '    if good:' \
    '        os.replace(path, ours)' \
    '        runpy.run_path(ours, run_name="__main__")' \
    '        break' \
    'else:' \
    '    print("The download is not the published version.\nCheck the connection. If iBridgeX was\nupdated just now, try again in a few minutes.")' \
    > "$IN/start.py"
  python3 "$IN/start.py" "$IN" "$SUM"
fi
