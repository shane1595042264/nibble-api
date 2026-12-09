import { describe, it, expect, beforeEach, vi } from 'vitest';
import { Hono } from 'hono';

// idx_books_user_catalog spans soft-deleted rows, so add-to-shelf has to take a
// restore branch after a delete instead of inserting into an occupied slot (KAN-295).
const bookRepo = vi.hoisted(() => ({
  findCatalogById: vi.fn(),
  findByUserIdAndCatalogId: vi.fn(),
  findDeletedByUserIdAndCatalogId: vi.fn(),
  restore: vi.fn(),
  create: vi.fn(),
  incrementCatalogUserCount: vi.fn(),
  update: vi.fn(),
}));
vi.mock('../../../src/repositories/book.repository.js', () => ({ bookRepository: bookRepo }));

// The book gets a real processing job, like an upload of the same file (KAN-444).
const processingLogRepo = vi.hoisted(() => ({
  findActiveJobByFileHash: vi.fn(),
  recordMode: vi.fn(),
}));
vi.mock('../../../src/repositories/processing-log.repository.js', () => ({ processingLogRepository: processingLogRepo }));
const processingSvc = vi.hoisted(() => ({ orchestratePipeline: vi.fn() }));
vi.mock('../../../src/services/processing.service.js', () => ({
  processingService: { orchestratePipeline: processingSvc.orchestratePipeline },
  markBookErrored: vi.fn(),
}));
const jobTx = vi.hoisted(() => ({
  insert: () => ({ values: () => ({ returning: () => Promise.resolve([{ id: 'job-shelf' }]) }) }),
}));
const db = vi.hoisted(() => ({ transaction: vi.fn() }));
vi.mock('../../../src/db/index.js', () => ({ db }));

// admin.ts pulls these in at module scope; the add-to-shelf handler touches none of them.
vi.mock('../../../src/repositories/billing.repository.js', () => ({ billingRepository: {} }));
vi.mock('../../../src/repositories/user.repository.js', () => ({ userRepository: {} }));
vi.mock('../../../src/jobs/cleanup.js', () => ({ reclaimCatalogStorage: vi.fn() }));

const { adminRoutes } = await import('../../../src/routes/admin.js');
const { errorHandler } = await import('../../../src/middleware/error-handler.js');

const USER_ID = '11111111-1111-4111-8111-111111111111';
const CATALOG_ID = '22222222-2222-4222-8222-222222222222';
const BOOK_ID = '33333333-3333-4333-8333-333333333333';
const FILE_HASH = 'catalog-file-hash';

// startPipelineAsync defers to a timer and then a dynamic import.
const pipelineStarted = (...args: unknown[]) =>
  vi.waitFor(() => expect(processingSvc.orchestratePipeline).toHaveBeenCalledWith(...args));
const flush = () => new Promise((r) => setTimeout(r, 50));

function makeApp() {
  const app = new Hono();
  app.onError(errorHandler);
  // Mirrors src/index.ts, where authMiddleware sets the user before /admin/*.
  app.use('/admin/*', async (c, next) => {
    c.set('user', { id: USER_ID });
    await next();
  });
  app.route('/admin', adminRoutes);
  return app;
}

const addToShelf = (body?: unknown) =>
  makeApp().request(`/admin/catalog/${CATALOG_ID}/add-to-shelf`, body === undefined
    ? { method: 'POST' }
    : { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });

describe('POST /admin/catalog/:id/add-to-shelf', () => {
  beforeEach(() => {
    for (const fn of Object.values(bookRepo)) fn.mockReset();
    bookRepo.findCatalogById.mockResolvedValue({ id: CATALOG_ID, fileHash: FILE_HASH, userCount: 3 });
    bookRepo.findByUserIdAndCatalogId.mockResolvedValue(null);
    bookRepo.findDeletedByUserIdAndCatalogId.mockResolvedValue(null);
    bookRepo.incrementCatalogUserCount.mockResolvedValue(undefined);
    bookRepo.update.mockResolvedValue(undefined);
    processingLogRepo.findActiveJobByFileHash.mockReset().mockResolvedValue(null);
    processingLogRepo.recordMode.mockReset().mockResolvedValue(undefined);
    processingSvc.orchestratePipeline.mockReset().mockResolvedValue(undefined);
    db.transaction.mockReset().mockImplementation(async (cb: (tx: unknown) => unknown) => cb(jobTx));
  });

  it('restores the soft-deleted row instead of inserting into its occupied unique slot', async () => {
    bookRepo.findDeletedByUserIdAndCatalogId.mockResolvedValue({ id: BOOK_ID, deletedAt: new Date() });
    bookRepo.restore.mockResolvedValue({ id: BOOK_ID, deletedAt: null, processingStatus: 'pending' });

    const res = await addToShelf();
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({
      book: { id: BOOK_ID, deletedAt: null },
      restored: true,
      alreadyExists: false,
    });

    // The INSERT that used to raise 23505 must not run at all.
    expect(bookRepo.create).not.toHaveBeenCalled();
    expect(bookRepo.restore).toHaveBeenCalledWith(BOOK_ID, { processingStatus: 'pending' });
  });

  it('does not count a restore as a new adopter', async () => {
    bookRepo.findDeletedByUserIdAndCatalogId.mockResolvedValue({ id: BOOK_ID });
    bookRepo.restore.mockResolvedValue({ id: BOOK_ID, deletedAt: null });

    await addToShelf();
    expect(bookRepo.incrementCatalogUserCount).not.toHaveBeenCalled();
  });

  it('surfaces a lost restore as a 409, never as { book: null }', async () => {
    bookRepo.findDeletedByUserIdAndCatalogId.mockResolvedValue({ id: BOOK_ID });
    bookRepo.restore.mockResolvedValue(null); // UPDATE ... returning() matched nothing

    const res = await addToShelf();
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ error: { code: 'CONFLICT' } });
    expect(db.transaction).not.toHaveBeenCalled();
  });

  it('bumps the catalog adoption count on a genuinely new add', async () => {
    bookRepo.create.mockResolvedValue({ id: BOOK_ID, processingStatus: 'pending' });

    const res = await addToShelf();
    expect(res.status).toBe(201);
    expect(await res.json()).toMatchObject({ book: { id: BOOK_ID }, alreadyExists: false });
    expect(bookRepo.incrementCatalogUserCount).toHaveBeenCalledWith(CATALOG_ID);
  });

  it('is idempotent on an active row and leaves the count alone', async () => {
    bookRepo.findByUserIdAndCatalogId.mockResolvedValue({ id: BOOK_ID });

    const res = await addToShelf();
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ alreadyExists: true });
    expect(bookRepo.create).not.toHaveBeenCalled();
    expect(bookRepo.incrementCatalogUserCount).not.toHaveBeenCalled();
    expect(db.transaction).not.toHaveBeenCalled();
  });

  it('answers a lost insert race from the winning row rather than 500ing', async () => {
    bookRepo.create.mockRejectedValue(Object.assign(new Error('duplicate key'), { code: '23505' }));
    // The concurrent request's row is visible by the time we re-read.
    bookRepo.findByUserIdAndCatalogId
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({ id: BOOK_ID });

    const res = await addToShelf();
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ book: { id: BOOK_ID }, alreadyExists: true });
    // The winning request owns the job; this one must not start a second.
    expect(db.transaction).not.toHaveBeenCalled();
  });

  it('raises a legible 409 when a 23505 has no visible winning row', async () => {
    bookRepo.create.mockRejectedValue(Object.assign(new Error('duplicate key'), { code: '23505' }));

    const res = await addToShelf();
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ error: { code: 'CONFLICT' } });
  });

  it('still propagates non-unique driver errors', async () => {
    bookRepo.create.mockRejectedValue(Object.assign(new Error('fk violation'), { code: '23503' }));
    // errorHandler logs the unexpected error; that trace is the point, not noise to assert on.
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    const res = await addToShelf();
    expect(res.status).toBe(500);
    expect(errorSpy).toHaveBeenCalled();
    errorSpy.mockRestore();
  });

  // KAN-444: a catalog book used to land as 'complete' with no chapters, so it
  // could neither be read nor processed.
  it('starts a processing job for a new book instead of marking it complete', async () => {
    bookRepo.create.mockResolvedValue({ id: BOOK_ID, processingStatus: 'pending' });

    const res = await addToShelf();
    expect(res.status).toBe(201);
    expect(await res.json()).toMatchObject({ jobId: 'job-shelf', alreadyExists: false });
    expect(bookRepo.create).toHaveBeenCalledWith({ userId: USER_ID, catalogId: CATALOG_ID, processingStatus: 'pending' });
    expect(bookRepo.update).toHaveBeenCalledWith(BOOK_ID, { processingStatus: 'processing' });
    expect(processingLogRepo.recordMode).toHaveBeenCalledWith('job-shelf', 'full', jobTx);

    await pipelineStarted('job-shelf', FILE_HASH, BOOK_ID, 'full');
  });

  it('starts a processing job for a restored book', async () => {
    bookRepo.findDeletedByUserIdAndCatalogId.mockResolvedValue({ id: BOOK_ID });
    bookRepo.restore.mockResolvedValue({ id: BOOK_ID, deletedAt: null, processingStatus: 'pending' });

    const res = await addToShelf();
    expect(await res.json()).toMatchObject({ jobId: 'job-shelf', restored: true });
    expect(bookRepo.update).toHaveBeenCalledWith(BOOK_ID, { processingStatus: 'processing' });

    await pipelineStarted('job-shelf', FILE_HASH, BOOK_ID, 'full');
  });

  it('runs the mode the body asks for', async () => {
    bookRepo.create.mockResolvedValue({ id: BOOK_ID });

    await addToShelf({ mode: 'toc-only' });
    expect(processingLogRepo.recordMode).toHaveBeenCalledWith('job-shelf', 'toc-only', jobTx);
    await pipelineStarted('job-shelf', FILE_HASH, BOOK_ID, 'toc-only');
  });

  it('rejects an unknown mode before touching the shelf', async () => {
    const res = await addToShelf({ mode: 'turbo' });
    expect(res.status).toBe(400);
    expect(bookRepo.findCatalogById).not.toHaveBeenCalled();
  });

  it("adopts the caller's own active job for the file instead of starting a second", async () => {
    bookRepo.create.mockResolvedValue({ id: BOOK_ID });
    processingLogRepo.findActiveJobByFileHash.mockResolvedValue({ id: 'job-active', userId: USER_ID });

    const res = await addToShelf();
    expect(await res.json()).toMatchObject({ jobId: 'job-active' });
    await flush();
    expect(processingSvc.orchestratePipeline).not.toHaveBeenCalled();
  });

  it("409s on another user's active job before creating or restoring anything", async () => {
    bookRepo.findDeletedByUserIdAndCatalogId.mockResolvedValue({ id: BOOK_ID });
    processingLogRepo.findActiveJobByFileHash.mockResolvedValue({ id: 'job-foreign', userId: 'someone-else' });

    const res = await addToShelf();
    expect(res.status).toBe(409);
    expect(bookRepo.restore).not.toHaveBeenCalled();
    expect(bookRepo.create).not.toHaveBeenCalled();
  });
});
