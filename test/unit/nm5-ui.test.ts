
import { describe, expect, it } from 'vitest';

describe('W8: the switch notice check in the env editor (D38)', () => {
  it('a guided row for DATA_NOTICE_CHECK, shown for a Postgres backend, on and off, default on', async () => {
    const { findAppCapabilities } = await import('../../src/config/appCapabilities');
    const fields = findAppCapabilities('https://github.com/krizcold/fully-modular-discord-bot')?.wizardFields ?? [];
    const row = fields.find(f => f.key === 'DATA_NOTICE_CHECK');
    expect(row).toMatchObject({
      displayLabel: 'Switch Notice Check', group: 'Fleet', advanced: true, defaultValue: 'on',
      options: [{ value: 'on' }, { value: 'off' }], showWhen: { key: 'DATA_BACKEND', equals: 'postgres' },
      description: "on: before it uses its database, the bot reads the switch notices in its owner's DMs, and while it cannot read them it waits, says it can't confirm its database is the main, and DMs the owner once. off: when it cannot read them, the bot starts on the databases alone. Choose off only for a bot that cannot read its owner's DMs.",
    });
    expect(fields.findIndex(f => f.key === 'DATA_NOTICE_CHECK')).toBe(fields.findIndex(f => f.key === 'DATA_BACKEND_URL') + 1);
  });
});
