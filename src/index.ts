export { verifyAction, createVerifier, supportedActions } from "./verifier.js";
export { diffFields, deepEqual, getPath, allMatch } from "./diff.js";
export { verifyReceipt, computeReceiptHash, issueReceipt } from "./receipt.js";
export type { ReceiptCheck } from "./receipt.js";
export { canonicalJson, sha256Hex } from "./canonical.js";
export { sendMismatchAlert, formatSlackAlert, formatWebhookAlert } from "./alerts.js";
export type { AlertOptions, AlertOutcome, AlertDelivery } from "./alerts.js";
export { AuditLogger, computeStats, statsFor, parseAuditJsonl, readAuditFile, toAuditEntry } from "./audit.js";
export type { AuditEntry, AuditStats, RateStats, AuditLoggerOptions } from "./audit.js";
export { createStripeAdapter, STRIPE_ACTIONS } from "./adapters/stripe.js";
export { createHubSpotAdapter, HUBSPOT_ACTIONS } from "./adapters/hubspot.js";
export { createZendeskAdapter, ZENDESK_ACTIONS } from "./adapters/zendesk.js";
export { PROVIDERS } from "./types.js";
export type {
  Provider,
  VerificationStatus,
  VerificationRequest,
  VerificationResult,
  VerificationMetadata,
  RetryOnMismatch,
  FieldDiff,
  MatchRule,
  Evidence,
  Receipt,
  AttemptInfo,
  VerifierConfig,
  Verifier,
  StripeConfig,
  HubSpotConfig,
  ZendeskConfig,
  HttpRetryConfig,
} from "./types.js";
