/** Ends this engine process with the server that started it; on Windows ppid does not change after the parent exits. */
export function followParent(): void {
  const parent = process.ppid;
  setInterval(() => {
    if (process.ppid !== parent) process.exit(0);
    try { process.kill(parent, 0); } catch (error) { if ((error as NodeJS.ErrnoException).code === "ESRCH") process.exit(0); }
  }, 1_000).unref();
}
