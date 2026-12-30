import { AUDIT_SETTINGS } from '../core/keepOptions.js';
import type { AppConfig } from '../types.js';
import { DEFAULT_WRITER_OPTIONS } from './AuditWriter.js';
import type { AuditLog } from './AuditLog.js';

/**
 * Startup housekeeping from config.audit: mode, size rotation caps and URL redaction at once, ledger & media retention while
 * the start goes on: a ledger of some GB takes many seconds to go through.
 */
export async function applyRetention(audit: AuditLog, config: AppConfig): Promise<void> {
  audit.configure(config.audit);
  await keepWithinDays(audit, config);
}

/** What is older than the settings say goes: at a start, and once a day while Waymark runs (http/storageApi.ts). */
export async function keepWithinDays(audit: AuditLog, config: AppConfig): Promise<void> {
  try {
    const { retentionDays, screenshotRetentionDays: screenshotDays } = AUDIT_SETTINGS.of(config.audit);
    if (retentionDays > 0) {
      const result = await audit.prune(retentionDays, false);
      if (result.removed) console.log(`Waymark: removed ${result.removed} ledger entries older than ${retentionDays} days`);
    }
    const aged = await audit.pruneScreenshots(screenshotDays);
    if (aged) audit.recordRetention({ folder: 'screens', removed: aged, setting: 'audit.screenshotRetentionDays', limit: screenshotDays });
    await audit.enforceMediaBudgets(
      config.audit.maxSnapshots ?? DEFAULT_WRITER_OPTIONS.maxSnapshots,
      config.audit.maxScreenshots ?? DEFAULT_WRITER_OPTIONS.maxScreenshots,
      config.audit.maxScreenshotBytes ?? DEFAULT_WRITER_OPTIONS.maxScreenshotBytes,
    );
  } catch (error) { console.warn('Waymark: retention skipped:', error instanceof Error ? error.message : error); }
}
