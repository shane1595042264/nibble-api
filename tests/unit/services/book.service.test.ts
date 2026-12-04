import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

// Mock the repositories that book.service imports, stubbing the handful of
// methods the tested paths touch.
const bookRepo = vi.hoisted(() => ({
  findByUserIdAndCatalogId: vi.fn(),
  findCatalogById: vi.fn(),
  create: vi.fn(),
  findCatalogByHash: vi.fn(),
  createCatalog: vi.fn(),
  updateCatalog: vi.fn(),
  hasOtherLiveHolder: vi.fn(),
  touchCatalog: vi.fn(),
  incrementCatalogUserCount: vi.fn(),
  findDeletedByUserIdAndCatalogId: vi.fn(),
  restore: vi.fn(),
  update: vi.fn(),
  findById: vi.fn(),
  softDelete: vi.fn(),
}));
vi.mock('../../../src/repositories/book.repository.js', () => ({ bookRepository: bookRepo }));

// The remaining repos / db imports must resolve.
// softDeleteByBookId: the existing-book upload restart clears the previous run's structure (KAN-365).
const chapterRepo = vi.hoisted(() => ({ softDeleteByBookId: vi.fn() }));
const sectionRepo = vi.hoisted(() => ({ softDeleteByBookId: vi.fn() }));
vi.mock('../../../src/repositories/chapter.repository.js', () => ({ chapterRepository: chapterRepo }));
vi.mock('../../../src/repositories/section.repository.js', () => ({ sectionRepository: sectionRepo }));
const vocabRepo = vi.hoisted(() => ({ softDeleteByBookId: vi.fn() }));
vi.mock('../../../src/repositories/vocabulary.repository.js', () => ({ vocabularyRepository: vocabRepo }));

// processing-log.repository: startPipelineAsync's catch calls failJob (KAN-279);
// deleteBook stops the book's active job (KAN-369).
const processingLogRepo = vi.hoisted(() => ({
  failJob: vi.fn(),
  findActiveJobByFileHash: vi.fn(),
  failActiveJobsByBookId: vi.fn(),
  append: vi.fn(),
  recordMode: vi.fn(),
}));
vi.mock('../../../src/repositories/processing-log.repository.js', () => ({ processingLogRepository: processingLogRepo }));

// processing.service is dynamically imported by startPipelineAsync. Stub
// orchestratePipeline (to reject and exercise the catch) and markBookErrored
// (the KAN-243 rescue net) so we can assert startPipelineAsync's catch path.
const processingSvc = vi.hoisted(() => ({
  orchestratePipeline: vi.fn(),
  markBookErrored: vi.fn(),
}));
vi.mock('../../../src/services/processing.service.js', () => ({
  processingService: { orchestratePipeline: processingSvc.orchestratePipeline },
  markBookErrored: processingSvc.markBookErrored,
}));

// db is used by handleUpload. delete() returns a thenable-ish chain; select() the pdf_files lookup.
const db = vi.hoisted(() => ({
  select: vi.fn(),
  delete: vi.fn(),
}));
vi.mock('../../../src/db/index.js', () => ({ db }));

// A brand-new catalog row asks Google Books for metadata first (KAN-437).
const metadataSvc = vi.hoisted(() => ({ lookupGoogleBooks: vi.fn() }));
vi.mock('../../../src/services/metadata.service.js', () => ({ metadataService: metadataSvc }));

const { bookService } = await import('../../../src/services/book.service.js');

const USER_ID = 'user-1';
const CATALOG_ID = '00000000-0000-0000-0000-000000000000';

describe('bookService.handleUpload re-upload-after-delete restore edge', () => {
  const FILE_HASH = 'hash-abc';
  const CAT = { id: 'cat-1', userCount: 3 };

  beforeEach(() => {
    bookRepo.findCatalogByHash.mockReset();
    bookRepo.updateCatalog.mockReset();
    bookRepo.touchCatalog.mockReset().mockResolvedValue(undefined);
    bookRepo.incrementCatalogUserCount.mockReset().mockResolvedValue(undefined);
    bookRepo.findByUserIdAndCatalogId.mockReset();
    bookRepo.findDeletedByUserIdAndCatalogId.mockReset();
    bookRepo.restore.mockReset();
    processingLogRepo.findActiveJobByFileHash.mockReset().mockResolvedValue(null);
    db.select.mockReset();
    db.delete.mockReset();

    // Existing catalog for this hash → skip metadata lookup.
    bookRepo.findCatalogByHash.mockResolvedValue(CAT);
    bookRepo.updateCatalog.mockResolvedValue(undefined);
    // pdf_files row already present → skip R2 upload/insert.
    db.select.mockReturnValue({
      from: () => ({ where: () => ({ limit: () => Promise.resolve([{ id: 'file-1' }]) }) }),
    });
    // db.delete(table).where(...) for the old sections/chapters cleanup.
    db.delete.mockReturnValue({ where: () => Promise.resolve(undefined) });
    // No active book, but a soft-deleted one exists → take the restore path.
    bookRepo.findByUserIdAndCatalogId.mockResolvedValue(null);
    bookRepo.findDeletedByUserIdAndCatalogId.mockResolvedValue({ id: 'deleted-book-1' });
  });

  it('throws PROCESSING_FAILED (500) instead of returning { book: null } when restore() yields no row', async () => {
    bookRepo.restore.mockResolvedValue(null); // UPDATE ... .returning() found nothing

    await expect(
      bookService.handleUpload(USER_ID, FILE_HASH, Buffer.from('x'), 10, 'Test Book'),
    ).rejects.toMatchObject({ status: 500, code: 'PROCESSING_FAILED' });

    // The throw fires before the processing-job transaction, so no pipeline is kicked off.
    expect(bookRepo.restore).toHaveBeenCalledWith('deleted-book-1', { processingStatus: 'pending' });
  });
});

// Flush the fire-and-forget setTimeout(0) plus the chain of awaits inside the
// catch (dynamic import, failJob, markBookErrored). A few real macrotask ticks
// drain them — fake timers can't reliably resolve the first dynamic import.
const flush = async () => {
  for (let i = 0; i < 5; i++) await new Promise((r) => setTimeout(r, 0));
};

describe('startPipelineAsync failure net (KAN-279)', () => {
  const FILE_HASH = 'hash-fail';
  const CAT = { id: 'cat-2', userCount: 1 };
  let errorSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    bookRepo.findCatalogByHash.mockReset().mockResolvedValue(CAT);
    bookRepo.updateCatalog.mockReset().mockResolvedValue(undefined);
    bookRepo.touchCatalog.mockReset().mockResolvedValue(undefined);
    bookRepo.incrementCatalogUserCount.mockReset().mockResolvedValue(undefined);
    bookRepo.update.mockReset().mockResolvedValue(undefined);
    bookRepo.findByUserIdAndCatalogId.mockReset();
    db.select.mockReset();
    processingLogRepo.failJob.mockReset().mockResolvedValue(undefined);
    processingLogRepo.findActiveJobByFileHash.mockReset().mockResolvedValue(null);
    processingSvc.orchestratePipeline.mockReset();
    processingSvc.markBookErrored.mockReset().mockResolvedValue(undefined);
    errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    // pdf_files row already present → skip R2 upload.
    db.select.mockReturnValue({
      from: () => ({ where: () => ({ limit: () => Promise.resolve([{ id: 'file-2' }]) }) }),
    });
    // Active (non-complete) book exists → take the existing-book restart path.
    bookRepo.findByUserIdAndCatalogId.mockResolvedValue({ id: 'book-existing', processingStatus: 'pending' });
    // Transaction: no active job, insert returns a fresh job, then set status:processing.
    (db as any).transaction = vi.fn(async (cb: (tx: any) => unknown) =>
      cb({
        select: () => ({ from: () => ({ where: () => ({ limit: () => Promise.resolve([]) }) }) }),
        insert: () => ({ values: () => ({ returning: () => Promise.resolve([{ id: 'job-new' }]) }) }),
      }),
    );
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('routes the pipeline failure through markBookErrored and never silently swallows', async () => {
    // orchestratePipeline rejects OUTSIDE the inner nets → startPipelineAsync's catch fires.
    processingSvc.orchestratePipeline.mockRejectedValue(new Error('catalog lookup: connection terminated'));

    const result = await bookService.handleUpload(USER_ID, FILE_HASH, Buffer.from('x'), 10, 'Test Book');
    expect(result.jobId).toBe('job-new');

    // Flush the setTimeout(0) + all awaited work inside the fire-and-forget catch.
    await flush();

    // The book is rescued via the KAN-243 net (retry + loud logging), not a bare update.
    expect(processingSvc.markBookErrored).toHaveBeenCalledWith('book-existing', 'job-new');
    // The pipeline failure itself is logged (not swallowed).
    expect(errorSpy).toHaveBeenCalled();
    expect(errorSpy.mock.calls.some(([m]) => String(m).includes('Processing pipeline failed'))).toBe(true);
  });

  it('logs (does not swallow) when the failJob write also fails', async () => {
    processingSvc.orchestratePipeline.mockRejectedValue(new Error('pipeline blew up'));
    processingLogRepo.failJob.mockRejectedValue(new Error('failJob write failed'));

    await bookService.handleUpload(USER_ID, FILE_HASH, Buffer.from('x'), 10, 'Test Book');
    await flush();

    // failJob failure is traced with the jobId instead of vanishing via .catch(() => {}).
    expect(errorSpy.mock.calls.some(([m]) => String(m).includes('job-new'))).toBe(true);
    // Book rescue still runs despite the failJob failure.
    expect(processingSvc.markBookErrored).toHaveBeenCalledWith('book-existing', 'job-new');
  });
});

// KAN-322: file_hash is content-addressed and the catalog row is shared across
// users, so two users uploading the same textbook is designed-for. The upload
// path used to hand uploader B the id of A's in-flight job, which B can never
// read (GET /processing/:jobId 404s on a foreign job) — stranding B's book at
// 'pending' forever behind a dead Retry button. A foreign holder of the global
// index must be an honest 409 that leaves nothing half-built behind.
describe('bookService.handleUpload cross-user active-job collision (KAN-322)', () => {
  const FILE_HASH = 'hash-shared-textbook';
  const CAT = { id: 'cat-shared', userCount: 7 };
  const FOREIGN_JOB = { id: 'job-owned-by-user-2', userId: 'user-2' };
  const OWN_JOB = { id: 'job-owned-by-user-1', userId: USER_ID };
  let activeJobRow: { id: string; userId: string } | null = null;

  beforeEach(() => {
    bookRepo.findCatalogByHash.mockReset().mockResolvedValue(CAT);
    bookRepo.touchCatalog.mockReset().mockResolvedValue(undefined);
    bookRepo.incrementCatalogUserCount.mockReset().mockResolvedValue(CAT);
    bookRepo.findByUserIdAndCatalogId.mockReset().mockResolvedValue(null);
    bookRepo.findDeletedByUserIdAndCatalogId.mockReset().mockResolvedValue(null);
    bookRepo.restore.mockReset();
    bookRepo.create.mockReset().mockResolvedValue({ id: 'book-b', userId: USER_ID, catalogId: CAT.id });
    bookRepo.update.mockReset().mockResolvedValue(undefined);
    processingLogRepo.findActiveJobByFileHash.mockReset().mockResolvedValue(null);
    processingSvc.orchestratePipeline.mockReset().mockResolvedValue(undefined);
    db.select.mockReset();
    db.delete.mockReset().mockReturnValue({ where: () => Promise.resolve(undefined) });
    activeJobRow = null;

    // pdf_files row already present → skip the R2 upload.
    db.select.mockReturnValue({
      from: () => ({ where: () => ({ limit: () => Promise.resolve([{ id: 'file-shared' }]) }) }),
    });
    // Default transaction: insert yields a fresh job for this caller. tx.select
    // serves the same row the repository lookup would, so these tests reproduce
    // the pre-fix behaviour (which read the job with its own inline tx.select)
    // rather than passing vacuously against it.
    (db as any).transaction = vi.fn(async (cb: (tx: any) => unknown) =>
      cb({
        select: () => ({ from: () => ({ where: () => ({ limit: () => Promise.resolve(activeJobRow ? [activeJobRow] : []) }) }) }),
        insert: () => ({ values: () => ({ returning: () => Promise.resolve([{ id: 'job-new' }]) }) }),
      }),
    );
  });

  /** Publish one active job through BOTH readers: the repository lookup the fix
   *  uses and the inline tx.select the pre-fix code used. */
  const setActiveJob = (job: { id: string; userId: string }) => {
    activeJobRow = job;
    processingLogRepo.findActiveJobByFileHash.mockResolvedValue(job);
  };

  const upload = () => bookService.handleUpload(USER_ID, FILE_HASH, Buffer.from('x'), 10, 'Shared Textbook');

  it('rejects with 409 instead of adopting another user\'s job id', async () => {
    setActiveJob(FOREIGN_JOB);

    await expect(upload()).rejects.toMatchObject({ status: 409, code: 'CONFLICT' });
    await expect(upload()).rejects.toThrow(/already being processed/i);
  });

  it('leaves NO orphan book row or catalog bump behind when it 409s', async () => {
    setActiveJob(FOREIGN_JOB);

    await expect(upload()).rejects.toMatchObject({ status: 409 });

    // The whole point: the guard fires before any book-row mutation, so the
    // uploader is not left with a pending book nobody will ever process.
    expect(bookRepo.create).not.toHaveBeenCalled();
    expect(bookRepo.incrementCatalogUserCount).not.toHaveBeenCalled();
    expect(processingSvc.orchestratePipeline).not.toHaveBeenCalled();
  });

  it('never reaches the destructive restore path when the collision is foreign', async () => {
    // A soft-deleted book exists, so without the early guard this upload would
    // hard-delete its old chapters/sections and clear deletedAt before failing.
    bookRepo.findDeletedByUserIdAndCatalogId.mockResolvedValue({ id: 'deleted-book-b' });
    setActiveJob(FOREIGN_JOB);

    await expect(upload()).rejects.toMatchObject({ status: 409 });

    expect(bookRepo.restore).not.toHaveBeenCalled();
    expect(db.delete).not.toHaveBeenCalled();
  });

  it('does not touch an existing book\'s status when the collision is foreign', async () => {
    bookRepo.findByUserIdAndCatalogId.mockResolvedValue({ id: 'book-b', processingStatus: 'pending' });
    setActiveJob(FOREIGN_JOB);

    await expect(upload()).rejects.toMatchObject({ status: 409 });

    expect(bookRepo.update).not.toHaveBeenCalled();
    expect(processingSvc.orchestratePipeline).not.toHaveBeenCalled();
  });

  it('keeps re-uploading an already-complete book a no-op, even mid-collision', async () => {
    // Regression guard for the fix's own ordering: the 'complete' short-circuit
    // sits ABOVE the active-job lookup, so a stranger's in-flight job for the
    // same file must not turn a harmless re-upload into an error.
    bookRepo.findByUserIdAndCatalogId.mockResolvedValue({ id: 'book-b', processingStatus: 'complete' });
    setActiveJob(FOREIGN_JOB);

    const result = await upload();

    expect(result.jobId).toBeUndefined();
    expect(processingLogRepo.findActiveJobByFileHash).not.toHaveBeenCalled();
  });

  it('maps a 23505 lost race to the same 409, not an opaque 500', async () => {
    // Pre-check saw nothing, then a concurrent insert committed first. Drizzle
    // hangs the real PostgresError off .cause (KAN-302).
    (db as any).transaction = vi.fn(async () => {
      throw Object.assign(new Error('DrizzleQueryError'), {
        cause: Object.assign(new Error('duplicate key value'), { code: '23505' }),
      });
    });

    await expect(upload()).rejects.toMatchObject({ status: 409, code: 'CONFLICT' });
  });

  it('still returns YOUR OWN in-flight job id and starts no second pipeline', async () => {
    setActiveJob(OWN_JOB);

    const result = await upload();

    expect(result.jobId).toBe(OWN_JOB.id);
    await flush();
    expect(processingSvc.orchestratePipeline).not.toHaveBeenCalled();
  });

  it('control arm: an upload with no active job processes normally', async () => {
    processingLogRepo.findActiveJobByFileHash.mockResolvedValue(null);

    const result = await upload();

    expect(result.jobId).toBe('job-new');
    expect(result.isNew).toBe(true);
    await flush();
    expect(processingSvc.orchestratePipeline).toHaveBeenCalledWith('job-new', FILE_HASH, 'book-b', 'full');
  });
});


// KAN-365: a failed run keeps the structure it built, and the re-run's builders
// only INSERT. Re-uploading such a book must tombstone the old chapters/sections
// inside the job transaction, the way /retry and stuck-job recovery already do.
describe('bookService.handleUpload re-upload of a non-complete book (KAN-365)', () => {
  const FILE_HASH = 'hash-reupload';
  const CAT = { id: 'cat-reupload', userCount: 1 };
  const TX = { marker: 'upload-tx' };
  let order: string[];
  let activeJobRow: { id: string; userId: string } | null;

  beforeEach(() => {
    order = [];
    activeJobRow = null;
    bookRepo.findCatalogByHash.mockReset().mockResolvedValue(CAT);
    bookRepo.touchCatalog.mockReset().mockResolvedValue(undefined);
    bookRepo.update.mockReset().mockResolvedValue(undefined);
    bookRepo.findByUserIdAndCatalogId.mockReset().mockResolvedValue({ id: 'book-errored', processingStatus: 'error' });
    processingLogRepo.findActiveJobByFileHash.mockReset().mockImplementation(async () => activeJobRow);
    processingSvc.orchestratePipeline.mockReset().mockResolvedValue(undefined);
    sectionRepo.softDeleteByBookId.mockReset().mockImplementation(async (_id: string, tx: unknown) => { order.push(tx === TX ? 'sections@tx' : 'sections@db'); });
    chapterRepo.softDeleteByBookId.mockReset().mockImplementation(async (_id: string, tx: unknown) => { order.push(tx === TX ? 'chapters@tx' : 'chapters@db'); });
    db.select.mockReset().mockReturnValue({
      from: () => ({ where: () => ({ limit: () => Promise.resolve([{ id: 'file-reupload' }]) }) }),
    });
    (db as any).transaction = vi.fn(async (cb: (tx: any) => unknown) =>
      cb(Object.assign(TX, {
        insert: () => ({ values: () => ({ returning: () => { order.push('job-insert'); return Promise.resolve([{ id: 'job-rerun' }]); } }) }),
      })),
    );
  });

  const upload = () => bookService.handleUpload(USER_ID, FILE_HASH, Buffer.from('x'), 10, 'Errored Book');

  it('soft-deletes the old sections and chapters inside the transaction, before the job insert', async () => {
    const result = await upload();

    expect(result.jobId).toBe('job-rerun');
    expect(sectionRepo.softDeleteByBookId).toHaveBeenCalledWith('book-errored', TX);
    expect(chapterRepo.softDeleteByBookId).toHaveBeenCalledWith('book-errored', TX);
    expect(order).toEqual(['sections@tx', 'chapters@tx', 'job-insert']);
    await flush();
    expect(processingSvc.orchestratePipeline).toHaveBeenCalledWith('job-rerun', FILE_HASH, 'book-errored', 'full');
  });

  it('control: re-uploading a complete book deletes nothing', async () => {
    bookRepo.findByUserIdAndCatalogId.mockResolvedValue({ id: 'book-done', processingStatus: 'complete' });

    const result = await upload();

    expect(result.jobId).toBeUndefined();
    expect(sectionRepo.softDeleteByBookId).not.toHaveBeenCalled();
    expect(chapterRepo.softDeleteByBookId).not.toHaveBeenCalled();
  });

  it('control: adopting your own in-flight job deletes nothing', async () => {
    bookRepo.findByUserIdAndCatalogId.mockResolvedValue({ id: 'book-errored', processingStatus: 'processing' });
    activeJobRow = { id: 'job-mine', userId: USER_ID };

    const result = await upload();

    expect(result.jobId).toBe('job-mine');
    expect(sectionRepo.softDeleteByBookId).not.toHaveBeenCalled();
    expect(chapterRepo.softDeleteByBookId).not.toHaveBeenCalled();
  });

  it('control: a foreign in-flight job 409s before anything is deleted', async () => {
    activeJobRow = { id: 'job-theirs', userId: 'user-2' };

    await expect(upload()).rejects.toMatchObject({ status: 409 });

    expect(sectionRepo.softDeleteByBookId).not.toHaveBeenCalled();
    expect(chapterRepo.softDeleteByBookId).not.toHaveBeenCalled();
  });
});


// Regression coverage for KAN-323: PUT /books/:id/metadata only authorizes "this book is
// on your shelf", but book_catalog is SHARED across every user holding the same file_hash.
// A personal rename therefore renamed the book for everyone, rewrote the Marketplace
// listing and poisoned the fuzzy upload dedup. Renames belong in the per-user
// books.custom_title; catalog titles stay admin-only (PUT /admin/catalog/:id).
describe('bookService.updateBookMetadata never writes the shared catalog title (KAN-323)', () => {
  const BOOK = { id: 'book-1', userId: USER_ID, catalogId: CATALOG_ID };

  beforeEach(() => {
    bookRepo.findById.mockReset().mockResolvedValue(BOOK);
    bookRepo.findCatalogById.mockReset().mockResolvedValue({ id: CATALOG_ID, title: 'Shared Catalog Title' });
    bookRepo.updateCatalog.mockReset().mockResolvedValue({ id: CATALOG_ID, title: 'Shared Catalog Title' });
    bookRepo.hasOtherLiveHolder.mockReset().mockResolvedValue(false);
  });

  it('drops title and writes nothing at all when title is the only field', async () => {
    const result = await bookService.updateBookMetadata('book-1', USER_ID, { title: 'My Private Rename' });

    expect(bookRepo.updateCatalog).not.toHaveBeenCalled();
    // The unchanged catalog row is still returned, so the client response shape is stable.
    expect(result.catalog).toMatchObject({ title: 'Shared Catalog Title' });
  });

  it('still writes the other fields, with title stripped from the patch', async () => {
    await bookService.updateBookMetadata('book-1', USER_ID, { title: 'My Private Rename', author: 'New Author' });

    expect(bookRepo.updateCatalog).toHaveBeenCalledTimes(1);
    const [catalogId, patch] = bookRepo.updateCatalog.mock.calls[0];
    expect(catalogId).toBe(CATALOG_ID);
    expect(patch).not.toHaveProperty('title');
    expect(patch.author).toBe('New Author');
  });

  it('rejects a book that is not on the caller shelf before touching the catalog', async () => {
    bookRepo.findById.mockResolvedValue({ ...BOOK, userId: 'someone-else' });

    await expect(
      bookService.updateBookMetadata('book-1', USER_ID, { author: 'New Author' }),
    ).rejects.toMatchObject({ status: 404 });
    expect(bookRepo.updateCatalog).not.toHaveBeenCalled();
  });
});

// Regression coverage for KAN-371: KAN-323 only held back title. author, coverUrl,
// description etc. still went to the SHARED book_catalog row, so any user who added a
// Marketplace book could rewrite them for every other holder and the public listing.
describe('bookService.updateBookMetadata leaves a catalog row other users hold alone (KAN-371)', () => {
  const BOOK = { id: 'book-1', userId: USER_ID, catalogId: CATALOG_ID };
  const CATALOG = { id: CATALOG_ID, title: 'Shared', author: 'Real Author' };

  beforeEach(() => {
    bookRepo.findById.mockReset().mockResolvedValue(BOOK);
    bookRepo.findCatalogById.mockReset().mockResolvedValue(CATALOG);
    bookRepo.updateCatalog.mockReset().mockResolvedValue({ ...CATALOG, author: 'New Author' });
    bookRepo.hasOtherLiveHolder.mockReset();
  });

  it('does not write the catalog when another user holds it, and returns it unchanged', async () => {
    bookRepo.hasOtherLiveHolder.mockResolvedValue(true);

    const result = await bookService.updateBookMetadata('book-1', USER_ID, {
      author: 'VANDAL',
      coverUrl: 'https://example.com/x.png',
    });

    expect(bookRepo.hasOtherLiveHolder).toHaveBeenCalledWith(CATALOG_ID, USER_ID);
    expect(bookRepo.updateCatalog).not.toHaveBeenCalled();
    expect(result.catalog).toBe(CATALOG);
  });

  it('still writes the catalog when the caller is its sole live holder', async () => {
    bookRepo.hasOtherLiveHolder.mockResolvedValue(false);

    const result = await bookService.updateBookMetadata('book-1', USER_ID, { author: 'New Author' });

    expect(bookRepo.updateCatalog).toHaveBeenCalledWith(CATALOG_ID, expect.objectContaining({ author: 'New Author' }));
    expect(result.catalog).toMatchObject({ author: 'New Author' });
  });

  it('skips the holder lookup entirely when there is nothing to write', async () => {
    await bookService.updateBookMetadata('book-1', USER_ID, { title: 'Rename only' });

    expect(bookRepo.hasOtherLiveHolder).not.toHaveBeenCalled();
    expect(bookRepo.updateCatalog).not.toHaveBeenCalled();
  });
});

// Regression coverage for KAN-369: deleting a book that is still processing left
// its job active, so the pipeline kept billing Mathpix/OCR, wrote new chapters
// under the deleted book and stamped it 'complete'. deleteBook now ends the job,
// and the pipeline's KAN-332 checkpoints stop the run on their next tick.
describe("bookService.deleteBook stops the book's active processing job (KAN-369)", () => {
  const BOOK = { id: 'book-1', userId: USER_ID, catalogId: CATALOG_ID };
  let order: string[];

  beforeEach(() => {
    order = [];
    bookRepo.findById.mockReset().mockResolvedValue(BOOK);
    processingLogRepo.failActiveJobsByBookId.mockReset().mockImplementation(async () => {
      order.push('failJobs');
      return [{ id: 'job-1' }];
    });
    processingLogRepo.append.mockReset().mockResolvedValue({});
    for (const [name, fn] of [
      ['chapters', chapterRepo.softDeleteByBookId],
      ['sections', sectionRepo.softDeleteByBookId],
      ['vocab', vocabRepo.softDeleteByBookId],
      ['book', bookRepo.softDelete],
    ] as const) {
      fn.mockReset().mockImplementation(async () => {
        order.push(name);
      });
    }
  });

  it('fails the active job and logs why, before the cascade soft-delete', async () => {
    await expect(bookService.deleteBook('book-1', USER_ID)).resolves.toEqual({ deleted: true });

    expect(processingLogRepo.failActiveJobsByBookId).toHaveBeenCalledWith('book-1', 'Book deleted during processing');
    expect(processingLogRepo.append).toHaveBeenCalledWith('job-1', 'cancel', 'Processing cancelled: book was deleted');
    expect(order).toEqual(['failJobs', 'chapters', 'sections', 'vocab', 'book']);
    // No refund and no processingStatus write on the row being deleted.
    expect(bookRepo.update).not.toHaveBeenCalled();
  });

  it('writes no log row when the book has no active job (none, or already terminal)', async () => {
    processingLogRepo.failActiveJobsByBookId.mockResolvedValue([]);

    await expect(bookService.deleteBook('book-1', USER_ID)).resolves.toEqual({ deleted: true });

    expect(processingLogRepo.append).not.toHaveBeenCalled();
    expect(bookRepo.softDelete).toHaveBeenCalledWith('book-1');
  });

  it('still deletes the book when the cancel log write fails', async () => {
    processingLogRepo.append.mockRejectedValue(new Error('log insert failed'));
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    await expect(bookService.deleteBook('book-1', USER_ID)).resolves.toEqual({ deleted: true });

    expect(bookRepo.softDelete).toHaveBeenCalledWith('book-1');
    errSpy.mockRestore();
  });

  it('touches no job for a book that is not on the caller shelf', async () => {
    bookRepo.findById.mockResolvedValue({ ...BOOK, userId: 'someone-else' });

    await expect(bookService.deleteBook('book-1', USER_ID)).rejects.toMatchObject({ status: 404 });
    expect(processingLogRepo.failActiveJobsByBookId).not.toHaveBeenCalled();
  });
});

// Only the upload knows the user's 'TOC Only' choice, so it has to be recorded
// on the job, in the same transaction that creates it, for Retry and stuck-job
// recovery to re-run in that mode instead of full paid processing (KAN-396).
describe('handleUpload records the processing mode on the job (KAN-396)', () => {
  const FILE_HASH = 'hash-mode';
  let jobTx: unknown;

  beforeEach(() => {
    bookRepo.findCatalogByHash.mockReset().mockResolvedValue({ id: 'cat-mode', userCount: 1 });
    bookRepo.touchCatalog.mockReset().mockResolvedValue(undefined);
    bookRepo.incrementCatalogUserCount.mockReset().mockResolvedValue(undefined);
    bookRepo.update.mockReset().mockResolvedValue(undefined);
    bookRepo.findByUserIdAndCatalogId.mockReset();
    bookRepo.findDeletedByUserIdAndCatalogId.mockReset().mockResolvedValue(null);
    bookRepo.create.mockReset().mockResolvedValue({ id: 'book-new' });
    processingLogRepo.findActiveJobByFileHash.mockReset().mockResolvedValue(null);
    processingLogRepo.recordMode.mockReset().mockResolvedValue(undefined);
    processingSvc.orchestratePipeline.mockReset().mockResolvedValue(undefined);
    sectionRepo.softDeleteByBookId.mockReset().mockResolvedValue(undefined);
    chapterRepo.softDeleteByBookId.mockReset().mockResolvedValue(undefined);
    db.select.mockReset().mockReturnValue({
      from: () => ({ where: () => ({ limit: () => Promise.resolve([{ id: 'file-mode' }]) }) }),
    });
    jobTx = {
      select: () => ({ from: () => ({ where: () => ({ limit: () => Promise.resolve([]) }) }) }),
      insert: () => ({ values: () => ({ returning: () => Promise.resolve([{ id: 'job-mode' }]) }) }),
    };
    (db as any).transaction = vi.fn(async (cb: (tx: any) => unknown) => cb(jobTx));
  });

  it('records toc-only on a new book\'s job inside the job transaction', async () => {
    bookRepo.findByUserIdAndCatalogId.mockResolvedValue(null);

    await bookService.handleUpload(USER_ID, FILE_HASH, Buffer.from('x'), 10, 'T', undefined, 'toc-only');
    expect(processingLogRepo.recordMode).toHaveBeenCalledWith('job-mode', 'toc-only', jobTx);

    await flush();
    expect(processingSvc.orchestratePipeline).toHaveBeenCalledWith('job-mode', FILE_HASH, 'book-new', 'toc-only');
  });

  it('records the mode when re-running an existing unfinished book', async () => {
    bookRepo.findByUserIdAndCatalogId.mockResolvedValue({ id: 'book-old', processingStatus: 'error' });

    await bookService.handleUpload(USER_ID, FILE_HASH, Buffer.from('x'), 10, 'T', undefined, 'toc-only');
    expect(processingLogRepo.recordMode).toHaveBeenCalledWith('job-mode', 'toc-only', jobTx);
  });

  it('records full for a default upload', async () => {
    bookRepo.findByUserIdAndCatalogId.mockResolvedValue(null);

    await bookService.handleUpload(USER_ID, FILE_HASH, Buffer.from('x'), 10, 'T');
    expect(processingLogRepo.recordMode).toHaveBeenCalledWith('job-mode', 'full', jobTx);
  });

  it('records nothing when it adopts the caller\'s own active job', async () => {
    bookRepo.findByUserIdAndCatalogId.mockResolvedValue(null);
    processingLogRepo.findActiveJobByFileHash.mockResolvedValue({ id: 'job-active', userId: USER_ID });

    await bookService.handleUpload(USER_ID, FILE_HASH, Buffer.from('x'), 10, 'T', undefined, 'toc-only');
    expect(processingLogRepo.recordMode).not.toHaveBeenCalled();
  });
});

describe('handleUpload names a new catalog row after the EPUB, not a Google guess (KAN-437)', () => {
  const FILE_HASH = 'hash-epub';
  const GOOGLE = { title: 'Dune Messiah', author: 'Frank Herbert', description: 'From Google', isbn: '123' };

  beforeEach(() => {
    bookRepo.findCatalogByHash.mockReset().mockResolvedValue(null);
    bookRepo.createCatalog.mockReset().mockImplementation(async (v: object) => ({ id: 'cat-epub', ...v }));
    bookRepo.findByUserIdAndCatalogId.mockReset().mockResolvedValue({ id: 'book-epub', processingStatus: 'complete' });
    metadataSvc.lookupGoogleBooks.mockReset().mockResolvedValue(GOOGLE);
    db.select.mockReset().mockReturnValue({
      from: () => ({ where: () => ({ limit: () => Promise.resolve([{ id: 'file-epub' }]) }) }),
    });
    (db as any).transaction = vi.fn(async (cb: (tx: any) => unknown) => cb({}));
  });

  const created = () => bookRepo.createCatalog.mock.calls[0][0];

  it("keeps the title and author read from the EPUB and still takes Google's other fields", async () => {
    await bookService.handleUpload(USER_ID, FILE_HASH, Buffer.from('x'), 0, 'Dune', 'F. Herbert', 'full', 'epub', true);
    expect(created()).toMatchObject({ title: 'Dune', author: 'F. Herbert', description: 'From Google', isbn: '123', format: 'epub' });
  });

  it("falls back to Google's author when the EPUB had none", async () => {
    await bookService.handleUpload(USER_ID, FILE_HASH, Buffer.from('x'), 0, 'Dune', undefined, 'full', 'epub', true);
    expect(created()).toMatchObject({ title: 'Dune', author: 'Frank Herbert' });
  });

  it('still prefers Google for a title that only came from the file name', async () => {
    await bookService.handleUpload(USER_ID, FILE_HASH, Buffer.from('x'), 0, 'dune-ebook-v2', undefined, 'full', 'epub');
    expect(created()).toMatchObject({ title: 'Dune Messiah', author: 'Frank Herbert' });
  });
});
