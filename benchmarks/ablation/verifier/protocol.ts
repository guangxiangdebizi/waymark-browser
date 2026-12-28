import type { BusinessOutcome, ProtocolOutcome } from '../types.js';

/**
 * Wire protocol between the executor (client.ts) and the verifier process (main.ts). The request names an attempt and
 * the digest of its immutable record, nothing else: the verifier reads that record and what it references itself. The
 * reply carries ids, booleans and outcome names only.
 */
export interface VerifyRequest { id: number; attempt_id: string; index_sha256: string }
/**
 * integrity / infrastructure (review r7 §2.2): the scheduler needs them to decide whether a cell may be tried again;
 * an attempt whose evidence did not hold together is never re-run (its first fault is not washed away by a later one).
 */
export interface VerifyReply { id: number; verdict_id: string; success: boolean; verifiable: boolean; business: BusinessOutcome; protocol: ProtocolOutcome; integrity?: boolean; infrastructure?: boolean; error?: string }
export interface VerifierHello { hello: string }
