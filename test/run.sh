#!/bin/sh
# usage: sh test/run.sh local|turso
cd "$(dirname "$0")/.." || exit 1
D=$(mktemp -d); export PORT=3111 ADMIN_PASSWORD=adminpass1 DATA_DIR=$D/data
if [ "$1" = turso ]; then
  node -e "const m=require('./test/mock-hrana');require('fs').mkdirSync('$D/data');const {DatabaseSync}=require('node:sqlite');new DatabaseSync('$D/m.db').close();m('$D/m.db','tok123',3222).then(s=>{console.log('mock up');setInterval(()=>{},1e6)})" > $D/mock.log 2>&1 &
  MP=$!; sleep 1
  export TURSO_URL=http://127.0.0.1:3222 TURSO_TOKEN=tok123
fi
node server.js > $D/srv.log 2>&1 & SP=$!
sleep 3
node test/e2e.js; BASE=http://localhost:$PORT node test/e2e2.js; BASE=http://localhost:$PORT node test/support.js; echo "--- server log"; head -8 $D/srv.log
kill $SP $MP 2>/dev/null
