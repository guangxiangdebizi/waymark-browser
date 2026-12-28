/** Everything in the group a process leads. Waymark starts browsers as leaders of their own group. */
export async function killGroup(pid: number): Promise<void> {
  try { process.kill(-pid, 'SIGKILL'); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error; }
}
