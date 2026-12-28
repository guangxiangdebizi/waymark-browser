import { phoneHardware, type PhoneLayout } from '../../core/phoneLayout.js';
import type { DevicePersona } from './PersonaCatalog.js';

/**
 * A profile's persona as the phone its `device` names (#181). The stored persona stays as drawn and gives the place and
 * the seed; everything a phone tells comes from its template row, laid over it at each start.
 *
 * What Chrome for Android answers is taken from Chromium 159: components/embedder_support/user_agent_utils.cc (the
 * User-Agent is frozen at "Android 10; K"; architecture and bitness are empty) and
 * blink/renderer/core/execution_context/navigator_base.cc (navigator.platform is "Linux armv81" on every phone).
 */
export function phonePersona(persona: DevicePersona, layout: PhoneLayout): DevicePersona {
  const hardware = phoneHardware(layout.model), { screenWidth, screenHeight, dpr } = layout;
  return {
    ...persona,
    phone: layout,
    templateId: `android-${layout.model.toLowerCase().replace(/ /g, '-')}`,
    os: 'Android', platform: 'Linux armv81', platformVersion: `${hardware.android}.0.0`, architecture: '',
    userAgent: `Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${persona.chromeFullVersion} Mobile Safari/537.36`,
    hardwareConcurrency: hardware.cores, deviceMemory: hardware.memoryGb, memoryIsSet: true,
    maxTouchPoints: layout.input === 'touch' ? 5 : 0,
    screen: { ...persona.screen, width: screenWidth, height: screenHeight, availWidth: screenWidth, availHeight: screenHeight, dpr, colorDepth: 24 },
    // WebGPU tells this machine's architecture in any case, so another name in WebGL would only add a contradiction.
    gpu: { basis: 'host' }, webgl: { ...persona.webgl, unmaskedVendor: '', unmaskedRenderer: '' },
    fonts: []
  };
}

/**
 * Interfaces Chrome has on a computer and not on a phone, and the other way round, by the names Blink gives them. From
 * runtime_enabled_features.json5 of Chromium 159 (`status` for Android against Windows, macOS and Linux), and WebHID and
 * EyeDropperAPI, which Android leaves out elsewhere (MDN browser-compat-data 8.1.14: no support). An engine that does not
 * know a name ignores it. Only what a page can look for is listed. Not switched on: interfaces that need the phone's own
 * services behind them (contacts, NFC, digital goods), because a page would offer them and they would fail.
 */
export const PHONE_FEATURES = {
  off: [
    'WebHID', 'EyeDropperAPI', 'FontAccess', 'GetDisplayMedia', 'CaptureController', 'CaptureHandle', 'CapturedSurfaceControl', 'ElementCapture',
    'RegionCapture', 'DocumentPictureInPictureAPI', 'NavigatorContentUtils', 'NotificationConstructor', 'FileHandling', 'FileSystemObserver',
    'ComputePressure', 'AudioOutputDevices', 'AIPromptAPI', 'AISummarizationAPI', 'TranslationAPI'
  ],
  // window.orientation, and navigator.connection.type.
  on: ['OrientationEvent', 'NetInfoDownlinkMax']
} as const;

type Command = [method: string, params: Record<string, unknown>];

/** Emulation.setDeviceMetricsOverride for a phone: its own viewport, not the window's. */
export function phoneMetrics(layout: PhoneLayout) {
  const { width, height, screenWidth, screenHeight, dpr, orientation } = layout;
  return {
    width, height, screenWidth, screenHeight, deviceScaleFactor: dpr, mobile: true as const,
    screenOrientation: orientation === 'portrait' ? { type: 'portraitPrimary' as const, angle: 0 } : { type: 'landscapePrimary' as const, angle: 90 }
  };
}

/** Standard gravity: what the accelerometer of a phone reads that lies still on a table, face up. */
const LYING_STILL = { x: 0, y: 0, z: 9.80665 };
const NO_MOTION = { x: 0, y: 0, z: 0 };

/**
 * A phone on Wi-Fi, which a computer's own network is most like. Chrome drops the override without a latency or a rate,
 * so those are given too: 50 ms and 10 Mbit/s, the highest `downlink` Chrome reports, are choices.
 */
export const PHONE_NETWORK: Command = ['Network.overrideNetworkState', { offline: false, latency: 50, downloadThroughput: 1_250_000, uploadThroughput: 1_250_000, connectionType: 'wifi' }];

/**
 * What a phone needs besides the overrides every persona gets, for a page or a frame of another site. The touch screen
 * brings `pointer: coarse` and `hover: none`.
 */
export function phoneCommands(layout: PhoneLayout, target: 'page' | 'iframe'): Command[] {
  const both: Command[] = [
    ...(layout.input === 'touch' ? [['Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 5 }] as Command] : []),
    PHONE_NETWORK
  ];
  if (target === 'iframe') return both;
  const sensor = (type: string, xyz: object): Command[] => [
    ['Emulation.setSensorOverrideEnabled', { enabled: true, type, metadata: { available: true } }],
    ['Emulation.setSensorOverrideReadings', { type, reading: { xyz } }]
  ];
  return [
    ['Emulation.setDeviceMetricsOverride', phoneMetrics(layout)], ...both,
    ...sensor('accelerometer', LYING_STILL), ...sensor('gravity', LYING_STILL), ...sensor('linear-acceleration', NO_MOTION), ...sensor('gyroscope', NO_MOTION),
    ['DeviceOrientation.setDeviceOrientationOverride', { alpha: 0, beta: 0, gamma: 0 }]
  ];
}

/** What Waymark's own proxy understands in place of the screen command, which it answers itself: see StealthCdpProxy. */
export const PHONE_HEIGHT_METHOD = 'Waymark.setPhoneHeight';
/** The page's own height while a keyboard takes some of it (#249): said to the session that owns the screen, or to the proxy that asks it. */
export const SET_PHONE_HEIGHT = (layout: PhoneLayout, height: number, owner: boolean): Command =>
  owner ? ['Emulation.setDeviceMetricsOverride', { ...phoneMetrics(layout), height }] : [PHONE_HEIGHT_METHOD, { height }];

/** Commands that would take the phone's screen or touch from a tab. Its owner has set them; the proxy answers others itself. */
const PHONE_OWNED = new Set(['Emulation.setDeviceMetricsOverride', 'Emulation.clearDeviceMetricsOverride', 'Emulation.setTouchEmulationEnabled']);
export const phoneKeeps = (persona: DevicePersona | undefined, method: unknown): boolean => Boolean(persona?.phone) && PHONE_OWNED.has(String(method));
