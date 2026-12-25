import { PutObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import { randomUUID } from 'node:crypto';
import type { PresignUploadRequest } from '@docprint/shared-public';
import type { AppConfig } from './config.js';

export interface SignedUploadResult {
  key: string;
  uploadUrl: string;
  exactByteLength: number;
  contentType: string;
  expiresInSec: number;
}

export function createR2Client(cfg: AppConfig): S3Client | null {
  if (!cfg.R2_ACCOUNT_ID || !cfg.R2_ACCESS_KEY_ID || !cfg.R2_SECRET_ACCESS_KEY) {
    return null;
  }
  return new S3Client({
    region: 'auto',
    endpoint: `https://${cfg.R2_ACCOUNT_ID}.r2.cloudflarestorage.com`,
    credentials: {
      accessKeyId: cfg.R2_ACCESS_KEY_ID,
      secretAccessKey: cfg.R2_SECRET_ACCESS_KEY,
    },
  });
}

// R2 lacks S3 Presigned POST (content-length-range), so we sign EXACT Content-Length + Content-Type.
export async function createExactPresignedPut(
  client: S3Client,
  cfg: AppConfig,
  jobId: string,
  req: PresignUploadRequest,
): Promise<SignedUploadResult> {
  if (req.exactByteLength <= 0 || req.exactByteLength > cfg.R2_MAX_UPLOAD_BYTES) {
    throw new Error(`UPLOAD_SIZE_OUT_OF_BOUNDS:${cfg.R2_MAX_UPLOAD_BYTES}`);
  }
  const key = `originals/${jobId}/${randomUUID()}`;
  const expiresInSec = 300;
  const cmd = new PutObjectCommand({
    Bucket: cfg.R2_BUCKET,
    Key: key,
    ContentType: req.contentType,
    ContentLength: req.exactByteLength,
  });
  const uploadUrl = await getSignedUrl(client, cmd, { expiresIn: expiresInSec });
  return {
    key,
    uploadUrl,
    exactByteLength: req.exactByteLength,
    contentType: req.contentType,
    expiresInSec,
  };
}
