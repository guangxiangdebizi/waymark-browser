/** Marks both the packaged app started as the safeStorage helper and the line it answers with (#113). */
export const SAFE_STORAGE_FLAG = '--wm-safe-storage';
export interface SafeStorageRequest { op: 'probe' | 'wrap' | 'unwrap'; data: string; folder: string }
export interface SafeStorageReply { data?: string; error?: string }
