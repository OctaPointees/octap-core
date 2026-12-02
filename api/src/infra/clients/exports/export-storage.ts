import {
  AbortMultipartUploadCommand,
  CompleteMultipartUploadCommand,
  CreateMultipartUploadCommand,
  GetObjectCommand,
  S3Client,
  UploadPartCommand,
} from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';

/** A file being written: parts go up as they fill, so memory holds one part at most. */
export interface ExportUpload {
  write(chunk: Buffer): Promise<void>;
  /** Uploads what is left and makes the object visible. */
  complete(): Promise<void>;
  /** Drops everything uploaded so far; the object never appears. */
  abort(): Promise<void>;
}

/**
 * Where background export files live (OCT-402). `configured` is false without `EXPORTS_BUCKET`, and the
 * export-job routes then answer 503. Tests replace it with an in-memory store.
 */
export abstract class ExportStorage {
  abstract readonly configured: boolean;
  abstract startUpload(key: string): Promise<ExportUpload>;
  /** A short-lived URL that downloads the object as `filename`. */
  abstract downloadUrl(key: string, filename: string, ttlSeconds: number): Promise<string>;
}

/** S3's smallest part, except the last. Parts this size keep a 2,000,000-row file under 10,000 parts. */
export const PART_BYTES = 8 * 1024 * 1024;

/**
 * The exports bucket on S3: private, SSE-KMS by the bucket's default (infra/staging/exports.tf), so no
 * key is named here. Credentials come from the task role. `EXPORTS_S3_ENDPOINT` points at an
 * S3-compatible store for local development (MinIO in docker-compose.yml), with path-style URLs.
 */
export class S3ExportStorage extends ExportStorage {
  readonly configured: boolean;
  private readonly bucket: string;
  private client?: S3Client;

  constructor(env: NodeJS.ProcessEnv = process.env) {
    super();
    this.bucket = env.EXPORTS_BUCKET ?? '';
    this.configured = this.bucket !== '';
    this.endpoint = env.EXPORTS_S3_ENDPOINT || undefined;
    this.region = env.AWS_REGION || 'ap-southeast-1';
  }

  private readonly endpoint?: string;
  private readonly region: string;

  private s3(): S3Client {
    this.client ??= new S3Client({
      region: this.region,
      ...(this.endpoint ? { endpoint: this.endpoint, forcePathStyle: true } : {}),
    });
    return this.client;
  }

  async startUpload(key: string): Promise<ExportUpload> {
    const s3 = this.s3();
    const { UploadId } = await s3.send(
      new CreateMultipartUploadCommand({
        Bucket: this.bucket,
        Key: key,
        ContentType: 'text/csv; charset=utf-8',
      }),
    );
    if (!UploadId) throw new Error('S3 gave no upload id');
    return new S3Upload(s3, this.bucket, key, UploadId);
  }

  downloadUrl(key: string, filename: string, ttlSeconds: number): Promise<string> {
    return getSignedUrl(
      this.s3(),
      new GetObjectCommand({
        Bucket: this.bucket,
        Key: key,
        ResponseContentType: 'text/csv; charset=utf-8',
        ResponseContentDisposition: `attachment; filename="${filename.replace(/[^A-Za-z0-9._-]/g, '_')}"`,
      }),
      { expiresIn: ttlSeconds },
    );
  }
}

class S3Upload implements ExportUpload {
  private buffered: Buffer[] = [];
  private bufferedBytes = 0;
  private readonly parts: { ETag: string; PartNumber: number }[] = [];

  constructor(
    private readonly s3: S3Client,
    private readonly bucket: string,
    private readonly key: string,
    private readonly uploadId: string,
  ) {}

  async write(chunk: Buffer): Promise<void> {
    this.buffered.push(chunk);
    this.bufferedBytes += chunk.length;
    if (this.bufferedBytes >= PART_BYTES) await this.flush();
  }

  async complete(): Promise<void> {
    // A multipart upload needs a part, even an empty file's last (and only) one.
    if (this.bufferedBytes > 0 || this.parts.length === 0) await this.flush();
    await this.s3.send(
      new CompleteMultipartUploadCommand({
        Bucket: this.bucket,
        Key: this.key,
        UploadId: this.uploadId,
        MultipartUpload: { Parts: this.parts },
      }),
    );
  }

  async abort(): Promise<void> {
    this.buffered = [];
    this.bufferedBytes = 0;
    await this.s3.send(
      new AbortMultipartUploadCommand({ Bucket: this.bucket, Key: this.key, UploadId: this.uploadId }),
    );
  }

  private async flush(): Promise<void> {
    const body = Buffer.concat(this.buffered);
    this.buffered = [];
    this.bufferedBytes = 0;
    const PartNumber = this.parts.length + 1;
    const { ETag } = await this.s3.send(
      new UploadPartCommand({ Bucket: this.bucket, Key: this.key, UploadId: this.uploadId, PartNumber, Body: body }),
    );
    if (!ETag) throw new Error(`S3 gave no ETag for part ${PartNumber}`);
    this.parts.push({ ETag, PartNumber });
  }
}
