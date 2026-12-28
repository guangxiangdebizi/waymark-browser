import type { AppConfig } from '../types.js';
import { DEFAULT_WRITER_OPTIONS } from './AuditWriter.js';
import type { AuditLog } from './AuditLog.js';

/**
 * Startup housekeeping from config.audit: mode, size rotation caps and URL redaction at once, ledger & media retention while
 * the start goes on: a ledger of some GB takes many seconds to go through.
 */
export async function applyRetention(audit: AuditLog, config: AppConfig): Promise<void> {
  audit.configure(config.audit);
  try {
    if (config.audit.retentionDays && config.audit.retentionDays > 0) {
      const result = await audit.prune(config.audit.retentionDays, false);
      if (result.removed) console.log(`Waymark: removed ${result.removed} ledger entries older than ${config.audit.retentionDays} days`);
    }
    const screenshotDays = config.audit.screenshotRetentionDays ?? 14;
    const aged = await audit.pruneScreenshots(screenshotDays);
    if (aged) audit.recordRetention({ folder: 'screens', removed: aged, setting: 'audit.screenshotRetentionDays', limit: screenshotDays });
    await audit.enforceMediaBudgets(
      config.audit.maxSnapshots ?? DEFAULT_WRITER_OPTIONS.maxSnapshots,
      config.audit.maxScreenshots ?? DEFAULT_WRITER_OPTIONS.maxScreenshots,
      config.audit.maxScreenshotBytes ?? DEFAULT_WRITER_OPTIONS.maxScreenshotBytes,
    );
  } catch (error) { console.warn('Waymark: retention skipped:', error instanceof Error ? error.message : error); }
}
