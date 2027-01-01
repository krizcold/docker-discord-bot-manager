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

/** The module repositories of a request, or why they are refused. `takes`: the bot's app asks for them; `bot`: the name of the bot. */
export function readFirstRepos(given: unknown, takes: boolean, bot: string): { repos: ModuleRepoEntry[] } | { status: 400 | 409; error: string } {
  if (!takes) return { status: 409, error: `${bot} takes no module repositories at its first start.` };
  const text = (v: unknown): v is string | undefined => v === undefined || typeof v === 'string';
  if (!Array.isArray(given) || given.some(r => !r || typeof r !== 'object' || ![r.name, r.url, r.branch, r.githubToken].every(text))) {
    return { status: 400, error: 'repositories must be a list of { name, url, branch, githubToken }.' };
  }
  const repos: ModuleRepoEntry[] = given.map(r => ({
    name: (r.name ?? '').trim(), url: (r.url ?? '').trim(), branch: (r.branch ?? '').trim() || 'main', ...(r.githubToken ? { githubToken: r.githubToken } : {}),
  }));
  const error = moduleReposRefusal(repos);
  return error ? { status: 400, error } : { repos };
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
