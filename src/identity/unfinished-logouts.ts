import { readJson, type DeviceStorage } from '../storage/device-storage.js';
import { STORAGE_KEYS } from '../storage/keys.js';

/**
 * A logout() from when it's called until it's done: who is signing out, if known, and when
 * it was called (epoch ms).
 */
export type UnfinishedLogout = { id: string; subject?: string; at: number };

/**
 * The logouts under way in any tab, saved so that whichever page signs someone in next can
 * finish those whose page closed. Each has a key of its own, so tabs logging out at the
 * same moment can't overwrite each other's.
 */
export class UnfinishedLogouts {
  constructor(
    private readonly storage: DeviceStorage,
    private readonly namespace: string,
  ) {}

  list(): UnfinishedLogout[] {
    const prefix = this.keyOf('');
    return this.storage.keys(prefix).flatMap((key) => {
      const id = key.slice(prefix.length);
      // Another namespace's: this one's, with a port after it.
      if (id.includes(':')) {
        return [];
      }
      const saved = readJson(this.storage, key) as Partial<UnfinishedLogout> | null;
      return typeof saved?.at === 'number'
        ? [{ subject: saved.subject, at: saved.at, id }]
        : [];
    });
  }

  /** Adds `logout`, or replaces what was saved of it. */
  save({ id, subject, at }: UnfinishedLogout): void {
    this.storage.setItem(this.keyOf(id), JSON.stringify({ subject, at }));
  }

  remove(id: string): void {
    this.storage.removeItem(this.keyOf(id));
  }

  private keyOf(id: string): string {
    return STORAGE_KEYS.unfinishedLogout(this.namespace, id);
  }
}
