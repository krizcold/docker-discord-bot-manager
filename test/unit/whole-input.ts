/** What the manager puts before a command that is fed a whole dump file on stdin (childStdin.ts wholeInput), written out here. */
export const WHOLE = ['sh', '-c', '"$@"; r=$?; cat >/dev/null; exit $r', 'sh'];
