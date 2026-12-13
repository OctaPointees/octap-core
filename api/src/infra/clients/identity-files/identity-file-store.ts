import {
  DeleteObjectsCommand,
  GetObjectCommand,
  ListObjectsV2Command,
  PutObjectCommand,
  S3Client,
} from '@aws-sdk/client-s3';

/**
 * Where identity files live when they are not in Postgres: eKYC photos kept for review (`evidence/`)
 * and business registration certificates (`certificates/`). Each object is sealed by Core
 * (`OrganizationIdentityCipher`) before it leaves, so the bucket only ever holds ciphertext; the
 * bucket adds its own KMS encryption. `configured` is false without `IDENTITY_FILES_BUCKET`, and the
 * files then stay in Postgres as before. Tests replace it with an in-memory store.
 */
export abstract class IdentityFileStore {
  abstract readonly configured: boolean;
  abstract put(key: string, body: Buffer): Promise<void>;
  abstract get(key: string): Promise<Buffer>;
  /** Deletes these objects; a missing one is not an error. */
  abstract delete(keys: string[]): Promise<void>;
  /** Objects under `prefix` last written before `before`, for the sweep of orphans. */
  abstract list(prefix: string, before: Date): Promise<string[]>;
}

/**
 * The identity-files bucket on S3: private, SSE-KMS with its own key by the bucket's default
 * (infra/staging/identity-files.tf). Credentials come from the task role. `IDENTITY_FILES_S3_ENDPOINT`
 * points at an S3-compatible store for local development (MinIO in docker-compose.yml).
 */
export class S3IdentityFileStore extends IdentityFileStore {
  readonly configured: boolean;
  private readonly bucket: string;
  private readonly endpoint?: string;
  private readonly region: string;
  private client?: S3Client;

  constructor(env: NodeJS.ProcessEnv = process.env, client?: S3Client) {
    super();
    this.bucket = env.IDENTITY_FILES_BUCKET ?? '';
    this.configured = this.bucket !== '';
    this.endpoint = env.IDENTITY_FILES_S3_ENDPOINT || undefined;
    this.region = env.AWS_REGION || 'ap-southeast-1';
    this.client = client;
  }

  private s3(): S3Client {
    this.client ??= new S3Client({
      region: this.region,
      ...(this.endpoint ? { endpoint: this.endpoint, forcePathStyle: true } : {}),
    });
    return this.client;
  }

  async put(key: string, body: Buffer): Promise<void> {
    await this.s3().send(
      new PutObjectCommand({ Bucket: this.bucket, Key: key, Body: body, ContentType: 'application/octet-stream' }),
    );
  }

  async get(key: string): Promise<Buffer> {
    const answer = await this.s3().send(new GetObjectCommand({ Bucket: this.bucket, Key: key }));
    if (!answer.Body) throw new Error(`S3 gave no body for ${key}`);
    return Buffer.from(await answer.Body.transformToByteArray());
  }

  async delete(keys: string[]): Promise<void> {
    for (let start = 0; start < keys.length; start += 1000) {
      const batch = keys.slice(start, start + 1000);
      await this.s3().send(
        new DeleteObjectsCommand({
          Bucket: this.bucket,
          Delete: { Objects: batch.map((Key) => ({ Key })), Quiet: true },
        }),
      );
    }
  }

  async list(prefix: string, before: Date): Promise<string[]> {
    const keys: string[] = [];
    let token: string | undefined;
    do {
      const page = await this.s3().send(
        new ListObjectsV2Command({ Bucket: this.bucket, Prefix: prefix, ContinuationToken: token }),
      );
      for (const item of page.Contents ?? [])
        if (item.Key && item.LastModified && item.LastModified < before) keys.push(item.Key);
      token = page.IsTruncated ? page.NextContinuationToken : undefined;
    } while (token);
    return keys;
  }
}

export const evidenceKey = (verificationId: string) => `evidence/${verificationId}`;
export const certificateKey = (certificateId: string) => `certificates/${certificateId}`;
/** A certificate's authorization letter and its representative's CCCD photos, under the same prefix. */
export const authorizationKey = (certificateId: string) => `certificates/${certificateId}-authorization`;
export const representativePhotosKey = (certificateId: string) => `certificates/${certificateId}-representative`;
