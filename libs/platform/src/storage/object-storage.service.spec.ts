import type { ConfigService } from '@nestjs/config';
import { ObjectStorageService } from './object-storage.service';

const storage = (env: Record<string, string>) =>
  new ObjectStorageService({ get: (key: string) => env[key] } as unknown as ConfigService);

describe('ObjectStorageService.isImageUrlFor', () => {
  const s3 = storage({ AWS_S3_BUCKET: 'cm', AWS_S3_PUBLIC_URL: 'https://cdn.example.com/' });

  it('accepts what presignImageUpload returns, image prefix included', () => {
    expect(s3.isImageUrlFor('https://cdn.example.com/public/images/certificates/templates/t1/logo/a.png', 'certificates/templates')).toBe(true);
  });

  it('rejects the prefix without the image root, other folders and foreign hosts', () => {
    expect(s3.isImageUrlFor('https://cdn.example.com/certificates/templates/t1/logo/a.png', 'certificates/templates')).toBe(false);
    expect(s3.isImageUrlFor('https://cdn.example.com/public/images/courses/a.png', 'certificates/templates')).toBe(false);
    expect(s3.isImageUrlFor('https://evil.example.com/public/images/certificates/templates/a.png', 'certificates/templates')).toBe(false);
    expect(s3.isImageUrlFor('https://cdn.example.com/public/images/certificates/templates/../x.png', 'certificates/templates')).toBe(false);
  });

  it('follows AWS_S3_IMAGE_PREFIX', () => {
    const custom = storage({ AWS_S3_BUCKET: 'cm', AWS_S3_PUBLIC_URL: 'https://cdn.example.com', AWS_S3_IMAGE_PREFIX: '/img/' });
    expect(custom.isImageUrlFor('https://cdn.example.com/img/certificates/templates/a.png', 'certificates/templates')).toBe(true);
  });
});

describe('ObjectStorageService.presignImageUpload', () => {
  const env = process.env;
  beforeAll(() => {
    process.env = { ...env, AWS_ACCESS_KEY_ID: 'test', AWS_SECRET_ACCESS_KEY: 'test' };
  });
  afterAll(() => {
    process.env = env;
  });

  it('asks the browser to store the image as immutable, without signing that header', async () => {
    const result = await storage({ AWS_S3_BUCKET: 'cm' }).presignImageUpload({
      prefix: 'courses/c1/cover',
      filename: 'a.webp',
      contentType: 'image/webp',
      sizeBytes: 10,
    });
    if (result.isFail) throw result.error;

    expect(result.value.headers).toEqual({
      'Content-Type': 'image/webp',
      'Cache-Control': 'public, max-age=31536000, immutable',
    });
    expect(new URL(result.value.uploadUrl).searchParams.get('X-Amz-SignedHeaders')).not.toContain('cache-control');
  });
});

describe('ObjectStorageService.uploadedVideoKey', () => {
  const s3 = storage({ AWS_S3_BUCKET: 'cm', AWS_S3_PUBLIC_URL: 'https://cdn.example.com/' });
  const prefix = 'courses/c1/lessons/l1';

  it('reads the key back from a public or private upload of this lesson', () => {
    expect(s3.uploadedVideoKey('https://cdn.example.com/public/videos/courses/c1/lessons/l1/4d7b-aa.mp4', prefix)).toBe(
      'public/videos/courses/c1/lessons/l1/4d7b-aa.mp4',
    );
    expect(s3.uploadedVideoKey('https://bucket.s3.amazonaws.com/private/course-videos/courses/c1/lessons/l1/ab12.webm?X-Amz=1', prefix)).toBe(
      'private/course-videos/courses/c1/lessons/l1/ab12.webm',
    );
  });

  it('ignores external videos, other lessons and odd file names', () => {
    expect(s3.uploadedVideoKey('https://www.youtube.com/watch?v=1', prefix)).toBeNull();
    expect(s3.uploadedVideoKey('https://cdn.example.com/public/videos/courses/c1/lessons/l2/ab.mp4', prefix)).toBeNull();
    expect(s3.uploadedVideoKey('https://cdn.example.com/public/videos/courses/c1/lessons/l1/../l2/ab.mp4', prefix)).toBeNull();
    expect(s3.uploadedVideoKey('not a url', prefix)).toBeNull();
  });
});
