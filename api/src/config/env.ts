/**
 * Every environment variable `api/src` reads, validated once at boot by `main.ts` and `worker.ts`
 * before Nest starts, so a typo or a missing value stops the process with one clear error instead
 * of surfacing as `NaN` or `undefined` at first use. Modules still read `process.env` where they
 * use it (CLAUDE.md "Config"); this file only checks what they will find there.
 *
 * Add a variable here in the same change that first reads it, and to `.env.example`
 * (`api/tests/unit/config/env.test.ts` fails when the two drift apart).
 */

/** The two processes `api/src` builds: the internet-facing HTTP API and the worker. */
export type ProcessKind = 'api' | 'worker';

type Kind =
  | { type: 'string' }
  | { type: 'url'; protocols: string[] }
  | { type: 'int'; min: number; max?: number }
  | { type: 'bool' }
  | { type: 'enum'; values: readonly string[] }
  | { type: 'base64Key32' };

interface EnvVarSpec {
  name: string;
  kind: Kind;
  /** Processes that read it. A variable is only checked for the process that reads it. */
  readBy: readonly ProcessKind[];
  /**
   * Feature secrets the process can boot without: unset only disables that feature, which answers
   * 503 until it is configured (CLAUDE.md: secrets are read lazily). Boot logs which are unset.
   */
  optionalFeature?: string;
}

const API: readonly ProcessKind[] = ['api'];
const WORKER: readonly ProcessKind[] = ['worker'];
const BOTH: readonly ProcessKind[] = ['api', 'worker'];
const positive = { type: 'int', min: 1 } as const;
const bool = { type: 'bool' } as const;
/**
 * Which jobs a worker runs (`worker.module.ts`). `all`, the default, runs every one. `org-setup` runs
 * only organization setup and the other program-admin commands, so a deployment can give the
 * program-admin key to that worker alone (OCT-321, `docs/kms-signer.md`).
 */
export const WORKER_JOB_SETS = ['all', 'org-setup'] as const;
export type WorkerJobSet = (typeof WORKER_JOB_SETS)[number];
const text = { type: 'string' } as const;

export const SUI_NETWORKS = ['testnet', 'mainnet'] as const;

export const ENV_SCHEMA: readonly EnvVarSpec[] = [
  // HTTP server
  { name: 'API_HOST', kind: text, readBy: API },
  { name: 'API_PORT', kind: { type: 'int', min: 0, max: 65535 }, readBy: API },
  { name: 'TRUSTED_PROXY_HOPS', kind: { type: 'int', min: 0 }, readBy: API },
  { name: 'RATE_LIMIT_MAX_REQUESTS', kind: positive, readBy: API },
  { name: 'PUBLIC_RATE_LIMIT_MAX_REQUESTS', kind: positive, readBy: API },
  { name: 'OPENAPI_ENABLED', kind: bool, readBy: API },
  { name: 'ORG_SLUG_ENTRY_ENABLED', kind: bool, readBy: API },
  // Storage
  { name: 'DATABASE_URL', kind: { type: 'url', protocols: ['postgres:', 'postgresql:'] }, readBy: BOTH },
  { name: 'DB_MAX_CONNECTIONS', kind: positive, readBy: BOTH },
  { name: 'REDIS_URL', kind: { type: 'url', protocols: ['redis:', 'rediss:'] }, readBy: BOTH },
  // Chain
  { name: 'SUI_NETWORK', kind: { type: 'enum', values: SUI_NETWORKS }, readBy: BOTH },
  // The SDK's region: KMS signing in the worker, the exports bucket in both (OCT-402).
  { name: 'AWS_REGION', kind: text, readBy: BOTH },
  { name: 'SUI_ISSUER_KMS_KEY_ID', kind: text, readBy: WORKER },
  { name: 'SUI_ISSUER_PRIVATE_KEY', kind: text, readBy: WORKER },
  { name: 'SUI_PROGRAM_ADMIN_KMS_KEY_ID', kind: text, readBy: WORKER },
  { name: 'SUI_PROGRAM_ADMIN_PRIVATE_KEY', kind: text, readBy: WORKER },
  // HTTP-process feature secrets
  { name: 'ENOKI_API_KEY', kind: text, readBy: API, optionalFeature: 'zkLogin and sponsored transactions' },
  { name: 'CONSOLE_GOOGLE_CLIENT_ID', kind: text, readBy: BOTH, optionalFeature: 'console Google sign-in' },
  // The Owner's own copy of each sealed period in their Google Drive: the console's Google client
  // secret (the same Web client), and the key the stored Drive tokens are encrypted with.
  { name: 'CONSOLE_GOOGLE_CLIENT_SECRET', kind: text, readBy: BOTH, optionalFeature: 'Google Drive copies' },
  {
    name: 'EVIDENCE_DRIVE_TOKEN_KEY',
    kind: { type: 'base64Key32' },
    readBy: BOTH,
    optionalFeature: 'Google Drive copies',
  },
  // Console sessions (OCT-432): the console origins allowed to send the session cookie, and its lifetimes
  { name: 'CONSOLE_ORIGINS', kind: text, readBy: API },
  { name: 'CONSOLE_SESSION_IDLE_MINUTES', kind: positive, readBy: API },
  { name: 'CONSOLE_SESSION_MAX_HOURS', kind: positive, readBy: API },
  // Customer sign-in (OCT-394): the Google client registered in OctaP's Enoki app (the console's,
  // set separately so it can stay fixed), and the key that signs org-bound customer tokens.
  { name: 'CUSTOMER_GOOGLE_CLIENT_ID', kind: text, readBy: API, optionalFeature: 'customer sign-in' },
  {
    name: 'CUSTOMER_TOKEN_SIGNING_KEY',
    kind: { type: 'base64Key32' },
    readBy: API,
    optionalFeature: 'customer sign-in',
  },
  // Public receipts: signs the links to a points change's receipt, so ids read off the chain open nothing.
  { name: 'RECEIPT_LINK_KEY', kind: { type: 'base64Key32' }, readBy: API, optionalFeature: 'public receipts' },
  // Member portal: the portal pages allowed to receive a session (comma-separated origins), and the
  // key that signs it. Its own key, so a portal session never passes for a customer token.
  { name: 'MEMBER_PORTAL_ORIGINS', kind: text, readBy: API, optionalFeature: 'member portal' },
  {
    name: 'MEMBER_PORTAL_TOKEN_SIGNING_KEY',
    kind: { type: 'base64Key32' },
    readBy: API,
    optionalFeature: 'member portal',
  },
  {
    name: 'ORGANIZATION_IDENTITY_ENCRYPTION_KEY',
    kind: { type: 'base64Key32' },
    readBy: API,
    optionalFeature: 'CCCD storage',
  },
  // Key rotation (README): keys rotated out, comma-separated, still read until the rotation script
  // rewrote everything; and the key CCCD lookups are made with, which must not change with the other.
  {
    name: 'ORGANIZATION_IDENTITY_PREVIOUS_KEYS',
    kind: text,
    readBy: API,
  },
  {
    name: 'ORGANIZATION_IDENTITY_LOOKUP_KEY',
    kind: { type: 'base64Key32' },
    readBy: API,
  },
  // eKYC photos and certificates in a private bucket instead of Postgres (identity-files.tf).
  { name: 'IDENTITY_FILES_BUCKET', kind: text, readBy: BOTH, optionalFeature: 'identity files on S3' },
  {
    name: 'IDENTITY_FILES_S3_ENDPOINT',
    kind: { type: 'url', protocols: ['https:', 'http:'] },
    readBy: BOTH,
  },
  // Campaign pictures, served by Core from a private bucket (campaign-images.tf).
  { name: 'CAMPAIGN_IMAGES_BUCKET', kind: text, readBy: API, optionalFeature: 'campaign pictures' },
  {
    name: 'CAMPAIGN_IMAGES_S3_ENDPOINT',
    kind: { type: 'url', protocols: ['https:', 'http:'] },
    readBy: API,
  },
  { name: 'IDENTITY_READS_ALERT_PER_HOUR', kind: { type: 'int', min: 1, max: 1000 }, readBy: API },
  // Who gets identity alerts by email (comma-separated), through the outbound email queue.
  { name: 'IDENTITY_ALERT_EMAIL', kind: text, readBy: WORKER },
  {
    name: 'MCP_OAUTH_ISSUER_URL',
    kind: { type: 'url', protocols: ['https:', 'http:'] },
    readBy: API,
    optionalFeature: 'MCP sign-in',
  },
  { name: 'MCP_OAUTH_SIGNING_KEY', kind: { type: 'base64Key32' }, readBy: API, optionalFeature: 'MCP sign-in' },
  {
    name: 'OCTAP_MCP_PUBLIC_URL',
    kind: { type: 'url', protocols: ['https:', 'http:'] },
    readBy: API,
    optionalFeature: 'dashboard assistant',
  },
  { name: 'ASSISTANT_RATE_LIMIT_PER_MINUTE', kind: positive, readBy: API },
  // CSV export download links: Core's public base URL, which the links point at.
  {
    name: 'PUBLIC_API_URL',
    kind: { type: 'url', protocols: ['https:', 'http:'] },
    readBy: API,
    optionalFeature: 'CSV export download links',
  },
  // Background CSV exports (OCT-402): the private bucket the worker writes files to and the API links
  // to. Unset, the export-job routes answer 503 and the worker skips them.
  { name: 'EXPORTS_BUCKET', kind: text, readBy: BOTH, optionalFeature: 'background CSV exports' },
  // Local development only: an S3-compatible store (MinIO in docker-compose.yml) instead of AWS.
  {
    name: 'EXPORTS_S3_ENDPOINT',
    kind: { type: 'url', protocols: ['https:', 'http:'] },
    readBy: BOTH,
    optionalFeature: 'background CSV exports (local S3)',
  },
  { name: 'OPENAI_API_KEY', kind: text, readBy: API, optionalFeature: 'dashboard assistant' },
  { name: 'OPENAI_MODEL', kind: text, readBy: API, optionalFeature: 'dashboard assistant' },
  // License payments by bank transfer (OCT-330): the account SePay watches, shown in the VietQR code
  { name: 'SEPAY_BANK_ACCOUNT', kind: text, readBy: API, optionalFeature: 'license payments' },
  { name: 'SEPAY_BANK_CODE', kind: text, readBy: API, optionalFeature: 'license payments' },
  // Signs SePay's webhook (HMAC-SHA256); set on my.sepay.vn when creating the webhook
  { name: 'SEPAY_WEBHOOK_SECRET', kind: text, readBy: API, optionalFeature: 'license payments' },
  // One-time codes (OCT-423): how they are delivered (`mock` keeps them as test messages, refused on
  // mainnet) and the key their hashes are made with
  // `smtp` emails EMAIL codes (SMTP_* below) and still keeps SMS codes as test messages off mainnet.
  {
    name: 'OTP_DELIVERY',
    kind: { type: 'enum', values: ['mock', 'smtp'] },
    readBy: API,
    optionalFeature: 'one-time codes',
  },
  { name: 'OTP_CODE_KEY', kind: { type: 'base64Key32' }, readBy: API, optionalFeature: 'one-time codes' },
  // The internal eKYC service (ekyc/, infra/staging/ekyc.tf): its address inside the VPC and the
  // bearer key it shares with Core. Unset, identity verification answers 503.
  {
    name: 'EKYC_URL',
    kind: { type: 'url', protocols: ['http:', 'https:'] },
    readBy: API,
    optionalFeature: 'identity verification (eKYC)',
  },
  { name: 'EKYC_SERVICE_KEY', kind: text, readBy: API, optionalFeature: 'identity verification (eKYC)' },
  // How many organizations an account may hold at once (owned or waiting for approval), unless a
  // System Admin gave it its own limit. Unset: 5.
  { name: 'ORGANIZATIONS_PER_ACCOUNT', kind: { type: 'int', min: 1, max: 50 }, readBy: API },
  {
    name: 'VERIFICATION_REVIEW_EMAIL',
    kind: text,
    readBy: API,
    optionalFeature: 'the email shown for documents when eKYC fails',
  },
  // Email over SMTP (Gmail: smtp.gmail.com, port 587, the account and an App Password). The API sends
  // codes and tries invitations at once; the worker sends the queue (`outbound_emails`).
  { name: 'SMTP_HOST', kind: text, readBy: BOTH, optionalFeature: 'email delivery' },
  { name: 'SMTP_PORT', kind: { type: 'int', min: 1, max: 65535 }, readBy: BOTH, optionalFeature: 'email delivery' },
  { name: 'SMTP_USER', kind: text, readBy: BOTH, optionalFeature: 'email delivery' },
  { name: 'SMTP_PASSWORD', kind: text, readBy: BOTH, optionalFeature: 'email delivery' },
  { name: 'MAIL_FROM', kind: text, readBy: BOTH, optionalFeature: 'email delivery' },
  // Encrypts queued emails, whose text can hold a one-time link (an invitation).
  { name: 'OUTBOUND_EMAIL_KEY', kind: { type: 'base64Key32' }, readBy: BOTH, optionalFeature: 'invitation emails' },
  // The business console's origin, which invitation emails link to (`/?invitation=…`), and budget
  // alert emails (the worker) to the program's budget.
  {
    name: 'BUSINESS_CONSOLE_URL',
    kind: { type: 'url', protocols: ['https:', 'http:'] },
    readBy: BOTH,
    optionalFeature: 'invitation emails',
  },
  // Worker tuning
  { name: 'OUTBOUND_EMAIL_POLL_INTERVAL_MS', kind: positive, readBy: WORKER },
  { name: 'IDENTITY_ALERT_EMAIL_INTERVAL_MS', kind: positive, readBy: WORKER },
  { name: 'CHAIN_SUBMIT_POLL_INTERVAL_MS', kind: positive, readBy: WORKER },
  { name: 'CHAIN_SUBMIT_BATCH_SIZE', kind: positive, readBy: WORKER },
  { name: 'CHAIN_SUBMIT_STALE_PROCESSING_MS', kind: positive, readBy: WORKER },
  { name: 'CHAIN_OUTCOME_RECONCILE_INTERVAL_MS', kind: positive, readBy: WORKER },
  { name: 'CHAIN_OUTCOME_RECONCILE_AFTER_MS', kind: positive, readBy: WORKER },
  { name: 'CHAIN_OUTCOME_RECONCILE_BATCH_SIZE', kind: positive, readBy: WORKER },
  { name: 'WEBHOOK_DELIVERY_POLL_INTERVAL_MS', kind: positive, readBy: WORKER },
  { name: 'EXPORT_JOB_POLL_INTERVAL_MS', kind: positive, readBy: WORKER },
  { name: 'WEBHOOK_DELIVERY_BATCH_SIZE', kind: positive, readBy: WORKER },
  { name: 'EVENT_RETENTION_SWEEP_INTERVAL_MS', kind: positive, readBy: WORKER },
  { name: 'REQUEST_LOG_RETENTION_SWEEP_INTERVAL_MS', kind: positive, readBy: WORKER },
  { name: 'MCP_TOOL_CALL_RETENTION_SWEEP_INTERVAL_MS', kind: positive, readBy: WORKER },
  { name: 'ONE_TIME_CODE_RETENTION_SWEEP_INTERVAL_MS', kind: positive, readBy: WORKER },
  { name: 'VERIFICATION_EVIDENCE_SWEEP_INTERVAL_MS', kind: positive, readBy: WORKER },
  { name: 'VOUCHER_EXPIRY_SWEEP_INTERVAL_MS', kind: positive, readBy: WORKER },
  { name: 'CAMPAIGN_CLOSE_SWEEP_INTERVAL_MS', kind: positive, readBy: WORKER },
  { name: 'MEMBERSHIP_LEVEL_POLL_INTERVAL_MS', kind: positive, readBy: WORKER },
  { name: 'CONSOLE_EVENTS_POLL_INTERVAL_MS', kind: positive, readBy: API },
  { name: 'CONSOLE_EVENTS_HEARTBEAT_MS', kind: positive, readBy: API },
  { name: 'INDEXER_POLL_INTERVAL_MS', kind: positive, readBy: WORKER },
  { name: 'UNRECOGNISED_REFUND_POLL_INTERVAL_MS', kind: positive, readBy: WORKER },
  { name: 'INDEXER_PAGE_SIZE', kind: positive, readBy: WORKER },
  { name: 'INDEXER_MAX_PAGES_PER_POLL', kind: positive, readBy: WORKER },
  { name: 'SUI_TRUSTED_HISTORY_MS', kind: positive, readBy: WORKER },
  { name: 'ORG_PROVISION_WORKER_ENABLED', kind: bool, readBy: WORKER },
  { name: 'WORKER_JOBS', kind: { type: 'enum', values: WORKER_JOB_SETS }, readBy: WORKER },
  { name: 'ORG_PROVISION_POLL_INTERVAL_MS', kind: positive, readBy: WORKER },
  { name: 'PROGRAM_SHARD_COUNT', kind: { type: 'int', min: 1, max: 16 }, readBy: WORKER },
  { name: 'BUDGET_WARNING_POLL_INTERVAL_MS', kind: positive, readBy: WORKER },
  { name: 'POINTS_EXPIRING_SWEEP_INTERVAL_MS', kind: positive, readBy: WORKER },
  // Audit evidence (OCT-77): sealing on Sui, and the encrypted copy on Walrus Console
  { name: 'EVIDENCE_SEAL_ENABLED', kind: bool, readBy: WORKER },
  { name: 'EVIDENCE_PERIOD_MS', kind: positive, readBy: WORKER },
  { name: 'EVIDENCE_SEAL_DELAY_MS', kind: { type: 'int', min: 0 }, readBy: WORKER },
  { name: 'EVIDENCE_SEAL_INTERVAL_MS', kind: positive, readBy: WORKER },
  // SePay's API, for the daily reconciliation of license payments (OCT-330 part 3). Without the token,
  // reconciliation is off and the rest of the worker runs.
  { name: 'SEPAY_API_TOKEN', kind: text, readBy: WORKER },
  { name: 'SEPAY_API_BASE_URL', kind: { type: 'url', protocols: ['https:', 'http:'] }, readBy: WORKER },
  { name: 'SEPAY_RECONCILE_INTERVAL_MS', kind: positive, readBy: WORKER },
  { name: 'WALRUS_CONSOLE_NETWORK', kind: { type: 'enum', values: ['mainnet', 'testnet'] }, readBy: WORKER },
  { name: 'WALRUS_CONSOLE_API_KEY', kind: text, readBy: WORKER },
  { name: 'WALRUS_CONSOLE_BUCKET_ID', kind: text, readBy: WORKER },
  { name: 'LICENSE_EXPIRY_POLL_INTERVAL_MS', kind: positive, readBy: WORKER },
  // Applies suspensions OctaP scheduled once their notice runs out (OCT-439).
  { name: 'ORGANIZATION_SUSPENSION_POLL_INTERVAL_MS', kind: positive, readBy: WORKER },
  // Where a business writes when OctaP suspends it and it thinks that is a mistake (OCT-439). Unset,
  // the console and the webhook events carry no address.
  { name: 'OCTAP_SUPPORT_EMAIL', kind: text, readBy: BOTH },
  { name: 'PAYMENT_TRANSFER_POLL_INTERVAL_MS', kind: positive, readBy: WORKER },
];

export interface EnvValidation {
  /** Each problem that must stop the process, one line per variable. */
  errors: string[];
  /** Feature secrets left unset: the process boots, and those features answer 503. */
  disabledFeatures: string[];
}

/**
 * A text value (key, key id, client id) the way its readers treat it: they trim it, and blank means
 * unset (`requireEnv`, `loadSigner`, the Google client). Every other kind is checked raw, below.
 */
function textValue(env: NodeJS.ProcessEnv, name: string): string | undefined {
  const value = env[name]?.trim();
  return value ? value : undefined;
}

/**
 * A number, flag, enum or URL exactly as the modules will read it — they compare `process.env.X`
 * as-is (`=== 'true'`, `Number(...)`, `as OctapNetwork`), so what passes here must be that exact
 * string: an empty value or one with surrounding whitespace is an error, not quietly fixed.
 */
function rawValueError(name: string, value: string): string | undefined {
  if (value === '') return `${name} is set but empty: remove it to use the default`;
  if (value !== value.trim()) return `${name} has leading or trailing whitespace, which the code would read as-is`;
  return undefined;
}

function checkKind(name: string, value: string, kind: Kind): string | undefined {
  switch (kind.type) {
    case 'string':
      return undefined;
    case 'url': {
      let protocol: string;
      try {
        protocol = new URL(value).protocol;
      } catch {
        return `${name} must be a URL, got an unparseable value`;
      }
      return kind.protocols.includes(protocol)
        ? undefined
        : `${name} must be a ${kind.protocols.join(' or ')} URL, got "${protocol}"`;
    }
    case 'int': {
      if (!/^\d+$/.test(value) || Number(value) < kind.min || Number(value) > (kind.max ?? Infinity)) {
        const range = kind.max === undefined ? `of at least ${kind.min}` : `from ${kind.min} to ${kind.max}`;
        return `${name} must be an integer ${range}, got "${value}"`;
      }
      return undefined;
    }
    case 'bool':
      return value === 'true' || value === 'false' ? undefined : `${name} must be "true" or "false", got "${value}"`;
    case 'enum':
      return kind.values.includes(value)
        ? undefined
        : `${name} must be one of ${kind.values.join(', ')}, got "${value}"`;
    case 'base64Key32':
      // Same rule `OrganizationIdentityCipher` applies; never echo the value, it is a key.
      return /^[A-Za-z0-9+/]{43}=$/.test(value) && Buffer.from(value, 'base64').length === 32
        ? undefined
        : `${name} must be a base64-encoded 32-byte key`;
  }
}

/**
 * A worker signer (`infra/clients/sui/signer.ts`'s `loadSigner`) must resolve at boot, not on the
 * first job: a KMS key id (with a region, unless it is an ARN), or off mainnet a raw key.
 */
function checkSigner(
  env: NodeJS.ProcessEnv,
  network: string,
  kmsKeyIdEnv: string,
  privateKeyEnv: string,
  role: string,
): string | undefined {
  const kmsKeyId = textValue(env, kmsKeyIdEnv);
  if (kmsKeyId) {
    if (!/^arn:aws[\w-]*:kms:[a-z0-9-]+:/.test(kmsKeyId) && !textValue(env, 'AWS_REGION')) {
      return `AWS_REGION is required for ${kmsKeyIdEnv}: only a key ARN carries its own region`;
    }
    return undefined;
  }
  if (network === 'mainnet') {
    return textValue(env, privateKeyEnv)
      ? `${privateKeyEnv} is refused on mainnet: set ${kmsKeyIdEnv} to an AWS KMS key for the ${role}`
      : `${kmsKeyIdEnv} is required on mainnet for the ${role}`;
  }
  return textValue(env, privateKeyEnv)
    ? undefined
    : `The ${role} needs ${kmsKeyIdEnv} (an AWS KMS key) or, off mainnet, ${privateKeyEnv}`;
}

export function validateEnv(process: ProcessKind, env: NodeJS.ProcessEnv): EnvValidation {
  const errors: string[] = [];
  const disabledFeatures: string[] = [];

  for (const spec of ENV_SCHEMA) {
    if (!spec.readBy.includes(process)) continue;
    const value = spec.kind.type === 'string' ? textValue(env, spec.name) : env[spec.name];
    // postgres.provider.ts reads an empty DATABASE_URL as unset (`||`); it is reported as required below.
    if (value === undefined || (spec.name === 'DATABASE_URL' && value === '')) {
      if (spec.optionalFeature) disabledFeatures.push(`${spec.optionalFeature} (${spec.name})`);
      continue;
    }
    const error =
      (spec.kind.type === 'string' ? undefined : rawValueError(spec.name, value)) ??
      checkKind(spec.name, value, spec.kind);
    if (error) errors.push(error);
  }

  // Without it postgres.provider.ts falls back to a local database, which a deployed process
  // must never silently use.
  if (!env.DATABASE_URL) errors.push('DATABASE_URL is required');

  // Mock delivery shows every code to System Admins: never where real customers sign up.
  if (
    process === 'api' &&
    env.OTP_DELIVERY === 'smtp' &&
    !(env.SMTP_HOST && env.SMTP_PORT && env.SMTP_USER && env.SMTP_PASSWORD && env.MAIL_FROM)
  )
    errors.push('OTP_DELIVERY=smtp needs SMTP_HOST, SMTP_PORT, SMTP_USER, SMTP_PASSWORD and MAIL_FROM');
  if (process === 'api' && env.OTP_DELIVERY === 'mock' && env.SUI_NETWORK === 'mainnet')
    errors.push('OTP_DELIVERY=mock is refused on mainnet: codes would be readable on the test-message page');

  if (process === 'worker') {
    const network = env.SUI_NETWORK ?? 'testnet';
    const issuer = checkSigner(env, network, 'SUI_ISSUER_KMS_KEY_ID', 'SUI_ISSUER_PRIVATE_KEY', 'issuer signer');
    if (issuer) errors.push(issuer);
    // The same comparison provisioning.worker.ts makes, so the signer is required exactly when it runs.
    if (env.ORG_PROVISION_WORKER_ENABLED === 'true') {
      const admin = checkSigner(
        env,
        network,
        'SUI_PROGRAM_ADMIN_KMS_KEY_ID',
        'SUI_PROGRAM_ADMIN_PRIVATE_KEY',
        'program admin signer (ORG_PROVISION_WORKER_ENABLED=true)',
      );
      if (admin) errors.push(admin);
    }
    // org-setup runs nothing but the provisioning loop, which only starts with the flag on.
    if (env.WORKER_JOBS === 'org-setup' && env.ORG_PROVISION_WORKER_ENABLED !== 'true')
      errors.push('WORKER_JOBS=org-setup needs ORG_PROVISION_WORKER_ENABLED=true: otherwise the worker runs nothing');
  }

  return { errors, disabledFeatures };
}

export class InvalidEnvironmentError extends Error {
  constructor(process: ProcessKind, errors: string[]) {
    super(`Invalid environment for the ${process} process:\n${errors.map((e) => `  - ${e}`).join('\n')}`);
    this.name = 'InvalidEnvironmentError';
  }
}

/**
 * Throws `InvalidEnvironmentError` listing every problem at once, so one restart fixes them all.
 * Returns the feature secrets left unset, for the caller to log.
 */
export function assertValidEnv(process: ProcessKind, env: NodeJS.ProcessEnv = globalThis.process.env): string[] {
  const { errors, disabledFeatures } = validateEnv(process, env);
  if (errors.length > 0) throw new InvalidEnvironmentError(process, errors);
  return disabledFeatures;
}
