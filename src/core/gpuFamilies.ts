/**
 * GPUs a Windows Chrome names in WebGL, grouped by the architecture the same Chrome names in WebGPU (issue #144).
 *
 * A page reads the GPU twice: WebGL's unmasked renderer names the card, WebGPU's adapter info names its architecture.
 * Only the first can be presented differently, so a persona's card is always another card of the host's own
 * architecture. Extensions, limits, shader precision and rendering then agree with the name without being touched.
 *
 * Pure data. Architectures follow Dawn's src/dawn/gpu_info.json, device ids the PCI ID database (both read 2026-12-22).
 */
export type GpuVendor = 'nvidia' | 'amd' | 'intel' | 'apple';
export interface GpuFamily { vendor: GpuVendor; architecture: string }
export interface GpuDevice { name: string; deviceId: number }

const VENDOR_IDS: Readonly<Record<number, GpuVendor>> = { 0x10de: 'nvidia', 0x1002: 'amd', 0x8086: 'intel', 0x106b: 'apple' };

/** `<architecture>: <device id prefixes, the id without its masked digits>`; an exact id wins over a prefix. */
const ARCHITECTURES: Readonly<Record<Exclude<GpuVendor, 'apple'>, Readonly<Record<string, string>>>> = {
  nvidia: {
    kepler: '0F 10 11 12', maxwell: '13 14 16 17', pascal: '15 1B 1C 1D', turing: '1E 1F 21', ampere: '20 22 24 25',
    lovelace: '26 27 28', blackwell: '2B 2C 2D 2F'
  },
  amd: {
    'gcn-4': '67C 67D 67E 67F 698 699 6FD 992 694', 'gcn-5': '66A 686 687 69A 15D 1636 1638', 'rdna-1': '731 734 736',
    'rdna-2': '73A 73B 73D 73E 73F 740 742 743 143 15E 163F 164 168 13C 13F', 'rdna-3': '744 745 747 748 150 15B 15C 190 158 111', 'rdna-4': '755 759'
  },
  intel: {
    'gen-9': '19 31 3E 5A 59 87 9B', 'gen-11': '8A 45 4E 98', 'gen-12-lp': '46 4C 49 9A A7', 'gen-12-hp': '4F 56',
    'xe-lpg': '7D B6', 'xe-2-lpg': '64', 'xe-2-hpg': 'E2', 'xe-3-lpg': 'B0'
  }
};

const NV = (names: string) => names.split(',').map(item => item.trim().split('=')).map(([name, id]) => ({ name: `NVIDIA GeForce ${name}`, deviceId: Number.parseInt(id, 16) }));
const IDS = (name: string, ids: string) => ids.split(' ').map(id => ({ name, deviceId: Number.parseInt(id, 16) }));

/** Cards per architecture as their Windows driver names them, and the logical core counts of the machines they sit in. */
const FAMILIES: Readonly<Record<string, { cores: readonly number[]; devices: readonly GpuDevice[] }>> = {
  'nvidia/maxwell': { cores: [4, 8, 12], devices: NV('GTX 750 Ti=1380, GTX 960=1401, GTX 970=13C2, GTX 980=13C0, GTX 980 Ti=17C8') },
  'nvidia/pascal': { cores: [4, 8, 12], devices: NV('GT 1030=1D01, GTX 1050=1C81, GTX 1050 Ti=1C82, GTX 1060 3GB=1C02, GTX 1060 6GB=1C03, GTX 1070=1B81, GTX 1080=1B80, GTX 1080 Ti=1B06') },
  'nvidia/turing': { cores: [8, 12, 16], devices: NV('GTX 1650=1F82, GTX 1660=2184, GTX 1660 SUPER=21C4, GTX 1660 Ti=2182, RTX 2060=1F08, RTX 2060 SUPER=1F06, RTX 2070 SUPER=1E84, RTX 2080 SUPER=1E81, RTX 2080 Ti=1E07') },
  'nvidia/ampere': { cores: [12, 16, 20], devices: NV('RTX 3050 Laptop GPU=25A2, RTX 3050 Ti Laptop GPU=25A0, RTX 3060=2503, RTX 3060 Laptop GPU=2520, RTX 3060 Ti=2486, RTX 3070=2484, RTX 3080=2206, RTX 3090=2204') },
  'nvidia/lovelace': { cores: [12, 16, 20, 24], devices: NV('RTX 4050 Laptop GPU=28A1, RTX 4060=2882, RTX 4060 Laptop GPU=28E0, RTX 4060 Ti=2803, RTX 4070=2786, RTX 4070 Laptop GPU=2820, RTX 4070 Ti=2782, RTX 4080=2704, RTX 4090=2684') },
  'nvidia/blackwell': { cores: [12, 16, 20, 24], devices: NV('RTX 5050 Laptop GPU=2D98, RTX 5060=2D05, RTX 5060 Laptop GPU=2D19, RTX 5060 Ti=2D04, RTX 5070=2F04, RTX 5070 Laptop GPU=2D18, RTX 5070 Ti=2C05, RTX 5080=2C02, RTX 5090=2B85') },
  'intel/gen-9': {
    cores: [4, 8, 12],
    devices: [...IDS('Intel(R) UHD Graphics 630', '3E91 3E92 3E98 3E9B 9BC5 9BC8'), ...IDS('Intel(R) UHD Graphics', '9BC4 9B41 9BCA'), ...IDS('Intel(R) UHD Graphics 620', '5917 3EA0'), ...IDS('Intel(R) HD Graphics 630', '5912 591B'), ...IDS('Intel(R) HD Graphics 620', '5916'), ...IDS('Intel(R) HD Graphics 530', '1912 191B'), ...IDS('Intel(R) HD Graphics 520', '1916')]
  },
  'intel/gen-12-lp': {
    cores: [8, 12, 16],
    devices: [...IDS('Intel(R) Iris(R) Xe Graphics', '9A49 46A6 46A8 A7A0 A7A1'), ...IDS('Intel(R) UHD Graphics 770', '4680 4690 A780'), ...IDS('Intel(R) UHD Graphics 730', '4682 4692 4C8B'), ...IDS('Intel(R) UHD Graphics 750', '4C8A'), ...IDS('Intel(R) UHD Graphics', '46A3 46B3 A7A8')]
  },
  'intel/gen-12-hp': { cores: [12, 16, 20], devices: [...IDS('Intel(R) Arc(TM) A380 Graphics', '56A5'), ...IDS('Intel(R) Arc(TM) A750 Graphics', '56A1'), ...IDS('Intel(R) Arc(TM) A770 Graphics', '56A0')] },
  'intel/xe-2-hpg': { cores: [12, 16, 20], devices: [...IDS('Intel(R) Arc(TM) B570 Graphics', 'E20C'), ...IDS('Intel(R) Arc(TM) B580 Graphics', 'E20B')] },
  'amd/gcn-5': { cores: [8, 12, 16], devices: IDS('AMD Radeon(TM) Graphics', '1636 1638') },
  'amd/rdna-2': { cores: [12, 16], devices: [...IDS('AMD Radeon RX 6500 XT', '743F'), ...IDS('AMD Radeon RX 6600', '73FF'), ...IDS('AMD Radeon RX 6650 XT', '73EF'), ...IDS('AMD Radeon RX 6700 XT', '73DF'), ...IDS('AMD Radeon RX 6800 XT', '73BF')] },
  'amd/rdna-3': { cores: [12, 16, 24], devices: [...IDS('AMD Radeon RX 7600', '7480'), ...IDS('AMD Radeon RX 7800 XT', '747E'), ...IDS('AMD Radeon RX 7900 XTX', '744C')] },
  'amd/rdna-4': { cores: [12, 16, 24], devices: [...IDS('AMD Radeon RX 9060 XT', '7590'), ...IDS('AMD Radeon RX 9070 XT', '7550')] }
};

const VENDOR_LABEL: Readonly<Record<GpuVendor, string>> = { nvidia: 'NVIDIA', amd: 'AMD', intel: 'Intel', apple: 'Apple' };

/** The WebGPU architecture of a PCI device, as Dawn names it; undefined for one it does not know here. */
export function gpuFamilyOf(vendorId: number, deviceId: number): GpuFamily | undefined {
  const vendor = VENDOR_IDS[vendorId];
  if (!vendor || vendor === 'apple') return undefined;
  const id = deviceId.toString(16).toUpperCase().padStart(4, '0');
  const table = Object.entries(ARCHITECTURES[vendor]).map(([architecture, prefixes]) => ({ architecture, prefixes: prefixes.split(' ') }));
  const found = table.find(item => item.prefixes.includes(id)) ?? table.find(item => item.prefixes.some(prefix => id.startsWith(prefix)));
  return found ? { vendor, architecture: found.architecture } : undefined;
}

/** The family a WebGL renderer string of ANGLE names: by device id on Direct3D, by name for Apple's Metal. */
export function gpuFamilyOfRenderer(renderer: string): GpuFamily | undefined {
  if (/^ANGLE \(Apple, ANGLE Metal Renderer: Apple M\d/.test(renderer)) return { vendor: 'apple', architecture: 'metal-3' };
  const match = /^ANGLE \((NVIDIA|AMD|Intel),.*\(0x([0-9A-F]{8})\) Direct3D11/i.exec(renderer);
  if (!match) return undefined;
  const vendorId = { nvidia: 0x10de, amd: 0x1002, intel: 0x8086 }[match[1].toLowerCase() as 'nvidia' | 'amd' | 'intel'];
  return gpuFamilyOf(vendorId, Number.parseInt(match[2], 16));
}

/** Intel Macs report a model but no PCI id. Only use names unique to one family, and only for diagnostics. */
export function diagnosticGpuFamily(renderer: string): GpuFamily | undefined {
  const model = /^ANGLE \(Intel, ANGLE Metal Renderer: ([^,]+), [^,]+\)$/.exec(renderer)?.[1];
  if (!model) return gpuFamilyOfRenderer(renderer);
  const matches = Object.entries(FAMILIES).filter(([key, group]) =>
    key.startsWith('intel/') && group.devices.some(device => device.name === model));
  if (matches.length !== 1) return undefined;
  return { vendor: 'intel', architecture: matches[0][0].slice('intel/'.length) };
}

/** The card in a renderer string of ANGLE as people call it ("NVIDIA GeForce RTX 5060"); undefined where it names none, as software rendering does. */
export function cardName(renderer: string | undefined): string | undefined {
  const name = /^ANGLE \([^,]+, (?:ANGLE Metal Renderer: )?(.+?)(?: \(| Direct3D|[,/])/.exec(renderer ?? '')?.[1];
  return name?.startsWith('Vulkan') ? undefined : name;
}

/** The cards a persona on this architecture can present; empty when there is no choice, so the host's own is kept. */
export function gpuChoices(family: GpuFamily | undefined): { cores: readonly number[]; devices: readonly GpuDevice[] } | undefined {
  const entry = family && FAMILIES[`${family.vendor}/${family.architecture}`];
  return entry && entry.devices.length > 1 ? entry : undefined;
}

export const GPU_FAMILY_KEYS: readonly string[] = Object.keys(FAMILIES);

/** What Chrome on Windows (ANGLE over Direct3D 11) answers for the unmasked vendor and renderer of a card. */
export function angleStrings(vendor: GpuVendor, device: GpuDevice): { unmaskedVendor: string; unmaskedRenderer: string } {
  const label = VENDOR_LABEL[vendor], id = device.deviceId.toString(16).toUpperCase().padStart(8, '0');
  return { unmaskedVendor: `Google Inc. (${label})`, unmaskedRenderer: `ANGLE (${label}, ${device.name} (0x${id}) Direct3D11 vs_5_0 ps_5_0, D3D11)` };
}

/** The renderer as pages read it: the GPU process adds the driver version after the back end, WebGL leaves it out. */
export function pageRenderer(glRenderer: string): string {
  return glRenderer.replace(/, (D3D11|D3D9)-[\d.]+\)$/, ', $1)');
}

export interface GpuMatch { family: GpuFamily; device: GpuDevice }

const plain = (name: string) => name.toLowerCase().replace(/\((r|tm)\)/g, '').replace(/\b(nvidia|geforce|amd|intel|graphics|gpu)\b/g, '').replace(/\bradeon (?=rx)/, '').replace(/\s+/g, ' ').trim();

/** The cards a setting means: by name ("RTX 5070", "UHD Graphics 630"), device id ("0x2F04") or architecture ("blackwell", "intel/gen-9"). */
export function findGpus(text: string): GpuMatch[] {
  const all = Object.entries(FAMILIES).flatMap(([key, { devices }]) => {
    const [vendor, architecture] = key.split('/') as [GpuVendor, string];
    return devices.map(device => ({ key, family: { vendor, architecture }, device }));
  });
  const wanted = text.trim().toLowerCase(), id = /^0x([0-9a-f]{4,8})$/.exec(wanted);
  const found = id ? all.filter(item => item.device.deviceId === Number.parseInt(id[1], 16))
    : all.some(item => item.key === wanted || item.family.architecture === wanted) ? all.filter(item => item.key === wanted || item.family.architecture === wanted)
    : all.filter(item => plain(item.device.name) === plain(wanted));
  return found.map(({ family, device }) => ({ family, device }));
}
