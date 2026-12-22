/** dbVolumeKept of DELETE /api/bots/:id: the managed database volume a delete left. */
export interface KeptVolume {
  volume: string;
  /** False when Docker did not say whether the volume is there. */
  confirmed: boolean;
  /** The vault holds what a new install under the same name needs to open it. */
  loadEnvs: boolean;
}

export function readKeptVolume(raw: unknown): KeptVolume | undefined {
  const v = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  if (typeof v.volume !== 'string' || !v.volume) return undefined;
  return { volume: v.volume, confirmed: v.confirmed === true, loadEnvs: v.loadEnvs === true };
}

/** The sentence about it, for the delete's success text in dbm and in the terminal application. */
export function keptVolumeText(kept: KeptVolume | undefined, keepEnv: boolean): string {
  if (!kept) return '';
  const start = kept.confirmed
    ? `. Its database stays in the Docker volume ${kept.volume}`
    : `. Can't confirm that its database volume ${kept.volume} is still there: Docker did not answer`;
  if (kept.loadEnvs) return `${start}. To use it again, install the bot under the same name and press Ctrl+L (Load envs) on the Name field of the install form`;
  if (!kept.confirmed) return start;
  return keepEnv
    ? `${start}; a new install does not open it by itself`
    : `${start}; this delete did not keep the database password`;
}
