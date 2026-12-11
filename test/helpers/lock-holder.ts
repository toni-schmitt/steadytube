import path from "node:path";

const STORE_MODULE = path.resolve(import.meta.dir, "../../src/cache/ephemeral-store.ts");

/**
 * Starts a process that opens a store on `dir`, so holds its lock, and exits after `holdMs` without
 * closing the store; resolves once the lock is held.
 */
export async function spawnLockHolder(dir: string, holdMs: number) {
  const code = `
    const { EphemeralStore } = await import(${JSON.stringify(STORE_MODULE)});
    new EphemeralStore(${JSON.stringify(dir)}, 10_000, 60_000);
    console.log("locked");
    setTimeout(() => process.exit(0), ${holdMs});
  `;
  const holder = Bun.spawn([process.execPath, "-e", code], { stdout: "pipe", stderr: "inherit" });
  const reader = holder.stdout.getReader();
  let output = "";
  while (!output.includes("locked")) {
    const { done, value } = await reader.read();
    if (done) throw new Error(`lock holder exited before locking: ${output}`);
    output += new TextDecoder().decode(value);
  }
  reader.releaseLock();
  return holder;
}
