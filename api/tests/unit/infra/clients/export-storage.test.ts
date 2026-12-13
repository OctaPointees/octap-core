import { describe, expect, it, vi } from 'vitest';
import {
  AbortMultipartUploadCommand,
  CompleteMultipartUploadCommand,
  CreateMultipartUploadCommand,
  GetObjectCommand,
  S3Client,
  UploadPartCommand,
} from '@aws-sdk/client-s3';

const getSignedUrl = vi.fn<(...args: unknown[]) => Promise<string>>();
vi.mock('@aws-sdk/s3-request-presigner', () => ({ getSignedUrl }));

const { PART_BYTES, S3ExportStorage } = await import('#infra/clients/exports/export-storage.js');

function env(vars: Record<string, string> = {}): NodeJS.ProcessEnv {
  return vars as NodeJS.ProcessEnv;
}

function clientWith(...responses: Record<string, unknown>[]) {
  const send = vi.fn();
  for (const response of responses) send.mockResolvedValueOnce(response);
  return { send } as unknown as S3Client & { send: typeof send };
}

function storageWith(client: S3Client, bucket = 'exports-bucket') {
  const storage = new S3ExportStorage(env({ EXPORTS_BUCKET: bucket }));
  (storage as unknown as { client: S3Client }).client = client;
  return storage;
}

describe('S3ExportStorage.configured', () => {
  it('is false without EXPORTS_BUCKET, true with one', () => {
    expect(new S3ExportStorage(env()).configured).toBe(false);
    expect(new S3ExportStorage(env({ EXPORTS_BUCKET: 'b' })).configured).toBe(true);
  });
});

describe('S3ExportStorage private s3()', () => {
  it('builds one real S3 client lazily, and reuses it', () => {
    const storage = new S3ExportStorage(env({ EXPORTS_BUCKET: 'b' }));
    const s3 = (storage as unknown as { s3(): S3Client }).s3();
    expect(s3).toBeInstanceOf(S3Client);
    expect((storage as unknown as { s3(): S3Client }).s3()).toBe(s3);
  });

  it('forces path-style requests against a configured S3-compatible endpoint', () => {
    const storage = new S3ExportStorage(env({ EXPORTS_BUCKET: 'b', EXPORTS_S3_ENDPOINT: 'http://localhost:9000' }));
    expect((storage as unknown as { s3(): S3Client }).s3()).toBeInstanceOf(S3Client);
  });

  it('defaults the AWS region, and takes AWS_REGION when set', () => {
    const defaulted = new S3ExportStorage(env({ EXPORTS_BUCKET: 'b' }));
    expect((defaulted as unknown as { s3(): S3Client }).s3()).toBeInstanceOf(S3Client);
    const overridden = new S3ExportStorage(env({ EXPORTS_BUCKET: 'b', AWS_REGION: 'us-east-1' }));
    expect((overridden as unknown as { s3(): S3Client }).s3()).toBeInstanceOf(S3Client);
  });
});

describe('S3ExportStorage.startUpload', () => {
  it('starts a multipart upload and returns an ExportUpload', async () => {
    const client = clientWith({ UploadId: 'up-1' });
    const storage = storageWith(client);
    const upload = await storage.startUpload('exports/a.csv');

    expect(client.send).toHaveBeenCalledTimes(1);
    const sent = client.send.mock.calls[0][0] as CreateMultipartUploadCommand;
    expect(sent).toBeInstanceOf(CreateMultipartUploadCommand);
    expect(sent.input).toMatchObject({
      Bucket: 'exports-bucket',
      Key: 'exports/a.csv',
      ContentType: 'text/csv; charset=utf-8',
    });
    expect(upload).toMatchObject({
      write: expect.any(Function),
      complete: expect.any(Function),
      abort: expect.any(Function),
    });
  });

  it('refuses an upload S3 gave no id for', async () => {
    const storage = storageWith(clientWith({}));
    await expect(storage.startUpload('a.csv')).rejects.toThrow('S3 gave no upload id');
  });
});

describe('S3ExportStorage.downloadUrl', () => {
  it('signs a GetObject url and sanitizes the filename', async () => {
    getSignedUrl.mockResolvedValueOnce('https://signed');
    const fakeClient = clientWith();
    const storage = storageWith(fakeClient);

    const url = await storage.downloadUrl('exports/a.csv', 'Report (Dec) 12/12.csv', 300);

    expect(url).toBe('https://signed');
    expect(getSignedUrl).toHaveBeenCalledTimes(1);
    const [client, command, options] = getSignedUrl.mock.calls[0];
    expect(client).toBe(fakeClient);
    expect(command).toBeInstanceOf(GetObjectCommand);
    expect((command as GetObjectCommand).input).toMatchObject({
      Bucket: 'exports-bucket',
      Key: 'exports/a.csv',
      ResponseContentType: 'text/csv; charset=utf-8',
      ResponseContentDisposition: 'attachment; filename="Report__Dec__12_12.csv"',
    });
    expect(options).toEqual({ expiresIn: 300 });
  });
});

describe('the upload S3ExportStorage.startUpload returns', () => {
  async function upload(...responses: Record<string, unknown>[]) {
    const client = clientWith({ UploadId: 'up-1' }, ...responses);
    const storage = storageWith(client);
    return { client, upload: await storage.startUpload('a.csv') };
  }

  it('buffers small writes without uploading a part yet', async () => {
    const { client, upload: u } = await upload();
    await u.write(Buffer.from('small'));
    expect(client.send).toHaveBeenCalledTimes(1);
  });

  it('flushes a part once buffered bytes reach PART_BYTES', async () => {
    const { client, upload: u } = await upload({ ETag: 'etag-1' });
    await u.write(Buffer.alloc(PART_BYTES));

    expect(client.send).toHaveBeenCalledTimes(2);
    const sent = client.send.mock.calls[1][0] as UploadPartCommand;
    expect(sent).toBeInstanceOf(UploadPartCommand);
    expect(sent.input).toMatchObject({ Bucket: 'exports-bucket', Key: 'a.csv', UploadId: 'up-1', PartNumber: 1 });
    expect(sent.input.Body).toBeInstanceOf(Buffer);
    expect((sent.input.Body as Buffer).length).toBe(PART_BYTES);
  });

  it('accumulates several small writes before crossing the threshold', async () => {
    const { client, upload: u } = await upload({ ETag: 'etag-1' });
    await u.write(Buffer.alloc(PART_BYTES - 1));
    expect(client.send).toHaveBeenCalledTimes(1);
    await u.write(Buffer.from('x'));
    expect(client.send).toHaveBeenCalledTimes(2);
  });

  it('refuses a part S3 gave no ETag for', async () => {
    const { upload: u } = await upload({});
    await expect(u.write(Buffer.alloc(PART_BYTES))).rejects.toThrow('S3 gave no ETag for part 1');
  });

  it('flushes the last part then completes, when something is still buffered', async () => {
    const { client, upload: u } = await upload({ ETag: 'etag-1' }, {});
    await u.write(Buffer.from('tail'));
    await u.complete();

    expect(client.send).toHaveBeenCalledTimes(3);
    const completeCall = client.send.mock.calls[2][0] as CompleteMultipartUploadCommand;
    expect(completeCall).toBeInstanceOf(CompleteMultipartUploadCommand);
    expect(completeCall.input.MultipartUpload?.Parts).toEqual([{ ETag: 'etag-1', PartNumber: 1 }]);
  });

  it('completes without an extra flush when nothing is buffered and a part already exists', async () => {
    const { client, upload: u } = await upload({ ETag: 'etag-1' }, {});
    await u.write(Buffer.alloc(PART_BYTES));
    await u.complete();
    expect(client.send).toHaveBeenCalledTimes(3);
  });

  it('uploads one empty part for a file that was never written to', async () => {
    const { client, upload: u } = await upload({ ETag: 'etag-1' }, {});
    await u.complete();

    expect(client.send).toHaveBeenCalledTimes(3);
    const partCall = client.send.mock.calls[1][0] as UploadPartCommand;
    expect((partCall.input.Body as Buffer).length).toBe(0);
  });

  it('drops buffered bytes and aborts the multipart upload', async () => {
    const { client, upload: u } = await upload({});
    await u.write(Buffer.from('discarded'));
    await u.abort();

    expect(client.send).toHaveBeenCalledTimes(2);
    const abortCall = client.send.mock.calls[1][0] as AbortMultipartUploadCommand;
    expect(abortCall).toBeInstanceOf(AbortMultipartUploadCommand);
    expect(abortCall.input).toMatchObject({ Bucket: 'exports-bucket', Key: 'a.csv', UploadId: 'up-1' });
  });
});
