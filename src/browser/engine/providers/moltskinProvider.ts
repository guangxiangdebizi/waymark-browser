import { createHash } from 'node:crypto';
import { createReadStream, existsSync } from 'node:fs';
import { checkKernelSource, type EngineProviderDescriptor, type KernelSource } from '../../../core/engineProvider.js';
import { WaymarkError } from '../../../errors.js';
import { engineRegistry, fileIdentity, type EngineProviderRegistry } from '../EngineProviderRegistry.js';

/**
 * An optional patched Chromium kernel the user supplies (#99), such as a Moltskin build (yushui2022/Moltskin-Browser, MIT):
 * Waymark itself keeps real Chrome/Edge as the default and maintains no C++ patches. The kernel is a file on this machine
 * whose SHA-256 the user pinned in `browser.kernel`; Waymark downloads nothing. It serves profiles whose engine is
 * `chromium`. What it can do is asked once per file identity (`--version --moltskin-capabilities`, as Moltskin's
 * native.py does), and only the switches its answer names for the capabilities it has are passed at launch.
 */

export const KERNEL_ID = 'kernel';
const CDP = ['cdp.stealthProxy', 'cdp.geolocation', 'cdp.deviceMetrics'] as const;

export function kernelDescriptor(source: KernelSource): EngineProviderDescriptor {
  return {
    id: KERNEL_ID, channel: 'browser.cdp', family: 'chromium', label: 'Patched Chromium kernel', version: 'flag', builtin: CDP, userSupplied: true,
    probeArgs: ['--version', '--moltskin-capabilities'],
    candidates: () => source.path ? [source.path] : []
  };
}

const verified = new Map<string, { identity: string; sha256: string }>();

async function sha256Of(path: string): Promise<string> {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(path)) hash.update(chunk as Buffer);
  return hash.digest('hex');
}

/**
 * The kernel's executable once its source is allowed and the file hashes to the pinned SHA-256; the hash is computed again
 * only when the file changes. Refusals say that nothing was started and what to change.
 */
export async function verifiedKernel(source: KernelSource, registry: EngineProviderRegistry = engineRegistry): Promise<string> {
  const allowed = checkKernelSource(source);
  const refuse = (reason: string) => new WaymarkError('USAGE', `${reason} No browser was started; profiles with engine "chromium" stay closed until browser.kernel is fixed or removed.`, { setting: 'browser.kernel' });
  if (!allowed.ok) throw refuse(allowed.reason);
  const path = source.path!;
  if (!existsSync(path)) throw refuse(`browser.kernel.path ${path} does not exist.`);
  const identity = fileIdentity(path), pinned = source.sha256!.trim().toLowerCase();
  const known = verified.get(path);
  if (!(known && identity && known.identity === identity && known.sha256 === pinned)) {
    const actual = await sha256Of(path);
    if (actual !== pinned) throw refuse(`browser.kernel.path ${path} has SHA-256 ${actual}, not the pinned ${pinned}.`);
    if (identity) verified.set(path, { identity, sha256: pinned });
  }
  registry.register(kernelDescriptor(source));
  return path;
}
