/**
 * The check of a manager image between its build and its start, for the self-update.
 * update.sh, setup.sh and update.ps1 take the same check and sentences from image-check.sh; a test compares the two.
 */

/** Run by sh in the image's own folder (/app), so an empty file of the image cannot stand in for the check. */
export const IMAGE_CHECK = `bad() { echo damaged; exit 1; }
[ -s dist/index.js ] || bad
empty=$(find dist -type f -name \\*.js -size 0c) || exit 2
case $empty in ?*) bad ;; esac
empty=$(find node_modules -type f -name package.json -size 0c) || exit 2
case $empty in ?*) bad ;; esac
node --check dist/index.js 2>/dev/null
case $? in 0) echo whole ;; 1) bad ;; *) exit 2 ;; esac`;

export const IMAGE_DAMAGED = "The image just built holds empty or damaged files, which a hard stop of the machine during an earlier build can leave in Docker's build cache, so it is built once more without the cache...";
export const IMAGE_STILL_DAMAGED = 'The image built once more without the cache holds empty or damaged files too.';
export const IMAGE_REBUILD_FAILED = 'The image just built holds empty or damaged files, and the build without the cache failed.';
export const IMAGE_UNCHECKED = "The check of the manager's image could not run to its end, so it can't be confirmed that the image's files are whole.";
export const IMAGE_KEPT = "Nothing was recreated or started, so this run changed nothing about a manager that was running. Check that Docker answers and that this machine's disk has free space and no errors, then try again.";

export function imageCheckArgs(image: string): string[] {
  return ['run', '--rm', '--network', 'none', '--entrypoint', 'sh', image, '-c', IMAGE_CHECK];
}

/** null when the check gave no verdict, which never counts as whole. */
export function imageVerdict(run: { status: number; stdout: string }): 'whole' | 'damaged' | null {
  const said = run.stdout.trim();
  if (said === 'damaged') return 'damaged';
  return said === 'whole' && run.status === 0 ? 'whole' : null;
}
