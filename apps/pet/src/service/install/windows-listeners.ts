import { dlopen, FFIType, ptr } from "bun:ffi";
import { join } from "node:path";
import { messages } from "../../ui/messages.ts";
import { serviceError } from "../errors.ts";
import { windowsSystemRoot } from "./process.ts";

const NO_ERROR = 0;
const ERROR_INSUFFICIENT_BUFFER = 122;
/** `TCP_TABLE_OWNER_PID_LISTENER`: listening sockets only, each with its owning process id. */
const OWNER_PID_LISTENER = 3;
/** The table can grow between the call that reports its size and the call that fills it. */
const MAX_ATTEMPTS = 5;
/** Room for listeners that appear between those two calls. */
const SPARE_ROWS = 16;

/** Byte layout of one row; both tables start with a DWORD row count. */
interface TableLayout { family: number; rowBytes: number; portOffset: number; pidOffset: number }
/** `MIB_TCPROW_OWNER_PID`. */
const IPV4: TableLayout = { family: 2, rowBytes: 24, portOffset: 8, pidOffset: 20 };
/** `MIB_TCP6ROW_OWNER_PID`. */
const IPV6: TableLayout = { family: 23, rowBytes: 56, portOffset: 20, pidOffset: 52 };
const HEADER_BYTES = 4;

function openLibrary() {
  // The full path keeps a same-named DLL in the program or working folder from being loaded.
  return dlopen(join(windowsSystemRoot(), "System32", "iphlpapi.dll"), {
    GetExtendedTcpTable: {
      args: [FFIType.ptr, FFIType.ptr, FFIType.i32, FFIType.u32, FFIType.u32, FFIType.u32], returns: FFIType.u32,
    },
  });
}
let library: ReturnType<typeof openLibrary> | null = null;

function readTable(layout: TableLayout): Uint8Array {
  library ??= openLibrary();
  const size = new Uint32Array(1);
  let table = new Uint8Array(HEADER_BYTES);
  let status = NO_ERROR;
  for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
    size[0] = table.byteLength;
    status = library.symbols.GetExtendedTcpTable(ptr(table), ptr(size), 0, layout.family, OWNER_PID_LISTENER, 0);
    if (status === NO_ERROR) return table;
    if (status !== ERROR_INSUFFICIENT_BUFFER) break;
    table = new Uint8Array(size[0] + SPARE_ROWS * layout.rowBytes);
  }
  throw serviceError("PORT_OWNER_UNKNOWN", messages.installService.ownerLookupFailed(status));
}

/** Owning process ids of the rows for `port`. A table shorter than its own row count is unreadable, not empty. */
export function ownersInTable(table: Uint8Array, layout: TableLayout, port: number): number[] {
  const view = new DataView(table.buffer, table.byteOffset, table.byteLength);
  const rows = view.getUint32(0, true);
  if (HEADER_BYTES + rows * layout.rowBytes > table.byteLength)
    throw serviceError("PORT_OWNER_UNKNOWN", messages.installService.ownerLookupUnreadable);
  const owners: number[] = [];
  for (let row = 0; row < rows; row++) {
    const start = HEADER_BYTES + row * layout.rowBytes;
    // The port is the first two bytes of its DWORD, in network byte order.
    if (view.getUint16(start + layout.portOffset, false) === port) owners.push(view.getUint32(start + layout.pidOffset, true));
  }
  return owners;
}

/** Every process listening on the TCP port over IPv4 or IPv6, from the Windows listener table. */
export function windowsListeningOwners(port: number): Set<number> {
  // Checked on every call, not only when the library is first opened.
  windowsSystemRoot();
  return new Set([IPV4, IPV6].flatMap((layout) => ownersInTable(readTable(layout), layout, port)));
}

export const TABLE_LAYOUTS = { IPV4, IPV6 } as const;
