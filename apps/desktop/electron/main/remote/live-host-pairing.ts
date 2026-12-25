/** Executed under the deployment lock. Never start a second credential writer. */
export const LIVE_HOST_PAIRING = String.raw`
for file in "$pidfile" "$log" "$err" "$base/admin.lock"; do
  [ ! -L "$file" ] || die unsafe-state-file
  [ ! -e "$file" ] || [ -f "$file" ] || die unsafe-state-file
done
live=0
for file in "$base/admin.lock" "$pidfile"; do
  [ -s "$file" ] || continue
  pid=$(cat "$file") || die host-in-use
  case "$pid" in ''|*[!0-9]*|0) die host-in-use ;; esac
  if kill -0 "$pid" 2>/dev/null; then
    command_line=$(ps -ww -p "$pid" -o command= 2>/dev/null) || die host-process-unreadable
    [ -n "$command_line" ] || die host-process-unreadable
    case " $command_line " in
      *"/pi-host.js "*|*" pi-host.js "*) live=1 ;;
    esac
  fi
done
if [ "$live" = 1 ] || [ -S "$base/admin.sock" ]; then
  runtime="$base/current/bin/node"
  [ -x "$runtime" ] || runtime=$(command -v node) || die host-in-use
  # A stale socket may be reclaimed only if neither owner PID exists.
  result=0
  "$runtime" - "$base" <<'PI_LIVE' || result=$?
const fs = require('node:fs');
const base = process.argv[2];
const path = base + '/admin.sock';
function refuse() { process.exit(1); }
for (const dir of [require('node:path').dirname(base), base, path]) {
  const stat = fs.lstatSync(dir, { throwIfNoEntry: false });
  if (!stat || stat.uid !== process.getuid() || (stat.mode & 0o077) ||
      !(dir === path ? stat.isSocket() : stat.isDirectory())) refuse();
}
const socket = require('node:net').createConnection(path);
const timer = setTimeout(refuse, 5000);
let body = '';
socket.on('error', e => process.exit(e.code === 'ECONNREFUSED' ? 2 : 1));
socket.once('connect', () => socket.end(JSON.stringify({ op: 'pairing.issue' })));
socket.setEncoding('utf8').on('data', part => {
  body += part;
  if (body.length > 8192) refuse();
});
socket.once('end', () => {
  clearTimeout(timer);
  try {
    const { ok, live } = JSON.parse(body);
    if (!ok || live.ready.pairingProtocol !== 1 || !live.pairing.token) refuse();
    console.log('PI_HOST_BOOTSTRAP live');
    console.log('PI_HOST_READY ' + JSON.stringify(live.ready));
    console.log('PI_HOST_PAIRING_TOKEN ' + JSON.stringify(live.pairing));
  } catch { refuse(); }
});
PI_LIVE
  if [ "$result" = 0 ]; then step ok; exit 0; fi
  [ "$result" = 2 ] && [ "$live" = 0 ] || die host-in-use
fi
`;

/** Inspect the effective SQLite version including committed WAL pages before switching current. */
export const CHECK_HOST_SCHEMA = String.raw`
check_schema() {
  database="$HOME/.pi-desktop/pi.sqlite"
  [ -s "$database" ] || return 0
  result=0
  "$1" --no-warnings - "$database" "$MAX_SCHEMA" <<'PI_SCHEMA' || result=$?
try {
  const { DatabaseSync } = require('node:sqlite');
  const db = new DatabaseSync(process.argv[2], { readOnly: true });
  const { user_version } = db.prepare('PRAGMA user_version').get();
  db.close();
  if (!Number.isInteger(user_version)) process.exit(1);
  if (user_version > Number(process.argv[3])) process.exit(42);
} catch { process.exit(1); }
PI_SCHEMA
  [ "$result" != 42 ] || die database-too-new
  [ "$result" = 0 ] || die database-check-failed
}
`;
