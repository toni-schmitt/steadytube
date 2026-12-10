import { dlopen, FFIType } from "bun:ffi";

const LOCK_EX_NB = 2 | 4; // POSIX LOCK_EX | LOCK_NB on macOS and Linux

type FlockFn = (fd: number, operation: number) => number;
let cachedFlockFn: FlockFn | null | undefined;

function getOsFlockFn(): FlockFn | null {
  if (cachedFlockFn !== undefined) return cachedFlockFn;
  const candidates =
    process.platform === "darwin"
      ? ["libSystem.B.dylib"]
      : process.platform === "linux"
        ? ["libc.so.6", "libc.so"]
        : [];
  for (const libName of candidates) {
    try {
      const lib = dlopen(libName, {
        flock: { args: [FFIType.i32, FFIType.i32], returns: FFIType.i32 },
      });
      cachedFlockFn = (fd: number, op: number) => lib.symbols.flock(fd, op);
      return cachedFlockFn;
    } catch {
      // Try next candidate
    }
  }
  cachedFlockFn = null;
  return null;
}

export function tryOsFlockExNb(fd: number): boolean | null {
  const fn = getOsFlockFn();
  if (!fn) return null;
  try {
    return fn(fd, LOCK_EX_NB) === 0;
  } catch {
    return null;
  }
}
