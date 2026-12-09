import { bookRepository } from '../repositories/book.repository.js';
import { chapterRepository } from '../repositories/chapter.repository.js';
import { sectionRepository } from '../repositories/section.repository.js';
import { vocabularyRepository } from '../repositories/vocabulary.repository.js';
import { processingLogRepository } from '../repositories/processing-log.repository.js';
import { db } from '../db/index.js';
import { processingJobs, pdfFiles, sections as sectionsTable, chapters as chaptersTable } from '../db/schema.js';
import { eq } from 'drizzle-orm';
import { ACTIVE_JOB_UPLOAD_CONFLICT, Errors, isUniqueViolation } from '../lib/errors.js';

type UploadTx = Parameters<Parameters<typeof db.transaction>[0]>[0];

/**
 * Resolve the active job for this file, refusing to adopt one owned by someone else.
 *
 * file_hash is content-addressed and a catalog row is deliberately shared across
 * users (schema.ts userCount / incrementCatalogUserCount), so two users uploading
 * the same textbook is a designed-for scenario. But the job index is global, and
 * another user's in-flight job is not merely a blocker for our insert — it is
 * unreadable to us: GET /processing/:jobId rejects a foreign job with a permanent
 * 404. Handing its id back to the uploader left their book at 'pending' forever
 * behind a Retry button that could only 404 again (KAN-322), so a foreign holder
 * is now an honest 409.
 *
 * Returns the caller's OWN active job when there is one, which is the same-user
 * dedup that stops a double upload from starting a second pipeline.
 */
async function resolveOwnActiveJob(fileHash: string, userId: string, executor?: UploadTx) {
  const activeJob = await processingLogRepository.findActiveJobByFileHash(fileHash, executor ?? db);
  if (activeJob && activeJob.userId !== userId) {
    throw Errors.conflict(ACTIVE_JOB_UPLOAD_CONFLICT);
  }
  return activeJob;
}

/**
 * Run an upload's job-creating transaction, mapping the global index's 23505 to
 * the same 409 the pre-check raises.
 *
 * resolveOwnActiveJob can still lose to a job that commits after its SELECT. The
 * transaction is already rolled back by the time we get here, so nothing
 * half-built survives the conflict (same net as the retry path, KAN-302).
 */
async function createJobTx<T>(run: (tx: UploadTx) => Promise<T>): Promise<T> {
  try {
    return await db.transaction(run);
  } catch (err) {
    if (!isUniqueViolation(err)) throw err;
    throw Errors.conflict(ACTIVE_JOB_UPLOAD_CONFLICT);
  }
}

/** Start the processing pipeline in a fire-and-forget manner. */
function startPipelineAsync(jobId: string, fileHash: string, bookId: string, mode: string) {
  setTimeout(async () => {
    try {
      const { processingService } = await import('./processing.service.js');
      await processingService.orchestratePipeline(jobId, fileHash, bookId, mode);
    } catch (err: any) {
      console.error('Processing pipeline failed:', err);
      const errorMessage = err?.message ?? 'Unknown error';
      // Mark the job failed. Log (don't swallow) if the write itself fails, so a
      // failed job-status write is traceable instead of vanishing (KAN-279).
      await processingLogRepository.failJob(jobId, errorMessage).catch((failErr) => {
        console.error(`[book.service] failed to mark job ${jobId} failed after pipeline error:`, failErr);
      });
      // Reliably set the book to 'error' via the KAN-243 net: markBookErrored
      // retries a couple times and logs CRITICAL on final failure, and never
      // rejects. This catch fires only for failures OUTSIDE the inner pipeline
      // nets (catalog lookup / dynamic import throwing), where this is the ONLY
      // thing that can rescue the book from a permanent 'processing' state.
      try {
        const { markBookErrored } = await import('./processing.service.js');
        await markBookErrored(bookId, jobId);
      } catch (importErr) {
        // The dynamic import itself failed — one of the exact cases this catch
        // guards. Fall back to a direct status write, logging loudly rather than
        // swallowing, so the stuck book is at least traceable in server logs.
        console.error(
          `[book.service] CRITICAL: could not load markBookErrored to rescue book ${bookId} (job ${jobId}); attempting direct status write.`,
          importErr,
        );
        await bookRepository.update(bookId, { processingStatus: 'error' }).catch((updateErr) => {
          console.error(
            `[book.service] CRITICAL: failed to set book ${bookId} to 'error' (job ${jobId}). Book may be stuck showing 'processing' — manual intervention required.`,
            updateErr,
          );
        });
      }
    }
  }, 0);
}

/**
 * Create the processing job for a book that has no live structure yet and start
 * its pipeline, or adopt the caller's own in-flight job for the file instead.
 * A foreign active job throws 409 (resolveOwnActiveJob).
 */
async function startJobForBook(fileHash: string, userId: string, bookId: string, mode: string) {
  const { jobId, shouldStartPipeline } = await createJobTx(async (tx) => {
    const activeJob = await resolveOwnActiveJob(fileHash, userId, tx);

    if (activeJob) {
      return { jobId: activeJob.id, shouldStartPipeline: false };
    }

    const [job] = await tx.insert(processingJobs).values({
      fileHash,
      userId,
      bookId,
      status: 'pending',
    }).returning();
    await processingLogRepository.recordMode(job.id, mode, tx);

    await bookRepository.update(bookId, { processingStatus: 'processing' });
    return { jobId: job.id, shouldStartPipeline: true };
  });

  if (shouldStartPipeline && jobId) {
    startPipelineAsync(jobId, fileHash, bookId, mode);
  }
  return jobId;
}

export const bookService = {
  async listBooks(userId: string) {
    return bookRepository.findByUserId(userId);
  },

  async getBook(id: string, userId: string) {
    const book = await bookRepository.findById(id);
    if (!book || book.userId !== userId) throw Errors.notFound('Book');
    return book;
  },

  async updateBook(id: string, userId: string, data: Record<string, unknown>) {
    const book = await this.getBook(id, userId);
    return bookRepository.update(book.id, data);
  },

  async deleteBook(id: string, userId: string) {
    const book = await this.getBook(id, userId);
    // Stop any pipeline still running for this book before tearing it down.
    // Without this the run kept paying for Mathpix/OCR, wrote new chapters under
    // the deleted book and stamped it 'complete' (KAN-369). Failing the job is
    // enough: the pipeline's checkpoints see it go terminal and take the quiet
    // cancel exit. No refund, matching cancelJob's policy. Done before the
    // cascade so most of what the run wrote before stopping is covered by it.
    const stoppedJobs = await processingLogRepository.failActiveJobsByBookId(book.id, 'Book deleted during processing');
    for (const job of stoppedJobs) {
      await processingLogRepository
        .append(job.id, 'cancel', 'Processing cancelled: book was deleted')
        .catch((err) => console.error(`[book.service] failed to log delete-cancel for job ${job.id}`, err));
    }
    // Cascade soft-delete: chapters, sections, vocabulary for this book.
    // The WHERE deletedAt IS NULL guard inside each helper keeps re-runs idempotent.
    // Soft-deleted vocab rows flow back to clients as tombstones via the existing
    // findModifiedSince path, so every device cleans up its local vocab on next sync.
    await chapterRepository.softDeleteByBookId(book.id);
    await sectionRepository.softDeleteByBookId(book.id);
    await vocabularyRepository.softDeleteByBookId(book.id);
    await bookRepository.softDelete(book.id);
    return { deleted: true };
  },

  async updateBookMetadata(
    bookId: string,
    userId: string,
    data: { title?: string; author?: string; description?: string; coverUrl?: string | null; language?: string; publisher?: string; publishYear?: number | null },
  ) {
    const book = await this.getBook(bookId, userId);
    const catalog = await bookRepository.findCatalogById(book.catalogId);
    if (!catalog) throw Errors.notFound('Catalog entry');

    // `title` is dropped on purpose. book_catalog is shared across every user holding the
    // same file_hash, and this route only authorizes "the book is on your shelf" — so a
    // personal rename here renamed the book for everyone, rewrote the Marketplace listing
    // and poisoned the fuzzy upload dedup. Renames belong in the per-user books.custom_title
    // (carried by /sync); catalog titles stay admin-only via PUT /admin/catalog/:id.
    // The route schema still accepts title so older deployed clients don't start 400ing.
    const { title: _ignoredTitle, ...catalogData } = data;
    const patch = {
      ...catalogData,
      coverUrl: data.coverUrl ?? undefined,
      publishYear: data.publishYear ?? undefined,
    };
    // Nothing left to write — don't touch the shared row (not even its updated_at).
    if (Object.values(patch).every((v) => v === undefined)) return { book, catalog };

    // Same bug class for every other field (KAN-371): once another user holds this catalog
    // row, an author/cover/description edit here would rewrite it for them and for the
    // Marketplace listing. Only the sole live holder may still write it; otherwise the
    // shared row is left alone and the caller's edit stays local to their device.
    // Admins edit shared rows via PUT /admin/catalog/:id.
    if (await bookRepository.hasOtherLiveHolder(catalog.id, userId)) return { book, catalog };

    const updated = await bookRepository.updateCatalog(catalog.id, patch);
    return { book, catalog: updated };
  },

  async handleUpload(
    userId: string,
    fileHash: string,
    fileBuffer: Buffer,
    totalPages: number,
    title: string,
    author?: string,
    mode: string = 'full',
    format: 'pdf' | 'epub' = 'pdf',
    /** title/author were read from the file itself (EPUB dc:title), so they outrank a Google guess */
    titleFromFile = false,
  ) {
    // 1. Check if catalog entry exists for this hash
    let catalogEntry = await bookRepository.findCatalogByHash(fileHash);
    const catalogExisted = catalogEntry !== null;

    if (catalogEntry) {
      // Touch the row without counting a user yet — the adoption bump belongs
      // to the truly-new-book branch below, so that re-uploading a book you
      // already own (or restoring one you deleted) stops inflating the count.
      //
      // The write itself must stay HERE, before the R2 upload. reclaimOrphanedStorage
      // (jobs/cleanup.ts) uses bookCatalog.updatedAt to tell an in-flight re-upload
      // against a currently-unreferenced catalog from a genuine orphan; a catalog
      // whose books rows were all hard-deleted is older than the grace period on
      // both timestamps, so dropping this touch would let the hourly job delete the
      // catalog row and its R2 objects mid-upload.
      await bookRepository.touchCatalog(catalogEntry.id);
    } else {
      // 2. Look up metadata from Google Books (PDF-friendly metadata source)
      const { metadataService } = await import('./metadata.service.js');
      const metadata = await metadataService.lookupGoogleBooks(title, author);

      // 3. Create catalog entry
      catalogEntry = await bookRepository.createCatalog({
        title: titleFromFile ? title : (metadata?.title ?? title),
        author: (titleFromFile && author) || (metadata?.author ?? author),
        description: metadata?.description,
        coverUrl: metadata?.coverUrl,
        isbn: metadata?.isbn,
        publisher: metadata?.publisher,
        publishYear: metadata?.publishYear,
        categories: metadata?.categories,
        language: metadata?.language ?? 'en',
        fileHash,
        totalPages,
        format,
        metadataSource: metadata ? 'google_books' : 'manual',
      });
    }

    // 4. Upload the source file to R2 (skip if already stored). The pdf_files
    // table stores both PDFs and EPUBs (naming is historical) — the r2Key
    // carries the actual extension.
    const [existingFile] = await db.select().from(pdfFiles).where(eq(pdfFiles.fileHash, fileHash)).limit(1);

    if (!existingFile) {
      const { storageService } = await import('./storage.service.js');
      const r2Key = await storageService.uploadBookFile(fileHash, fileBuffer, format);
      await db.insert(pdfFiles).values({
        fileHash,
        r2Key,
        sizeBytes: fileBuffer.length,
      }).onConflictDoNothing();
    }

    // 5. Find existing book (active or soft-deleted) for this user+catalog.
    // The unique index on (userId, catalogId) covers ALL rows including soft-deleted,
    // so we must handle deleted books to avoid a constraint violation on re-upload.
    const existing = await bookRepository.findByUserIdAndCatalogId(userId, catalogEntry.id);

    if (existing) {
      const { jobId, shouldStartPipeline } = await createJobTx(async (tx) => {
        // Nothing to process for a book that's already finished. Checked BEFORE
        // the active-job lookup so re-uploading a book you've already completed
        // stays the no-op it has always been, rather than turning into a 409 on
        // someone else's unrelated in-flight job for the same file (KAN-322).
        if (existing.processingStatus === 'complete') {
          return { jobId: undefined, shouldStartPipeline: false };
        }

        // Check for an active job inside the transaction. Only our own job can be
        // adopted; a foreign one throws 409. Nothing in this branch has been
        // mutated yet, so the throw leaves the book exactly as it was.
        const activeJob = await resolveOwnActiveJob(fileHash, userId, tx);

        if (activeJob) {
          return { jobId: activeJob.id, shouldStartPipeline: false };
        }

        // A failed earlier run keeps whatever structure it built, and the new run
        // only inserts, so without this every chapter and section would appear
        // twice. Soft-delete, as /retry and stuck-job recovery do, so other
        // devices get tombstones (KAN-229 / KAN-254, KAN-365).
        await sectionRepository.softDeleteByBookId(existing.id, tx);
        await chapterRepository.softDeleteByBookId(existing.id, tx);

        // Insert new job — partial unique index prevents duplicates
        const [job] = await tx.insert(processingJobs).values({
          fileHash,
          userId,
          bookId: existing.id,
          status: 'pending',
        }).returning();
        await processingLogRepository.recordMode(job.id, mode, tx);

        await bookRepository.update(existing.id, { processingStatus: 'processing' });
        return { jobId: job.id, shouldStartPipeline: true };
      });

      if (shouldStartPipeline && jobId) {
        startPipelineAsync(jobId, fileHash, existing.id, mode);
      }

      return { book: existing, catalogEntry, jobId, isNew: false };
    }

    // Both paths below mutate before they reach their transaction: the restore
    // path hard-deletes the old chapters/sections and clears deletedAt, and the
    // new-book path inserts a books row and bumps the catalog's userCount. A 409
    // raised from inside those transactions would roll back only the job insert
    // and leave a stripped or orphaned book behind — the exact permanent
    // 'pending' this fixes — so the collision is caught here, before any of it
    // (KAN-322). Their in-transaction checks still run, to close the race.
    await resolveOwnActiveJob(fileHash, userId);

    // Check for soft-deleted book with the same user+catalog (re-upload after delete)
    const deleted = await bookRepository.findDeletedByUserIdAndCatalogId(userId, catalogEntry.id);

    if (deleted) {
      // Restore the soft-deleted book: clear deletedAt, clean up old structure, re-process
      await db.delete(sectionsTable).where(eq(sectionsTable.bookId, deleted.id));
      await db.delete(chaptersTable).where(eq(chaptersTable.bookId, deleted.id));

      const restoredBook = await bookRepository.restore(deleted.id, { processingStatus: 'pending' });
      // restore() is genuinely nullable: the UPDATE ... .returning() yields no row if the
      // target vanished between the find and the update. Fail loud here instead of asserting
      // non-null and shipping { book: null } to a client that dereferences data.book.id.
      if (!restoredBook) {
        throw Errors.processingFailed('Failed to restore previously deleted book during re-upload');
      }

      const jobId = await startJobForBook(fileHash, userId, deleted.id, mode);

      return { book: restoredBook, catalogEntry, jobId, isNew: false };
    }

    // Truly new book — create fresh
    const book = await bookRepository.create({
      userId,
      catalogId: catalogEntry.id,
      processingStatus: 'pending',
    });

    // One more reader of this catalog. Skipped when we created the catalog just
    // above: userCount defaults to 1, which already counts this user.
    if (catalogExisted) {
      catalogEntry = await bookRepository.incrementCatalogUserCount(catalogEntry.id) ?? catalogEntry;
    }

    // Atomically create processing job for the new book
    const jobId = await startJobForBook(fileHash, userId, book.id, mode);

    return { book, catalogEntry, jobId, isNew: true };
  },

  /**
   * Put a catalog book on the user's shelf (admin marketplace). The catalog's
   * file is already in R2, so this builds the structure the same way an upload
   * of that file would: it starts a processing job rather than writing a
   * 'complete' book with no chapters, which could never be read or processed
   * (KAN-444).
   */
  async addCatalogToShelf(userId: string, catalogId: string, mode: string = 'full') {
    const catalog = await bookRepository.findCatalogById(catalogId);
    if (!catalog) throw Errors.notFound('Catalog entry');

    const existing = await bookRepository.findByUserIdAndCatalogId(userId, catalogId);
    if (existing) return { book: existing, alreadyExists: true as const };

    // Refuse before mutating anything, as handleUpload does (KAN-322): a 409
    // from inside the job transaction would leave a restored or new book behind
    // with no job.
    await resolveOwnActiveJob(catalog.fileHash, userId);

    // A delete is a soft delete, and idx_books_user_catalog covers soft-deleted
    // rows too, so the (user, catalog) slot is still occupied after a delete —
    // inserting here would raise 23505. Restore the tombstoned row instead.
    //
    // The old chapters/sections stay soft-deleted: those tombstones have already
    // synced to the user's other devices, and the pipeline only reads and
    // inserts live rows, so the new run builds a fresh structure beside them.
    const deleted = await bookRepository.findDeletedByUserIdAndCatalogId(userId, catalogId);
    if (deleted) {
      const restored = await bookRepository.restore(deleted.id, { processingStatus: 'pending' });
      // restore() is genuinely nullable — the UPDATE ... returning() yields no row
      // if the target vanished between the find and the update. Fail loud rather
      // than shipping { book: null } to a client that dereferences book.id.
      if (!restored) throw Errors.conflict('Book was removed while it was being restored');
      // No userCount bump: this user was already counted when they first added it.
      const jobId = await startJobForBook(catalog.fileHash, userId, restored.id, mode);
      return { book: restored, jobId, alreadyExists: false as const, restored: true };
    }

    let book;
    try {
      book = await bookRepository.create({ userId, catalogId, processingStatus: 'pending' });
    } catch (err) {
      // Lost a race: a concurrent request inserted the row between our lookups
      // and this insert. Re-read and answer idempotently instead of 500ing.
      if (!isUniqueViolation(err)) throw err;
      const raced = await bookRepository.findByUserIdAndCatalogId(userId, catalogId);
      if (raced) return { book: raced, alreadyExists: true as const };
      throw Errors.conflict('This book is already on your shelf');
    }

    await bookRepository.incrementCatalogUserCount(catalogId);
    const jobId = await startJobForBook(catalog.fileHash, userId, book.id, mode);
    return { book, jobId, alreadyExists: false as const, isNew: true };
  },
};
