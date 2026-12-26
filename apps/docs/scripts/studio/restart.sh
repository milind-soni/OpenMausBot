#!/bin/zsh
# Starts the studio again in the background and waits until its page answers. STUDIO=name for a second one.
# The first run builds the app's page (app.mjs), a minute or two; after that a start takes a few seconds.
cd "${0:A:h}/../../../.." && dir=.omb-scratch/studio${STUDIO:+-$STUDIO} && mkdir -p $dir && log=$dir/launch.log
[[ -f $dir/handle.json ]] && kill -INT $(node -p "JSON.parse(require('fs').readFileSync('$dir/handle.json')).pid") 2>/dev/null && sleep 1
rm -f $dir/handle.json; : > $log
[[ -n $DEV ]] || node apps/docs/scripts/studio/app.mjs || exit 1
nohup node apps/docs/scripts/studio/launch.mjs > $log 2>&1 &
for _ in {1..720}; do [[ -f $dir/handle.json ]] && break; sleep .25; done
head -12 $log; [[ -f $dir/handle.json ]]
