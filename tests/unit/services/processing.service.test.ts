import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

// ─── Mocks ──────────────────────────────────────────────────────────────────
// processing.service.ts pulls in a large graph (storage/pdf/epub services, db,
// repositories). We only exercise markBookErrored here, so stub out everything
// that has import-time side effects or needs real config/network.

const {
  updateMock,
  dbDeleteMock,
  transactionMock,
  getJobMock,
  appendMock,
  failJobMock,
  sectionSoftDeleteMock,
  chapterSoftDeleteMock,
  dbSelectMock,
  updateJobProgressMock,
  completeJobMock,
  isJobActiveMock,
  findCatalogByHashMock,
  downloadPdfMock,
  parseEpubMock,
  chapterCreateMock,
  sectionCreateMock,
  refundFailedJobMock,
} = vi.hoisted(() => ({
  updateMock: vi.fn(),
  dbDeleteMock: vi.fn(),
  transactionMock: vi.fn(),
  getJobMock: vi.fn(),
  appendMock: vi.fn(),
  failJobMock: vi.fn(),
  sectionSoftDeleteMock: vi.fn(),
  chapterSoftDeleteMock: vi.fn(),
  dbSelectMock: vi.fn(),
  updateJobProgressMock: vi.fn(),
  completeJobMock: vi.fn(),
  isJobActiveMock: vi.fn(),
  findCatalogByHashMock: vi.fn(),
  downloadPdfMock: vi.fn(),
  parseEpubMock: vi.fn(),
  chapterCreateMock: vi.fn(),
  sectionCreateMock: vi.fn(),
  refundFailedJobMock: vi.fn(),
}));

vi.mock('../../../src/lib/config.js', () => ({
  config: {
    DATABASE_URL: 'postgres://test',
    R2_BUCKET_NAME: 'test-bucket',
    R2_ENDPOINT: 'https://test.r2',
    R2_ACCESS_KEY_ID: 'test',
    R2_SECRET_ACCESS_KEY: 'test',
  },
}));
vi.mock('../../../src/db/index.js', () => ({
  db: { delete: dbDeleteMock, transaction: transactionMock, select: dbSelectMock },
}));
vi.mock('../../../src/services/storage.service.js', () => ({
  storageService: { downloadPdf: downloadPdfMock },
}));
vi.mock('../../../src/services/pdf.service.js', () => ({ pdfService: {} }));
vi.mock('../../../src/services/epub.service.js', () => ({ parseEpub: parseEpubMock }));
vi.mock('../../../src/services/billing.service.js', () => ({
  billingService: { refundFailedJob: refundFailedJobMock },
}));
vi.mock('../../../src/repositories/book.repository.js', () => ({
  bookRepository: { update: updateMock, findCatalogByHash: findCatalogByHashMock },
}));
vi.mock('../../../src/repositories/processing-log.repository.js', () => ({
  processingLogRepository: {
    getJob: getJobMock,
    append: appendMock,
    failJob: failJobMock,
    updateJobProgress: updateJobProgressMock,
    completeJob: completeJobMock,
    isJobActive: isJobActiveMock,
  },
}));
vi.mock('../../../src/repositories/chapter.repository.js', () => ({
  chapterRepository: { softDeleteByBookId: chapterSoftDeleteMock, create: chapterCreateMock },
}));
vi.mock('../../../src/repositories/section.repository.js', () => ({
  sectionRepository: { softDeleteByBookId: sectionSoftDeleteMock, create: sectionCreateMock },
}));

import {
  buildStructureFromOutline,
  mapPageMarkdownToSections,
  markBookErrored,
  processingService,
  textExtractionProgress,
} from '../../../src/services/processing.service.js';

describe('markBookErrored (KAN-243)', () => {
  beforeEach(() => {
    updateMock.mockReset();
    // Make backoff sleeps instant so the retry test doesn't wait ~600ms.
    vi.spyOn(globalThis, 'setTimeout').mockImplementation(((fn: () => void) => {
      fn();
      return 0 as unknown as ReturnType<typeof setTimeout>;
    }) as unknown as typeof setTimeout);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('sets the book to error on the first successful write', async () => {
    updateMock.mockResolvedValueOnce(undefined);
    await markBookErrored('book-1', 'job-1');
    expect(updateMock).toHaveBeenCalledTimes(1);
    expect(updateMock).toHaveBeenCalledWith('book-1', { processingStatus: 'error' });
  });

  it('retries a transient failure and recovers — the book is not left in processing', async () => {
    updateMock
      .mockRejectedValueOnce(new Error('connection terminated'))
      .mockRejectedValueOnce(new Error('pool exhausted'))
      .mockResolvedValueOnce(undefined);
    await markBookErrored('book-2', 'job-2');
    expect(updateMock).toHaveBeenCalledTimes(3);
  });

  it('logs loudly (does not silently swallow) when every attempt fails', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    updateMock.mockRejectedValue(new Error('db down'));
    await markBookErrored('book-3', 'job-3');
    expect(updateMock).toHaveBeenCalledTimes(3);
    expect(errorSpy).toHaveBeenCalledTimes(1);
    const [message] = errorSpy.mock.calls[0];
    expect(String(message)).toContain('book-3');
    expect(String(message)).toContain('job-3');
  });

  it('never rejects, so a failed status write cannot break the pipeline catch', async () => {
    updateMock.mockRejectedValue(new Error('db down'));
    vi.spyOn(console, 'error').mockImplementation(() => {});
    await expect(markBookErrored('book-4', 'job-4')).resolves.toBeUndefined();
  });
});

describe('processingService.cancelJob (KAN-270)', () => {
  beforeEach(() => {
    updateMock.mockReset().mockResolvedValue(undefined);
    dbDeleteMock.mockReset();
    getJobMock.mockReset();
    appendMock.mockReset().mockResolvedValue(undefined);
    failJobMock.mockReset().mockResolvedValue(undefined);
    sectionSoftDeleteMock.mockReset().mockResolvedValue(undefined);
    chapterSoftDeleteMock.mockReset().mockResolvedValue(undefined);
    // Run the transaction callback with a stand-in executor, mirroring db.transaction.
    transactionMock.mockReset().mockImplementation(async (cb: (tx: unknown) => unknown) => cb({ tx: true }));
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('soft-deletes chapters/sections (never hard-deletes) so sync ships tombstones', async () => {
    getJobMock.mockResolvedValue({ bookId: 'book-9' });

    await processingService.cancelJob('job-9');

    // The regression this ticket guards against: raw db.delete must NOT be used.
    expect(dbDeleteMock).not.toHaveBeenCalled();
    expect(sectionSoftDeleteMock).toHaveBeenCalledWith('book-9', expect.anything());
    expect(chapterSoftDeleteMock).toHaveBeenCalledWith('book-9', expect.anything());
    // Soft-deletes run inside a transaction, matching the retry path.
    expect(transactionMock).toHaveBeenCalledTimes(1);
    // Book status is reset after cleanup.
    expect(updateMock).toHaveBeenCalledWith('book-9', { processingStatus: 'error' });
  });

  it('is a no-op on structure cleanup when the job has no associated book', async () => {
    getJobMock.mockResolvedValue({ bookId: null });

    await processingService.cancelJob('job-10');

    expect(transactionMock).not.toHaveBeenCalled();
    expect(sectionSoftDeleteMock).not.toHaveBeenCalled();
    expect(chapterSoftDeleteMock).not.toHaveBeenCalled();
    expect(updateMock).not.toHaveBeenCalled();
  });
});

// --- Pipeline failure refunds (KAN-303) -------------------------------------
// Drives the real orchestratePipeline through the EPUB branch (the PDF branch
// needs pdfjs/Mathpix to get off the ground; both branches share the identical
// failJob -> markBookErrored -> refundFailedJob catch tail).
describe('orchestratePipeline - refund on pipeline failure (KAN-303)', () => {
  // db.select().from().where().limit() -> the pdf_files row.
  const selectReturning = (rows: any[]) => () => ({
    from: () => ({ where: () => ({ limit: async () => rows }) }),
  });

  beforeEach(() => {
    for (const m of [
      updateMock, dbSelectMock, appendMock, failJobMock, updateJobProgressMock,
      completeJobMock, isJobActiveMock, findCatalogByHashMock, downloadPdfMock,
      parseEpubMock, chapterCreateMock, sectionCreateMock, refundFailedJobMock,
      getJobMock, transactionMock,
    ]) m.mockReset();

    // The three job-status writers are claim-based since KAN-332: they resolve
    // to the updated row while the job is active and to null once it has gone
    // terminal, and the pipeline reads that null as "cancelled". So the default
    // fixture must be "job is alive" — a bare undefined would make every
    // pipeline in this file bail out at stage 1.
    updateJobProgressMock.mockResolvedValue({ id: 'job-1', status: 'processing' });
    completeJobMock.mockResolvedValue({ id: 'job-1', status: 'completed' });
    failJobMock.mockResolvedValue({ id: 'job-1', status: 'failed' });
    isJobActiveMock.mockResolvedValue(true);

    findCatalogByHashMock.mockResolvedValue({ format: 'epub' });
    dbSelectMock.mockImplementation(selectReturning([{ r2Key: 'r2/key', fileHash: 'hash-1' }]));
    downloadPdfMock.mockResolvedValue(Buffer.from('epub-bytes'));
    parseEpubMock.mockReturnValue({
      title: 'Test Book',
      author: 'Test Author',
      chapters: [{ title: 'Ch 1', chapterIndex: 1, plainText: 'hello' }],
    });
    chapterCreateMock.mockResolvedValue({ id: 'chapter-1' });
    sectionCreateMock.mockResolvedValue({ id: 'section-1' });
    updateMock.mockResolvedValue(undefined);
    appendMock.mockResolvedValue(undefined);
    refundFailedJobMock.mockResolvedValue('no-charge');
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('refunds exactly once when a stage throws, and still fails the job + errors the book', async () => {
    downloadPdfMock.mockRejectedValue(new Error('R2 download failed'));

    await processingService.orchestratePipeline('job-1', 'hash-1', 'book-1');

    // KAN-243 contract must not regress.
    expect(failJobMock).toHaveBeenCalledWith('job-1', 'R2 download failed');
    expect(updateMock).toHaveBeenCalledWith('book-1', { processingStatus: 'error' });
    // KAN-303: the money goes back.
    expect(refundFailedJobMock).toHaveBeenCalledTimes(1);
    expect(refundFailedJobMock).toHaveBeenCalledWith('job-1');
  });

  it('refunds after the book has been errored, so a refund problem cannot strand the book', async () => {
    downloadPdfMock.mockRejectedValue(new Error('R2 download failed'));

    await processingService.orchestratePipeline('job-1', 'hash-1', 'book-1');

    expect(updateMock.mock.invocationCallOrder[0])
      .toBeLessThan(refundFailedJobMock.mock.invocationCallOrder[0]);
  });

  it('still resolves (never rethrows) after a stage failure', async () => {
    downloadPdfMock.mockRejectedValue(new Error('Mathpix timeout'));

    await expect(
      processingService.orchestratePipeline('job-1', 'hash-1', 'book-1'),
    ).resolves.toBeUndefined();
    expect(failJobMock).toHaveBeenCalledWith('job-1', 'Mathpix timeout');
  });

  it('issues no refund when the pipeline completes successfully', async () => {
    findCatalogByHashMock
      .mockResolvedValueOnce({ format: 'epub' }) // dispatcher
      .mockResolvedValueOnce(null);              // cover stage - skip

    await processingService.orchestratePipeline('job-1', 'hash-1', 'book-1');

    expect(completeJobMock).toHaveBeenCalledWith('job-1');
    expect(failJobMock).not.toHaveBeenCalled();
    expect(refundFailedJobMock).not.toHaveBeenCalled();
    expect(updateMock).toHaveBeenCalledWith('book-1', {
      processingStatus: 'complete',
      structureSource: 'epub',
    });
  });

  it('records the refund outcome on the job log so an owed refund is auditable', async () => {
    downloadPdfMock.mockRejectedValue(new Error('R2 download failed'));
    refundFailedJobMock.mockResolvedValue('refunded');

    await processingService.orchestratePipeline('job-1', 'hash-1', 'book-1');

    expect(appendMock).toHaveBeenCalledWith(
      'job-1', 'refund', 'Processing failed — payment refunded', 'info',
    );
  });

  it('logs an un-issued refund at error level so it can be reconciled by hand', async () => {
    downloadPdfMock.mockRejectedValue(new Error('R2 download failed'));
    refundFailedJobMock.mockResolvedValue('refund-failed');

    await processingService.orchestratePipeline('job-1', 'hash-1', 'book-1');

    expect(appendMock).toHaveBeenCalledWith(
      'job-1', 'refund', 'Processing failed — REFUND FAILED, manual refund required', 'error',
    );
  });

  it('does not rethrow when the refund audit-log write itself fails', async () => {
    downloadPdfMock.mockRejectedValue(new Error('R2 download failed'));
    refundFailedJobMock.mockResolvedValue('refunded');
    // The final append (the refund line) rejects; earlier appends succeed.
    appendMock.mockResolvedValue(undefined);
    appendMock.mockImplementation(async (_id: string, stage: string) => {
      if (stage === 'refund') throw new Error('logs table unavailable');
    });

    await expect(
      processingService.orchestratePipeline('job-1', 'hash-1', 'book-1'),
    ).resolves.toBeUndefined();
    expect(refundFailedJobMock).toHaveBeenCalledTimes(1);
  });

  it('leaves the cancel path free of refunds', async () => {
    getJobMock.mockResolvedValue({ id: 'job-1', bookId: 'book-1' });
    transactionMock.mockImplementation(async (fn: any) => fn({}));

    await processingService.cancelJob('job-1');

    expect(failJobMock).toHaveBeenCalledWith('job-1', 'Cancelled by user');
    expect(refundFailedJobMock).not.toHaveBeenCalled();
  });
});

// --- Cancellation actually stops the pipeline (KAN-332) ---------------------
// Before this, cancelJob only wrote 'failed' + tombstones: the running pipeline
// had no cancellation awareness at all, and updateJobProgress unconditionally
// re-set status='processing', so the next progress tick resurrected the job, the
// run re-inserted the structure it had just tombstoned, and it finished
// 'completed' with the book 'complete'. Driven through the EPUB branch (the PDF
// branch needs pdfjs to get off the ground); both share the same helpers.
describe('orchestratePipeline - honours a cancelled job (KAN-332)', () => {
  const selectReturning = (rows: any[]) => () => ({
    from: () => ({ where: () => ({ limit: async () => rows }) }),
  });

  const chapter = (i: number) => ({ title: `Ch ${i}`, chapterIndex: i, plainText: `text ${i}` });

  // A cancel has landed: the guarded updateJobProgress stops matching the row.
  const cancelledAtStructureTick = () =>
    updateJobProgressMock.mockImplementation(async (_jobId: string, _pct: number, stage: string) =>
      stage === 'structure' ? null : { id: 'job-1', status: 'processing' },
    );

  beforeEach(() => {
    for (const m of [
      updateMock, dbSelectMock, appendMock, failJobMock, updateJobProgressMock,
      completeJobMock, isJobActiveMock, findCatalogByHashMock, downloadPdfMock,
      parseEpubMock, chapterCreateMock, sectionCreateMock, refundFailedJobMock,
      getJobMock, transactionMock,
    ]) m.mockReset();

    updateJobProgressMock.mockResolvedValue({ id: 'job-1', status: 'processing' });
    completeJobMock.mockResolvedValue({ id: 'job-1', status: 'completed' });
    failJobMock.mockResolvedValue({ id: 'job-1', status: 'failed' });
    isJobActiveMock.mockResolvedValue(true);

    // Dispatcher sees the epub format; the cover stage then sees null and skips
    // it. That skip matters: bookRepository.updateCatalog is not part of this
    // file's mock, so a truthy catalog at the cover stage throws and the run
    // never reaches finalize - which would make the finalize assertions here
    // pass for the wrong reason.
    findCatalogByHashMock
      .mockResolvedValueOnce({ format: 'epub' })
      .mockResolvedValue(null);
    dbSelectMock.mockImplementation(selectReturning([{ r2Key: 'r2/key', fileHash: 'hash-1' }]));
    downloadPdfMock.mockResolvedValue(Buffer.from('epub-bytes'));
    parseEpubMock.mockReturnValue({
      title: 'Test Book',
      author: 'Test Author',
      chapters: [chapter(1), chapter(2), chapter(3)],
    });
    chapterCreateMock.mockResolvedValue({ id: 'chapter-1' });
    sectionCreateMock.mockResolvedValue({ id: 'section-1' });
    updateMock.mockResolvedValue(undefined);
    appendMock.mockResolvedValue(undefined);
    refundFailedJobMock.mockResolvedValue('no-charge');
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('bails at the next stage boundary when a progress tick finds the job gone', async () => {
    cancelledAtStructureTick();

    await processingService.orchestratePipeline('job-1', 'hash-1', 'book-1');

    // The whole point: the run stops instead of finishing.
    expect(completeJobMock).not.toHaveBeenCalled();
    expect(updateMock).not.toHaveBeenCalledWith('book-1', expect.objectContaining({
      processingStatus: 'complete',
    }));
  });

  it('never re-inserts the chapters/sections the cancel tombstoned', async () => {
    cancelledAtStructureTick();

    await processingService.orchestratePipeline('job-1', 'hash-1', 'book-1');

    expect(chapterCreateMock).not.toHaveBeenCalled();
    expect(sectionCreateMock).not.toHaveBeenCalled();
  });

  it('stops mid-loop, so a cancel during the structure stage stops creating rows', async () => {
    // Alive for the first two chapters, cancelled before the third.
    isJobActiveMock
      .mockResolvedValueOnce(true)
      .mockResolvedValueOnce(true)
      .mockResolvedValue(false);

    await processingService.orchestratePipeline('job-1', 'hash-1', 'book-1');

    expect(chapterCreateMock).toHaveBeenCalledTimes(2);
    expect(sectionCreateMock).toHaveBeenCalledTimes(2);
    expect(completeJobMock).not.toHaveBeenCalled();
  });

  it('cannot mark the book complete when the cancel lands during finalize', async () => {
    // Every tick still matched; the cancel only beat us to the finalize write.
    completeJobMock.mockResolvedValue(null);

    await processingService.orchestratePipeline('job-1', 'hash-1', 'book-1');

    expect(updateMock).not.toHaveBeenCalledWith('book-1', {
      processingStatus: 'complete',
      structureSource: 'epub',
    });
  });

  it('takes the quiet exit: no failJob, no book error, no refund on a cancelled run', async () => {
    cancelledAtStructureTick();

    await processingService.orchestratePipeline('job-1', 'hash-1', 'book-1');

    // cancelJob already wrote 'Cancelled by user' and set the book to 'error' —
    // re-running the failure tail would overwrite that and refund a cancel,
    // which the cancelJob policy explicitly rejects.
    expect(failJobMock).not.toHaveBeenCalled();
    expect(updateMock).not.toHaveBeenCalled();
    expect(refundFailedJobMock).not.toHaveBeenCalled();
  });

  it('leaves a log line explaining why the pipeline stopped', async () => {
    cancelledAtStructureTick();

    await processingService.orchestratePipeline('job-1', 'hash-1', 'book-1');

    expect(appendMock).toHaveBeenCalledWith(
      'job-1', 'cancel', 'EPUB pipeline stopped: job is no longer active (cancelled)',
    );
  });

  it('still resolves (never rethrows) on a cancelled run', async () => {
    updateJobProgressMock.mockResolvedValue(null);

    await expect(
      processingService.orchestratePipeline('job-1', 'hash-1', 'book-1'),
    ).resolves.toBeUndefined();
  });

  it('does not double-refund when a genuine error races something terminal', async () => {
    // A real stage failure, but failJob reports the job was already terminal
    // (cancelled, or claimed by a retry) — that owner owns the refund decision.
    // refundFailedJob is not idempotent, so running it here charges twice.
    downloadPdfMock.mockRejectedValue(new Error('R2 download failed'));
    failJobMock.mockResolvedValue(null);

    await processingService.orchestratePipeline('job-1', 'hash-1', 'book-1');

    expect(failJobMock).toHaveBeenCalledWith('job-1', 'R2 download failed');
    expect(refundFailedJobMock).not.toHaveBeenCalled();
    expect(updateMock).not.toHaveBeenCalled();
  });

  it('leaves an uncancelled run completely unaffected', async () => {
    await processingService.orchestratePipeline('job-1', 'hash-1', 'book-1');

    // All three chapters written, job completed, book complete, nothing failed.
    expect(chapterCreateMock).toHaveBeenCalledTimes(3);
    expect(completeJobMock).toHaveBeenCalledWith('job-1');
    expect(updateMock).toHaveBeenCalledWith('book-1', {
      processingStatus: 'complete',
      structureSource: 'epub',
    });
    expect(failJobMock).not.toHaveBeenCalled();
    expect(refundFailedJobMock).not.toHaveBeenCalled();
  });
});

// --- Outline walk keeps document order (KAN-384) -----------------------------
// A chapter whose outline mixes plain sections with sub-headed ones used to have
// its plain leaves emitted first and its nested groups after, so reading order
// and every page range derived from the reordered leaf list came out wrong.
describe('buildStructureFromOutline - mixed-depth outline order (KAN-384)', () => {
  const leaf = (title: string, pageNumber: number) => ({ title, pageNumber, children: [] });

  const run = async (outline: any[], totalPages: number) => {
    await buildStructureFromOutline('job-1', 'book-1', Buffer.from(''), outline, totalPages);
    const chapters = chapterCreateMock.mock.calls.map(([c]) => c);
    const sections = sectionCreateMock.mock.calls.map(([s]) => s);
    return { chapters, sections };
  };

  beforeEach(() => {
    chapterCreateMock.mockReset();
    sectionCreateMock.mockReset().mockResolvedValue({ id: 'section-1' });
    appendMock.mockReset().mockResolvedValue(undefined);
    let n = 0;
    chapterCreateMock.mockImplementation(async () => ({ id: `chapter-${++n}` }));
  });

  it('emits leaves in outline order with contiguous page ranges', async () => {
    const { chapters, sections } = await run([
      {
        title: 'Ch3', pageNumber: 100, children: [
          leaf('3.1', 100),
          { title: '3.2', pageNumber: 105, children: [leaf('3.2.1', 105), leaf('3.2.2', 110)] },
          leaf('3.3', 120),
          leaf('Exercises', 130),
        ],
      },
    ], 140);

    expect(sections.map(s => [s.title, s.startPage, s.endPage])).toEqual([
      ['3.1', 100, 104],
      ['3.2.1', 105, 109],
      ['3.2.2', 110, 119],
      ['3.3', 120, 129],
      ['Exercises', 130, 140],
    ]);
    expect(chapters.map(c => [c.title, c.startPage, c.endPage, c.sortOrder])).toEqual([
      ['Ch3', 100, 104, 1],
      ['Ch3 > 3.2', 105, 119, 2],
      ['Ch3', 120, 140, 3],
    ]);
    // Each section lands in the chapter it was emitted under.
    expect(sections.map(s => s.chapterId)).toEqual([
      'chapter-1', 'chapter-2', 'chapter-2', 'chapter-3', 'chapter-3',
    ]);
  });

  it('keeps a trailing Summary after the nested groups (Spring Boot shape)', async () => {
    const { sections } = await run([
      leaf('Acknowledgments', 16),
      {
        title: 'Ch1', pageNumber: 17, children: [
          { title: 'Three Features', pageNumber: 17, children: [leaf('Starters', 17), leaf('Autoconfiguration', 20)] },
          leaf('Summary', 22),
        ],
      },
      { title: 'Ch2', pageNumber: 23, children: [leaf('Maven', 23)] },
    ], 30);

    expect(sections.map(s => [s.title, s.startPage, s.endPage])).toEqual([
      ['Acknowledgments', 16, 16],
      ['Starters', 17, 19],
      ['Autoconfiguration', 20, 21],
      ['Summary', 22, 22],
      ['Maven', 23, 30],
    ]);
  });

  it('still injects the Introduction ahead of a leading nested group', async () => {
    const { chapters, sections } = await run([
      {
        title: 'Part 1', pageNumber: 1, children: [
          { title: 'Ch1', pageNumber: 3, children: [leaf('1.1', 3), leaf('1.2', 5)] },
          leaf('Afterword', 8),
        ],
      },
    ], 10);

    expect(chapters.map(c => c.title)).toEqual(['Part 1', 'Part 1 > Ch1', 'Part 1']);
    expect(sections.map(s => [s.title, s.startPage, s.endPage])).toEqual([
      ['Part 1 — Introduction', 1, 2],
      ['1.1', 3, 4],
      ['1.2', 5, 7],
      ['Afterword', 8, 10],
    ]);
  });

  it('leaves an outline with no mixed nesting structured exactly as before', async () => {
    const { chapters, sections } = await run([
      { title: 'Ch1', pageNumber: 1, children: [leaf('1.1', 1), leaf('1.2', 4)] },
      { title: 'Ch2', pageNumber: 6, children: [leaf('2.1', 6)] },
    ], 9);

    expect(chapters.map(c => [c.title, c.startPage, c.endPage])).toEqual([
      ['Ch1', 1, 5],
      ['Ch2', 6, 9],
    ]);
    expect(sections.map(s => [s.title, s.startPage, s.endPage])).toEqual([
      ['1.1', 1, 3],
      ['1.2', 4, 5],
      ['2.1', 6, 9],
    ]);
  });
});

describe('mapPageMarkdownToSections - partial Mathpix coverage (KAN-413)', () => {
  it('leaves a section that shares its first page with a flagged neighbour without richContent', () => {
    const sections = [
      { id: 'A', startPage: 30, endPage: 30 },
      { id: 'B', startPage: 30, endPage: 45 },
    ];
    const { updates, partialCount } = mapPageMarkdownToSections(sections, new Map([[30, 'page 30 md']]));
    expect(updates).toEqual([{ sectionId: 'A', richContent: 'page 30 md' }]);
    expect(partialCount).toBe(1);
  });

  it('writes no richContent for a flagged section whose middle page failed in Mathpix', () => {
    const sections = [{ id: 'S', startPage: 10, endPage: 12 }];
    const { updates, partialCount } = mapPageMarkdownToSections(sections, new Map([[10, 'p10'], [12, 'p12']]));
    expect(updates).toEqual([]);
    expect(partialCount).toBe(1);
  });

  it('joins every page of a fully covered section and ignores sections with no Mathpix pages', () => {
    const sections = [
      { id: 'S', startPage: 10, endPage: 12 },
      { id: 'T', startPage: 13, endPage: 20 },
      { id: 'U', startPage: 5, endPage: null },
    ];
    const pages = new Map([[5, 'p5'], [10, 'p10'], [11, 'p11'], [12, 'p12']]);
    const { updates, partialCount } = mapPageMarkdownToSections(sections, pages);
    expect(updates).toEqual([
      { sectionId: 'S', richContent: 'p10\n\np11\n\np12' },
      { sectionId: 'U', richContent: 'p5' },
    ]);
    expect(partialCount).toBe(0);
  });

  it('counts a page Mathpix saw as empty as covered', () => {
    const sections = [{ id: 'S', startPage: 10, endPage: 12 }];
    const { updates, partialCount } = mapPageMarkdownToSections(sections, new Map([[10, 'p10'], [11, ''], [12, 'p12']]));
    expect(updates).toEqual([{ sectionId: 'S', richContent: 'p10\n\np12' }]);
    expect(partialCount).toBe(0);
  });
});

describe('textExtractionProgress - progress never drops into Mathpix (KAN-442)', () => {
  it('tops out at 75, where the Mathpix stage starts', () => {
    expect(textExtractionProgress(1, 1)).toBe(75);
    expect(textExtractionProgress(40, 40)).toBe(75);
  });

  it('climbs from just above 20 without ever going down', () => {
    for (const total of [1, 3, 7, 40, 400]) {
      let prev = 20;
      for (let done = 1; done <= total; done++) {
        const pct = textExtractionProgress(done, total);
        expect(pct).toBeGreaterThanOrEqual(prev);
        prev = pct;
      }
    }
  });
});
