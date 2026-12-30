const codeOf = (error: unknown) => (error as NodeJS.ErrnoException).code;

/**
 * Everything in the group a process leads. Waymark starts browsers as leaders of their own group. When all of the group
 * has ended and only waits to be collected, Linux takes the signal and macOS answers EPERM, as for the group of somebody
 * else. That one's leader cannot be asked either.
 */
export async function killGroup(pid: number): Promise<void> {
  try { process.kill(-pid, 'SIGKILL'); }
  catch (error) {
    if (codeOf(error) === 'EPERM') try { process.kill(pid, 0); return; } catch (leader) { if (codeOf(leader) === 'ESRCH') return; }
    if (codeOf(error) !== 'ESRCH') throw error;
  }
}
