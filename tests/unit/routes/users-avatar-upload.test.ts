import { describe, it, expect, beforeEach, vi } from 'vitest';
import { Hono } from 'hono';
import sharp from 'sharp';

// POST /users/me/avatar trusted the browser's file.type and handed the bytes to
// sharp unguarded, so a cut-off download or a mislabeled file answered a logged
// 500 and the settings form said "Please try again" forever (KAN-431). Real
// sharp runs here; only R2 and the user row are faked.
const s3Send = vi.hoisted(() => vi.fn());
vi.mock('@aws-sdk/client-s3', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@aws-sdk/client-s3')>();
  return {
    ...actual,
    S3Client: class {
      send = s3Send;
    },
  };
});
vi.mock('@aws-sdk/s3-request-presigner', () => ({
  getSignedUrl: vi.fn().mockResolvedValue('https://r2.example/avatar.webp?sig=1'),
}));
const userRepository = vi.hoisted(() => ({ update: vi.fn() }));
vi.mock('../../../src/repositories/user.repository.js', () => ({ userRepository }));

const { userRoutes } = await import('../../../src/routes/users.js');
const { errorHandler } = await import('../../../src/middleware/error-handler.js');

const USER_ID = '11111111-1111-4111-8111-111111111111';
const UNREADABLE = 'Could not read this image. Please choose a valid JPEG, PNG, or WebP file.';

function makeApp() {
  const app = new Hono();
  app.onError(errorHandler);
  app.use('/users/*', async (c, next) => {
    c.set('user', { id: USER_ID });
    await next();
  });
  app.route('/users', userRoutes);
  return app;
}

function postFile(bytes: Uint8Array, name: string, type: string) {
  const form = new FormData();
  form.append('file', new File([bytes], name, { type }));
  return makeApp().request('/users/me/avatar', { method: 'POST', body: form });
}

const realJpeg = () =>
  sharp({ create: { width: 300, height: 300, channels: 3, background: '#3366cc' } })
    .jpeg()
    .toBuffer();

describe('POST /users/me/avatar', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    s3Send.mockResolvedValue({});
    userRepository.update.mockResolvedValue(undefined);
  });

  it('uploads a real JPEG (control)', async () => {
    const res = await postFile(new Uint8Array(await realJpeg()), 'me.jpg', 'image/jpeg');
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      avatarUrl: 'https://r2.example/avatar.webp?sig=1',
      r2Key: `r2:avatars/${USER_ID}.webp`,
    });
    expect(s3Send).toHaveBeenCalledTimes(1);
    expect(userRepository.update).toHaveBeenCalledWith(USER_ID, {
      avatarUrl: `r2:avatars/${USER_ID}.webp`,
    });
  });

  it('answers 400 for bytes that are not an image but are named .png', async () => {
    const res = await postFile(new TextEncoder().encode('garbage'), 'x.png', 'image/png');
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({
      error: { code: 'VALIDATION_ERROR', message: UNREADABLE, status: 400 },
    });
    expect(s3Send).not.toHaveBeenCalled();
    expect(userRepository.update).not.toHaveBeenCalled();
  });

  it('answers 400 for a JPEG cut off part way (an interrupted download)', async () => {
    const jpeg = await realJpeg();
    const res = await postFile(new Uint8Array(jpeg.subarray(0, Math.floor(jpeg.length / 3))), 'me.jpg', 'image/jpeg');
    expect(res.status).toBe(400);
    expect((await res.json()).error.message).toBe(UNREADABLE);
    expect(s3Send).not.toHaveBeenCalled();
  });

  it('still answers 500 when the R2 write fails', async () => {
    s3Send.mockRejectedValue(new Error('R2 down'));
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const res = await postFile(new Uint8Array(await realJpeg()), 'me.jpg', 'image/jpeg');
    expect(res.status).toBe(500);
    expect(userRepository.update).not.toHaveBeenCalled();
  });

  it('answers 400 for a body that is not multipart', async () => {
    const res = await makeApp().request('/users/me/avatar', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ file: 'x' }),
    });
    expect(res.status).toBe(400);
    expect((await res.json()).error).toEqual({
      code: 'VALIDATION_ERROR',
      message: 'Expected a multipart/form-data upload',
      status: 400,
    });
  });

  it('answers 400 for a multipart body with no boundary', async () => {
    const res = await makeApp().request('/users/me/avatar', {
      method: 'POST',
      headers: { 'Content-Type': 'multipart/form-data' },
      body: 'garbage',
    });
    expect(res.status).toBe(400);
  });

  it('treats a text "file" field as no file', async () => {
    const form = new FormData();
    form.append('file', 'not a file');
    const res = await makeApp().request('/users/me/avatar', { method: 'POST', body: form });
    expect(res.status).toBe(400);
    expect((await res.json()).error.message).toBe('No file provided');
  });
});
