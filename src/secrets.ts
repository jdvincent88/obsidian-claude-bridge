/**
 * At-rest encryption for the settings that are credentials.
 *
 * Obsidian persists plugin settings to `.obsidian/plugins/<id>/data.json` as
 * plain JSON, so anything secret in there is readable by every process that can
 * read the vault, and rides along into any sync or backup of it. The fields in
 * SECRET_FIELDS are therefore encrypted with Electron's safeStorage before they
 * are written — DPAPI on Windows, Keychain on macOS, libsecret/kwallet on Linux.
 * The ciphertext is bound to the current OS user account, so a copy of
 * data.json taken to another machine or user yields nothing.
 *
 * In memory the settings object always holds plaintext; encryption happens only
 * on the way to disk. Callers elsewhere in the plugin are unaffected.
 *
 * safeStorage is a main-process API which Obsidian exposes to the renderer on
 * `electron.remote`. It is reached through `window.require` rather than an
 * import because `electron` is external to the bundle and untyped here.
 *
 * If safeStorage is unavailable the value is deliberately written in the clear
 * rather than dropped: losing someone's key to a platform quirk is worse than
 * the status quo, and the settings tab reports which mode is in effect.
 */

/** Settings fields holding credentials. Encrypted at rest, plaintext in memory. */
export const SECRET_FIELDS = ["apiKey", "mcpToken"] as const;
export type SecretField = (typeof SECRET_FIELDS)[number];

/** Human labels, used in the notice shown when a value cannot be decrypted. */
export const SECRET_LABELS: Record<SecretField, string> = {
  apiKey: "Anthropic API key",
  mcpToken: "MCP bridge token",
};

/** Name of the encrypted twin of a secret field as stored in data.json. */
export const encFieldName = (field: SecretField): string => `${field}_enc`;

interface SafeStorage {
  isEncryptionAvailable(): boolean;
  encryptString(plain: string): Uint8Array;
  decryptString(cipher: Buffer): string;
}

function safeStorage(): SafeStorage | null {
  try {
    const req = (window as unknown as { require?: (m: string) => any }).require;
    const ss = req?.("electron")?.remote?.safeStorage;
    return ss && typeof ss.isEncryptionAvailable === "function" ? (ss as SafeStorage) : null;
  } catch {
    return null;
  }
}

/** Whether secrets will actually be encrypted on the next save. */
export function isEncryptionAvailable(): boolean {
  try {
    return safeStorage()?.isEncryptionAvailable() === true;
  } catch {
    return false;
  }
}

function encryptValue(plain: string): string | null {
  try {
    const ss = safeStorage();
    if (!ss?.isEncryptionAvailable()) return null;
    return Buffer.from(ss.encryptString(plain)).toString("base64");
  } catch {
    return null;
  }
}

function decryptValue(b64: string): string | null {
  try {
    const ss = safeStorage();
    if (!ss?.isEncryptionAvailable()) return null;
    return ss.decryptString(Buffer.from(b64, "base64"));
  } catch {
    return null;
  }
}

export interface LoadResult {
  /** Fields whose ciphertext was present but unreadable on this machine. */
  failed: SecretField[];
  /** Ciphertext for those fields, carried so a later save cannot destroy it. */
  preserved: Partial<Record<SecretField, string>>;
  /** A plaintext secret was found on disk and should be re-saved encrypted. */
  needsMigration: boolean;
}

/**
 * Turn the raw contents of data.json into plaintext settings.
 *
 * `raw` is mutated in place: `*_enc` blobs are removed and their decrypted
 * values written back onto the plain field, so the result can be merged
 * straight over DEFAULT_SETTINGS.
 */
export function fromPersisted(raw: Record<string, unknown>): LoadResult {
  const failed: SecretField[] = [];
  const preserved: Partial<Record<SecretField, string>> = {};
  let needsMigration = false;

  for (const field of SECRET_FIELDS) {
    const encKey = encFieldName(field);
    const blob = raw[encKey];
    const plain = typeof raw[field] === "string" ? (raw[field] as string) : "";

    // The blob never belongs in the live settings object either way.
    delete raw[encKey];

    if (typeof blob === "string" && blob) {
      const dec = decryptValue(blob);
      if (dec === null) {
        // Wrong OS user, restored backup, or safeStorage down. Blank the live
        // value but keep the ciphertext so the next save cannot overwrite it —
        // it may well be readable again on the machine that wrote it.
        failed.push(field);
        preserved[field] = blob;
        raw[field] = "";
      } else {
        raw[field] = dec;
      }
      continue;
    }

    // No ciphertext: either a pre-encryption install or a save made while
    // safeStorage was unavailable. Upgrade it in place if we now can.
    if (plain && isEncryptionAvailable()) needsMigration = true;
  }

  return { failed, preserved, needsMigration };
}

/**
 * Build the object to write to data.json, with secrets encrypted.
 *
 * `preserved` carries ciphertext that could not be decrypted this session; it
 * is written back untouched so that an unreadable credential is never silently
 * destroyed by an unrelated settings change.
 */
export function toPersisted(
  settings: Record<string, unknown>,
  preserved: Partial<Record<SecretField, string>> = {},
): Record<string, unknown> {
  const out: Record<string, unknown> = { ...settings };

  for (const field of SECRET_FIELDS) {
    const encKey = encFieldName(field);
    const plain = typeof settings[field] === "string" ? (settings[field] as string) : "";
    delete out[encKey];

    if (plain) {
      const enc = encryptValue(plain);
      if (enc) {
        out[encKey] = enc;
        out[field] = ""; // plaintext twin stays empty on disk
      } else {
        out[field] = plain; // no safeStorage — keep working, in the clear
      }
      continue;
    }

    const kept = preserved[field];
    if (kept) {
      out[encKey] = kept;
      out[field] = "";
      continue;
    }

    out[field] = "";
  }

  return out;
}
