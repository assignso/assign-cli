/** Internal vault port. Only the credential-owning process may instantiate this adapter. */
export interface MacOSSecrets {
  get(options: { service: string; name: string }): Promise<string | null>;
  set(options: { service: string; name: string; value: string }): Promise<void>;
  delete(options: { service: string; name: string }): Promise<boolean>;
}

export interface StoredCredential {
  access_token: string;
  refresh_token: string;
  expires_at: string;
}

export class CredentialStoreError extends Error {
  constructor(readonly code: "unavailable" | "not-found" | "invalid") {
    super(code === "invalid" ? "Stored CLI credential is invalid" :
      code === "not-found" ? "CLI credential not found" : "OS credential vault unavailable");
    this.name = "CredentialStoreError";
  }
}

function credential(value: unknown): StoredCredential {
  if (!value || typeof value !== "object") throw new CredentialStoreError("invalid");
  const item = value as Record<string, unknown>;
  if (typeof item.access_token !== "string" || !item.access_token ||
      typeof item.refresh_token !== "string" || !item.refresh_token ||
      typeof item.expires_at !== "string" ||
      !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/.test(item.expires_at) ||
      !Number.isFinite(Date.parse(item.expires_at)) || item.expires_at.startsWith("0001-01-01T00:00:00")) {
    throw new CredentialStoreError("invalid");
  }
  return { access_token: item.access_token, refresh_token: item.refresh_token, expires_at: item.expires_at };
}

// go-keyring v0.2.8 writes Base64 on macOS and still reads its earlier hex format.
const goKeyringBase64Prefix = "go-keyring-base64:";
const goKeyringHexPrefix = "go-keyring-encoded:";

function decodeKeychainValue(value: string): string {
  const trimmed = value.trim();
  if (trimmed.startsWith(goKeyringBase64Prefix)) {
    const encoded = trimmed.slice(goKeyringBase64Prefix.length).replace(/[\r\n]/g, "");
    const decoded = Buffer.from(encoded, "base64");
    if (decoded.toString("base64") !== encoded) throw new CredentialStoreError("invalid");
    return new TextDecoder("utf-8", { fatal: true }).decode(decoded);
  }
  if (trimmed.startsWith(goKeyringHexPrefix)) {
    const encoded = trimmed.slice(goKeyringHexPrefix.length);
    if (!/^(?:[a-f\d]{2})+$/i.test(encoded)) throw new CredentialStoreError("invalid");
    return new TextDecoder("utf-8", { fatal: true }).decode(Buffer.from(encoded, "hex"));
  }
  // Early TypeScript candidates stored the schema-1 JSON directly.
  return value;
}

export class MacOSCredentialStore {
  constructor(
    private readonly secrets: MacOSSecrets,
    private readonly format: "json" | "go-keyring" = "json",
  ) {}

  private key(host: string) {
    // Host is already selected/validated by the caller. Do not normalize existing account keys.
    return { service: "Assign CLI", name: host };
  }

  async load(host: string): Promise<StoredCredential> {
    let encoded: string | null;
    try { encoded = await this.secrets.get(this.key(host)); }
    catch { throw new CredentialStoreError("unavailable"); }
    if (encoded === null) throw new CredentialStoreError("not-found");
    try {
      const item = JSON.parse(this.format === "go-keyring" ? decodeKeychainValue(encoded) : encoded);
      if (item?.schema !== 1) throw new CredentialStoreError("invalid");
      return credential(item);
    } catch { throw new CredentialStoreError("invalid"); }
  }

  async save(host: string, value: StoredCredential): Promise<void> {
    const json = JSON.stringify({ schema: 1, ...credential(value) });
    const encoded = this.format === "go-keyring"
      ? goKeyringBase64Prefix + Buffer.from(json, "utf8").toString("base64")
      : json;
    try { await this.secrets.set({ ...this.key(host), value: encoded }); }
    catch { throw new CredentialStoreError("unavailable"); }
  }

  async delete(host: string): Promise<void> {
    try { await this.secrets.delete(this.key(host)); }
    catch { throw new CredentialStoreError("unavailable"); }
  }
}

export function createMacOSCredentialStore(secrets: MacOSSecrets): MacOSCredentialStore {
  return new MacOSCredentialStore(secrets, "go-keyring");
}

/** Lazy native binding: importing fixtures never loads or reads the user's vault. */
export async function nativeMacOSCredentialStore(): Promise<MacOSCredentialStore> {
  if (process.platform !== "darwin") throw new CredentialStoreError("unavailable");
  try {
    const { secrets } = await import("bun");
    return createMacOSCredentialStore(secrets);
  } catch { throw new CredentialStoreError("unavailable"); }
}
