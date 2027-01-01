import { createHash } from 'node:crypto';
import { createReadStream, existsSync, realpathSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { checkKernelSource, type KernelSource } from '../../../core/engineProvider.js';
import { WaymarkError } from '../../../errors.js';
import { engineRegistry, fileIdentity, type EngineProviderRegistry, type RegisteredEngine } from '../EngineProviderRegistry.js';

/**
 * An optional patched Chromium kernel the user supplies (#99), such as a Moltskin build (yushui2022/Moltskin-Browser, MIT):
 * Waymark keeps Chrome/Edge as the default. The kernel is a file on this machine
 * whose SHA-256 the user pinned in `browser.kernel`; Waymark downloads nothing. It serves profiles whose engine is
 * `chromium`. What it can do is asked once per file identity (`--version --moltskin-capabilities`, as Moltskin's
 * native.py does), and only the switches its answer names for the capabilities it has are passed at launch.
 */

export const KERNEL_ID = 'kernel';
const CDP = ['cdp.stealthProxy', 'cdp.geolocation', 'cdp.deviceMetrics'] as const;

const refuse = (reason: string) => new WaymarkError('USAGE', `${reason} No browser was started; profiles with engine "chromium" stay closed until browser.kernel is fixed or removed.`, { setting: 'browser.kernel' });

function localPin(source: KernelSource) {
  const allowed = checkKernelSource(source);
  if (!allowed.ok) throw refuse(allowed.reason);
  if (!source.path || !source.sha256) throw refuse('A local kernel needs both path and sha256.');
  return Object.freeze({ path: resolve(source.path), sha256: source.sha256.trim().toLowerCase() });
}

export function kernelDescriptor(source: KernelSource): RegisteredEngine {
  const pin = localPin(source);
  return {
    id: KERNEL_ID, channel: 'browser.cdp', family: 'chromium', label: 'Patched Chromium kernel', version: 'flag', builtin: CDP, userSupplied: true,
    probeArgs: ['--version', '--moltskin-capabilities'],
    candidates: () => [pin.path],
    integrity: Object.freeze({ ...pin, verify: (exe: string) => verifyKernelFile(pin, exe) })
  };
}

async function sha256Of(path: string): Promise<string> {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(path)) hash.update(chunk as Buffer);
  return hash.digest('hex');
}

/** Always hash the bytes. An in-place edit can preserve both length and modification time. */
export async function verifyKernelFile(source: KernelSource, executablePath?: string): Promise<string> {
  const { path, sha256 } = localPin(source);
  if (executablePath !== undefined && resolve(executablePath) !== path) throw refuse('The executable does not match browser.kernel.path.');
  const before = fileIdentity(path);
  if (!before || !statSync(path, { throwIfNoEntry: false })?.isFile()) throw refuse(`browser.kernel.path ${path} does not exist or is not a file.`);
  if (existsSync(join(dirname(realpathSync(path)), 'waymark-build.json'))) throw refuse('Research builds are restricted to disposable lab profiles.');
  const actual = await sha256Of(path);
  if (actual !== sha256) throw refuse(`browser.kernel.path ${path} has SHA-256 ${actual}, not the pinned ${sha256}.`);
  if (before !== fileIdentity(path)) throw refuse('The kernel file changed during verification.');
  return path;
}

export async function verifiedKernel(source: KernelSource, registry: EngineProviderRegistry = engineRegistry): Promise<string> {
  const pin = localPin(source);
  await verifyKernelFile(pin);
  const previous = registry.get(KERNEL_ID)?.integrity;
  if (previous?.path !== pin.path || previous.sha256 !== pin.sha256) registry.register(kernelDescriptor(pin));
  return pin.path;
}
