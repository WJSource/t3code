// oxlint-disable effecttsgo/node-builtin-import -- Local AES-256-GCM fallback for ad-hoc/unsigned macOS builds where Keychain safeStorage is unavailable.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import * as Electron from "electron";
import * as HostProcess from "@t3tools/shared/HostProcess";

const electronSafeStorageErrorFields = {
  cause: Schema.Defect(),
};

export class ElectronSafeStorageAvailabilityError extends Schema.TaggedError<ElectronSafeStorageAvailabilityError>()(
  "ElectronSafeStorageAvailabilityError",
  {
    ...electronSafeStorageErrorFields,
  },
) {
  override get message(): string {
    return "Electron safe storage failed to check encryption availability.";
  }
}

export class ElectronSafeStorageEncryptError extends Schema.TaggedError<ElectronSafeStorageEncryptError>()(
  "ElectronSafeStorageEncryptError",
  {
    ...electronSafeStorageErrorFields,
  },
) {
  override get message(): string {
    return "Electron safe storage failed to encrypt a string.";
  }
}

export class ElectronSafeStorageDecryptError extends Schema.TaggedError<ElectronSafeStorageDecryptError>()(
  "ElectronSafeStorageDecryptError",
  {
    ...electronSafeStorageErrorFields,
  },
) {
  override get message(): string {
    return "Electron safe storage failed to decrypt a string.";
  }
}

export const ElectronSafeStorageError = Schema.Union([
  ElectronSafeStorageAvailabilityError,
  ElectronSafeStorageEncryptError,
  ElectronSafeStorageDecryptError,
]);
export type ElectronSafeStorageError = typeof ElectronSafeStorageError.Type;

export class ElectronSafeStorage extends Context.Service<
  ElectronSafeStorage,
  {
    readonly isEncryptionAvailable: Effect.Effect<boolean, ElectronSafeStorageAvailabilityError>;
    readonly encryptString: (
      value: string,
    ) => Effect.Effect<Uint8Array, ElectronSafeStorageEncryptError>;
    readonly decryptString: (
      value: Uint8Array,
    ) => Effect.Effect<string, ElectronSafeStorageDecryptError>;
    readonly selectedStorageBackend: Effect.Effect<Option.Option<string>>;
  }
>()("@t3tools/desktop/electron/ElectronSafeStorage") {}

const LOCAL_FALLBACK_MAGIC = Buffer.from("T3F1", "ascii");

const getOrCreateLocalKey = (): Buffer => {
  const userData = Electron.app.getPath("userData");
  const keyPath = NodePath.join(userData, "local-safe-storage.key");
  if (NodeFS.existsSync(keyPath)) {
    const existing = NodeFS.readFileSync(keyPath);
    if (existing.length === 32) {
      return existing;
    }
  }
  NodeFS.mkdirSync(userData, { recursive: true });
  const key = NodeCrypto.randomBytes(32);
  NodeFS.writeFileSync(keyPath, key, { mode: 0o600 });
  return key;
};

const encryptWithLocalKey = (value: string): Uint8Array => {
  const key = getOrCreateLocalKey();
  const iv = NodeCrypto.randomBytes(12);
  const cipher = NodeCrypto.createCipheriv("aes-256-gcm", key, iv);
  const encrypted = Buffer.concat([cipher.update(value, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return Buffer.concat([LOCAL_FALLBACK_MAGIC, iv, tag, encrypted]);
};

const decryptWithLocalKey = (payload: Buffer): string => {
  const key = getOrCreateLocalKey();
  const iv = payload.subarray(4, 16);
  const tag = payload.subarray(16, 32);
  const ciphertext = payload.subarray(32);
  const decipher = NodeCrypto.createDecipheriv("aes-256-gcm", key, iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString("utf8");
};

const isNativeSafeStorageAvailable = (): boolean => {
  try {
    return Electron.safeStorage.isEncryptionAvailable();
  } catch {
    return false;
  }
};

/** @public */
export const make = Effect.gen(function* () {
  const platform = yield* HostProcess.Platform;

  return ElectronSafeStorage.of({
    isEncryptionAvailable: Effect.try({
      try: () => {
        if (isNativeSafeStorageAvailable()) return true;
        getOrCreateLocalKey();
        return true;
      },
      catch: (cause) => new ElectronSafeStorageAvailabilityError({ cause }),
    }),
    encryptString: Effect.fn("ElectronSafeStorage.encryptString")(function (value) {
      return Effect.try({
        try: () =>
          isNativeSafeStorageAvailable()
            ? Electron.safeStorage.encryptString(value)
            : encryptWithLocalKey(value),
        catch: (cause) => new ElectronSafeStorageEncryptError({ cause }),
      });
    }),
    decryptString: Effect.fn("ElectronSafeStorage.decryptString")(function (value) {
      return Effect.try({
        try: () => {
          const buf = Buffer.from(value);
          if (buf.length >= 32 && buf.subarray(0, 4).equals(LOCAL_FALLBACK_MAGIC)) {
            return decryptWithLocalKey(buf);
          }
          return Electron.safeStorage.decryptString(buf);
        },
        catch: (cause) => new ElectronSafeStorageDecryptError({ cause }),
      });
    }),
    selectedStorageBackend: Effect.sync(() => {
      if (platform !== "linux") {
        return Option.none();
      }
      try {
        return Option.fromNullishOr(Electron.safeStorage.getSelectedStorageBackend());
      } catch {
        return Option.none();
      }
    }),
  });
});

export const layer = Layer.effect(ElectronSafeStorage, make);
