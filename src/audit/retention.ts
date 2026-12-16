import type { AppConfig } from '../types.js';
import { DEFAULT_WRITER_OPTIONS } from './AuditWriter.js';
import type { AuditLog } from './AuditLog.js';

/** Startup housekeeping from config.audit: mode, size rotation caps, URL redaction, ledger & media retention. */
export function applyRetention(audit: AuditLog, config: AppConfig): void {
  audit.configure(config.audit);
  try {
    if (config.audit.retentionDays && config.audit.retentionDays > 0) {
      const result = audit.prune(config.audit.retentionDays, false);
      if (result.removed) console.log(`Waymark: removed ${result.removed} ledger entries older than ${config.audit.retentionDays} days`);
    }
    const screenshotDays = config.audit.screenshotRetentionDays ?? 14;
    if (screenshotDays > 0) audit.pruneScreenshots(screenshotDays);
    void audit.enforceMediaBudgets(
      config.audit.maxSnapshots ?? DEFAULT_WRITER_OPTIONS.maxSnapshots,
      config.audit.maxScreenshots ?? DEFAULT_WRITER_OPTIONS.maxScreenshots,
    );
  } catch (error) { console.warn('Waymark: retention skipped:', error instanceof Error ? error.message : error); }
}
