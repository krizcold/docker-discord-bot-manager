/** Where the manager's local socket is when MANAGER_SOCKET does not name one; the manager and dbm both read it. */
export const MANAGER_SOCKET_DEFAULT = { path: '/run/dbm/manager.sock' };

export function managerSocketPath(env: NodeJS.ProcessEnv = process.env): string {
  return env.MANAGER_SOCKET || MANAGER_SOCKET_DEFAULT.path;
}
