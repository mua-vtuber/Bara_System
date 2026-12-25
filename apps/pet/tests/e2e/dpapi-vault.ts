import { dlopen, FFIType, ptr, read, toArrayBuffer, type Pointer } from "bun:ffi";
import { join } from "node:path";
import { windowsSystemRoot } from "../../src/service/install/process.ts";
import type { HostVault } from "../../src/shared/contracts.ts";

/** `CRYPTPROTECT_UI_FORBIDDEN`: fail instead of waiting for a dialog nobody can answer. */
const UI_FORBIDDEN = 0x1;
/** x64/arm64 `DATA_BLOB`: DWORD cbData, 4 bytes of padding, then the pbData pointer. */
const BLOB_BYTES = 16;
const BLOB_DATA_OFFSET = 8;

type DpapiCall = "CryptProtectData" | "CryptUnprotectData";

const signature = {
  args: [FFIType.ptr, FFIType.ptr, FFIType.ptr, FFIType.ptr, FFIType.ptr, FFIType.u32, FFIType.ptr],
  returns: FFIType.i32,
} as const;

function openLibraries() {
  const system32 = join(windowsSystemRoot(), "System32");
  return {
    crypt32: dlopen(join(system32, "crypt32.dll"), { CryptProtectData: signature, CryptUnprotectData: signature }),
    kernel32: dlopen(join(system32, "kernel32.dll"), { LocalFree: { args: [FFIType.ptr], returns: FFIType.ptr } }),
  };
}
let libraries: ReturnType<typeof openLibraries> | null = null;

/** Calls Windows DPAPI in this process, in the current-user scope. The tests seal and open values hundreds of
 * times, and starting one `powershell.exe` per call cost about 2.5 seconds each. */
function dpapi(call: DpapiCall, input: Uint8Array): Uint8Array {
  const { crypt32, kernel32 } = libraries ??= openLibraries();
  // `ptr` refuses an empty buffer; cbData still says 0 bytes.
  const data = input.byteLength > 0 ? input : new Uint8Array(1);
  const source = new DataView(new ArrayBuffer(BLOB_BYTES));
  source.setUint32(0, input.byteLength, true);
  source.setBigUint64(BLOB_DATA_OFFSET, BigInt(ptr(data)), true);
  const target = new Uint8Array(BLOB_BYTES);
  if (crypt32.symbols[call](ptr(source), null, null, null, null, UI_FORBIDDEN, ptr(target)) === 0)
    throw new Error("Windows DPAPI operation failed");
  const address = read.ptr(ptr(target), BLOB_DATA_OFFSET) as Pointer;
  try {
    const length = read.u32(ptr(target), 0);
    return length === 0 ? new Uint8Array() : new Uint8Array(toArrayBuffer(address, 0, length).slice(0));
  } finally { kernel32.symbols.LocalFree(address); }
}

/** Test storage holds only actual DPAPI ciphertext. No mock vault or plaintext fallback. */
export class DpapiVault implements HostVault {
  private readonly encrypted = new Map<string, Uint8Array>();
  async get(key: string): Promise<string | null> {
    const sealed = this.encrypted.get(key);
    return sealed ? new TextDecoder().decode(dpapi("CryptUnprotectData", sealed)) : null;
  }
  async set(key: string, value: string): Promise<void> {
    this.encrypted.set(key, dpapi("CryptProtectData", new TextEncoder().encode(value)));
  }
  async delete(key: string): Promise<void> { this.encrypted.delete(key); }
}
