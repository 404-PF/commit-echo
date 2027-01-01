/** Resolves with the child's exit code and signal, or immediately if it has already exited. */
export function onceExit(child) {
  return new Promise((resolve, reject) => {
    if (child.exitCode !== null || child.signalCode !== null) {
      resolve({ code: child.exitCode, signal: child.signalCode });
      return;
    }

    child.on('error', reject);
    child.on('exit', (code, signal) => resolve({ code, signal }));
  });
}

function wait(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Sends SIGINT, escalating to SIGKILL if the child does not exit within the grace period. */
export async function stopChild(child, graceMs = 1000) {
  if (child.exitCode !== null || child.signalCode !== null) return;

  const exit = onceExit(child);
  child.kill('SIGINT');

  if (!(await Promise.race([exit, wait(graceMs)]))) {
    child.kill('SIGKILL');
    await Promise.race([exit, wait(graceMs)]);
  }
}
