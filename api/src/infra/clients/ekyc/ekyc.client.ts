import { Injectable, Logger, ServiceUnavailableException } from '@nestjs/common';

/** One uploaded photo, as Core received it. */
export interface EkycImage {
  buffer: Buffer;
  mimetype: string;
}

export interface EkycChallenge {
  challengeId: string;
  actions: string[];
  /** Unix seconds. */
  expiresAt: number;
  token: string;
}

export interface EkycVerificationInput {
  token: string;
  frames: EkycImage[];
  front: EkycImage;
  back: EkycImage;
  mirrored: boolean;
  expectedNationalId?: string;
  expectedFullName?: string;
}

/** The eKYC service's answer to `POST /v1/verifications` (ekyc/README.md). */
export interface EkycVerification {
  status: 'passed' | 'review' | 'failed';
  reasons: string[];
  challengeId: string | null;
  liveness: { passed: boolean; reasons: string[]; liveScore: number | null; frames: unknown[] } | null;
  faceMatch: { score: number | null; threshold: number; matched: boolean } | null;
  idCard: {
    nationalId: string | null;
    fullName: string | null;
    dateOfBirth: string | null;
    sex: string | null;
    expiryDate: string | null;
    issueDate: string | null;
    address: string | null;
    sources: string[];
    conflicts: string[];
  } | null;
}

/**
 * What the eKYC service read from a business registration certificate (`POST /v1/certificates/read`):
 * the tax ID, the company's name, and every legal representative with their ID number. Null fields: not
 * on it, or unreadable; nothing is guessed.
 */
export interface CertificateReading {
  /** Whether it reads as a business registration certificate (Giấy chứng nhận đăng ký doanh nghiệp). */
  isCertificate: boolean;
  /** Mã số doanh nghiệp: 10 digits, or with a `-NNN` branch suffix. */
  taxId: string | null;
  companyName: string | null;
  representatives: { fullName: string; nationalId: string | null }[];
  /** `pdf-text` (the PDF's own text) or `ocr`. */
  source?: string;
}

/**
 * The eKYC service's reading of a card alone (`POST /v1/id-cards/read`): `readable` is whether the card
 * would give no reason of its own in a verification; `issues` are those reasons, then hints why.
 */
export interface EkycCardReading {
  readable: boolean;
  issues: string[];
}

/** The eKYC service refused a request it should have taken (a bad photo is a 4xx with a reason). */
export class EkycRequestError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

/**
 * How long Core waits for the eKYC service. A card that can't be read runs every fallback (tens of
 * seconds on a small CPU), and the service takes one request at a time per task: a second person
 * sending photos meanwhile waits for the first.
 */
const TIMEOUT_MS = 120_000;

/** Whether the eKYC service is set up: `EKYC_URL` and `EKYC_SERVICE_KEY`. */
export function ekycConfigured(): boolean {
  return Boolean(process.env.EKYC_URL?.trim() && process.env.EKYC_SERVICE_KEY?.trim());
}

/**
 * The internal eKYC service (`ekyc/`): reachable only inside the VPC, with the shared bearer key.
 * It keeps nothing; Core decides what its answer means.
 */
@Injectable()
export class EkycClient {
  private readonly logger = new Logger(EkycClient.name);

  async challenge(): Promise<EkycChallenge> {
    return (await this.call('/v1/liveness/challenges', { method: 'POST' })) as EkycChallenge;
  }

  async verify(input: EkycVerificationInput): Promise<EkycVerification> {
    const form = new FormData();
    form.append('token', input.token);
    input.frames.forEach((frame, index) => form.append('frames', blob(frame), `frame-${index}`));
    form.append('front', blob(input.front), 'front');
    form.append('back', blob(input.back), 'back');
    form.append('mirrored', String(input.mirrored));
    if (input.expectedNationalId) form.append('expectedNationalId', input.expectedNationalId);
    if (input.expectedFullName) form.append('expectedFullName', input.expectedFullName);
    return (await this.call('/v1/verifications', { method: 'POST', body: form })) as EkycVerification;
  }

  /** Reads the two sides of a CCCD alone, before a verification: whether the photos will do. */
  async readCard(front: EkycImage, back: EkycImage): Promise<EkycCardReading> {
    const form = new FormData();
    form.append('front', blob(front), 'front');
    form.append('back', blob(back), 'back');
    const answer = (await this.call('/v1/id-cards/read', { method: 'POST', body: form })) as Partial<EkycCardReading>;
    return {
      readable: answer.readable === true,
      issues: Array.isArray(answer.issues) ? answer.issues.filter((issue) => typeof issue === 'string') : [],
    };
  }

  /** Reads a business registration certificate (a PDF or a photo) by OCR; Core compares what it read. */
  async readCertificate(file: { mimetype: string; data: Buffer }): Promise<CertificateReading> {
    const form = new FormData();
    form.append('file', blob({ buffer: file.data, mimetype: file.mimetype }), 'certificate');
    const answer = (await this.call('/v1/certificates/read', { method: 'POST', body: form })) as CertificateReading;
    return {
      isCertificate: answer.isCertificate === true,
      taxId: typeof answer.taxId === 'string' ? answer.taxId : null,
      companyName: typeof answer.companyName === 'string' ? answer.companyName : null,
      representatives: Array.isArray(answer.representatives)
        ? answer.representatives.filter((item) => typeof item?.fullName === 'string')
        : [],
      ...(answer.source ? { source: answer.source } : {}),
    };
  }

  private async call(path: string, init: RequestInit): Promise<unknown> {
    const base = process.env.EKYC_URL?.trim();
    const key = process.env.EKYC_SERVICE_KEY?.trim();
    if (!base || !key) throw new ServiceUnavailableException('Identity verification is not set up here (EKYC_URL)');
    let response: Response;
    try {
      response = await fetch(new URL(path, base), {
        ...init,
        headers: { authorization: `Bearer ${key}` },
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
    } catch (error) {
      this.logger.error(`eKYC ${path} unreachable: ${error instanceof Error ? error.message : String(error)}`);
      throw new ServiceUnavailableException('Identity verification is unavailable; try again in a few minutes');
    }
    const body = (await response.json().catch(() => null)) as { error?: string; message?: string } | null;
    if (response.ok && body) return body;
    if (response.status >= 400 && response.status < 500 && response.status !== 401)
      throw new EkycRequestError(response.status, body?.error ?? 'invalid_request', body?.message ?? 'Invalid photos');
    this.logger.error(`eKYC ${path} answered ${response.status} ${body?.error ?? ''}`);
    throw new ServiceUnavailableException('Identity verification is unavailable; try again in a few minutes');
  }
}

function blob(image: EkycImage): Blob {
  return new Blob([new Uint8Array(image.buffer)], { type: image.mimetype || 'application/octet-stream' });
}
