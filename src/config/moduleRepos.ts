/** The rules for a module repository given at the install: the form checks them before the create, the route before it saves. */

export interface ModuleRepoEntry {
  name: string;
  url: string;
  branch: string;
  githubToken?: string;
}

/** One form for the addresses of one repository; a bot may store the address without its .git or its SSH form. */
export function repoKey(repo: { url: string; branch: string }): string {
  const url = repo.url.trim().replace(/^git@github\.com:/, 'https://github.com/').replace(/\/+$/, '').replace(/\.git$/, '');
  return `${url} ${repo.branch}`;
}

/** Why these entries cannot be saved, or null. */
export function moduleReposRefusal(repos: ModuleRepoEntry[]): string | null {
  const seen = new Set<string>();
  for (const r of repos) {
    if (!r.name || !r.url) return 'A module repository needs a name and an address.';
    if (/\/(tree|blob)\//.test(r.url)) return `The address of the module repository ${r.name} has /tree/ or /blob/ in it. Give the address of the repository alone; the branch has its own field.`;
    // The address is shown and logged; a token belongs in the field that is encrypted.
    if (/\/\/[^/]*@/.test(r.url)) return `The address of the module repository ${r.name} has a login in it. Leave it out of the address and put a token in the Token field.`;
    const key = repoKey(r);
    if (seen.has(key)) return `The module repository ${r.name} is in the list twice, with the same address and branch.`;
    seen.add(key);
  }
  return null;
}
