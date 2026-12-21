import { DeleteObjectsCommand, GetObjectCommand, NoSuchKey, PutObjectCommand, S3Client } from '@aws-sdk/client-s3';

/** The object a campaign picture is kept under: its organization, campaign and own id. */
export const campaignImageKey = (organizationId: string, campaignId: string, imageId: string) =>
  `campaigns/${organizationId}/${campaignId}/${imageId}`;

/** A picture as stored. */
export interface StoredCampaignImage {
  body: Buffer;
  contentType: string;
}

/**
 * Where campaign pictures live: a private bucket that Core alone reads and writes, and serves from
 * `GET /v1/public/campaign-images/...`. `configured` is false without `CAMPAIGN_IMAGES_BUCKET`, and
 * uploading a picture then answers 503. Tests replace it with an in-memory store.
 */
export abstract class CampaignImageStore {
  abstract readonly configured: boolean;
  abstract put(key: string, body: Buffer, contentType: string): Promise<void>;
  /** The picture, or undefined when there is none under `key`. */
  abstract get(key: string): Promise<StoredCampaignImage | undefined>;
  /** Deletes these objects; a missing one is not an error. */
  abstract delete(keys: string[]): Promise<void>;
}

/**
 * The campaign-images bucket on S3: private, SSE-S3 by the bucket's default
 * (infra/staging/campaign-images.tf). Credentials come from the task role. `CAMPAIGN_IMAGES_S3_ENDPOINT`
 * points at an S3-compatible store for local development (MinIO in docker-compose.yml).
 */
export class S3CampaignImageStore extends CampaignImageStore {
  readonly configured: boolean;
  private readonly bucket: string;
  private readonly endpoint?: string;
  private readonly region: string;
  private client?: S3Client;

  constructor(env: NodeJS.ProcessEnv = process.env, client?: S3Client) {
    super();
    this.bucket = env.CAMPAIGN_IMAGES_BUCKET ?? '';
    this.configured = this.bucket !== '';
    this.endpoint = env.CAMPAIGN_IMAGES_S3_ENDPOINT || undefined;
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

  async put(key: string, body: Buffer, contentType: string): Promise<void> {
    await this.s3().send(new PutObjectCommand({ Bucket: this.bucket, Key: key, Body: body, ContentType: contentType }));
  }

  async get(key: string): Promise<StoredCampaignImage | undefined> {
    try {
      const answer = await this.s3().send(new GetObjectCommand({ Bucket: this.bucket, Key: key }));
      if (!answer.Body) throw new Error(`S3 gave no body for ${key}`);
      return {
        body: Buffer.from(await answer.Body.transformToByteArray()),
        contentType: answer.ContentType ?? 'application/octet-stream',
      };
    } catch (error) {
      if (error instanceof NoSuchKey) return undefined;
      throw error;
    }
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
}
