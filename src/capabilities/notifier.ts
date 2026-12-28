import type { Delivery, Notice, NotificationChannel } from '../core/notifications.js';
import type { CapabilityProvider } from './CapabilityRegistry.js';

/** What fills the `notifier` slot (docs/notifications.md). */
export interface Notifier extends CapabilityProvider<{ notice: Notice; channel: NotificationChannel }, Delivery> {
  notify(notice: Notice, channel: NotificationChannel, signal?: AbortSignal): Promise<Delivery>;
}
