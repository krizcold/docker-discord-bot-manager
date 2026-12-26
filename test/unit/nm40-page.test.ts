
import { describe, expect, it } from 'vitest';
import { DECOMMISSION_LINES, decommissionOutcome } from '../../src/cli/tui/dbtext';

const NOTE = "DATA_BACKEND was removed from this instance's env vars, so the manager now reads it as a files bot. What the bot runs on at its next start depends on its own settings in its data folder, which the manager can't confirm.";
// decommissionFleetDb's warning when the env store refused the URL's delete (nm40-decom.test.ts T12): it ends with no period.
const WARNING = "The database env pins DATA_BACKEND_URL could not be removed (EACCES: permission denied, open 'storage.json.tmp'); delete them in the Env editor";

describe('NM40 T15: the terminal appends the env note to the decommission answer', () => {
  it('success, warning and no answer', () => {
    expect(decommissionOutcome({ ok: true, value: { success: true, dumpFile: 'd.dump', envNote: NOTE } }))
      .toEqual({ ok: true, text: `Database decommissioned; safety dump kept: d.dump. ${NOTE}` });
    expect(decommissionOutcome({ ok: true, value: { success: true, envNote: NOTE } }))
      .toEqual({ ok: true, text: `Database decommissioned; no dump was taken (its volume no longer existed - an earlier attempt's dump, if any, is in the backups list). ${NOTE}` });
    expect(decommissionOutcome({ ok: true, value: { success: true, dumpFile: 'd.dump', warning: WARNING, envNote: NOTE } }))
      .toEqual({ ok: false, text: `Database decommissioned; safety dump kept: d.dump. ${WARNING}. ${NOTE}` });
    expect(decommissionOutcome({ ok: true, value: { success: true, dumpFile: 'd.dump' } }))
      .toEqual({ ok: true, text: 'Database decommissioned; safety dump kept: d.dump.' });
    expect(decommissionOutcome({ ok: null } as any).ok).toBeNull();
  });

  it('NM152: a database that did not exist: the question and the answer say why there is no dump', () => {
    expect(DECOMMISSION_LINES.join(' ')).toContain('No dump is taken when the server itself answers that it holds no database of that name and no other one, since there is nothing to dump.');
    const none = 'Database decommissioned; the server held no database of that name, so there was nothing to dump.';
    expect(decommissionOutcome({ ok: true, value: { success: true, noDatabase: true } })).toEqual({ ok: true, text: none });
    expect(decommissionOutcome({ ok: true, value: { success: true, noDatabase: true, warning: WARNING, envNote: NOTE } })).toEqual({ ok: false, text: `${none} ${WARNING}. ${NOTE}` });
  });
});
