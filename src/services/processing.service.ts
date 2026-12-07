import { storageService } from './storage.service.js';
import { pdfService, BlankRasterError } from './pdf.service.js';
import type { OutlineItem } from './pdf.service.js';
import { parseEpub } from './epub.service.js';
import { billingService } from './billing.service.js';
import type { RefundOutcome } from './billing.service.js';
import { bookRepository } from '../repositories/book.repository.js';
import { processingLogRepository, TOC_ONLY_MATHPIX_SKIP_MESSAGE } from '../repositories/processing-log.repository.js';
import { chapterRepository } from '../repositories/chapter.repository.js';
import { sectionRepository } from '../repositories/section.repository.js';
import { NibParser } from '../lib/nib/parser.js';
import { NibDocument } from '../lib/nib/models.js';
import { inFlightJobIds } from '../jobs/in-flight.js';
import { db } from '../db/index.js';
import { pdfFiles, bookCatalog, books } from '../db/schema.js';
import { eq } from 'drizzle-orm';

const parser = new NibParser();

/**
 * Reliably mark a book as processingStatus:'error' on a pipeline failure.
 *
 * This is the *only* place the pipelines set the book to 'error' — the internal
 * catch never rethrows, so the caller-level nets (book.service startPipelineAsync,
 * processing.ts retry route) never run for a pipeline-internal failure. A silently
 * swallowed write here (the former `.catch(() => {})`) would leave the book stuck
 * showing 'processing' forever with no error/Retry affordance (KAN-243).
 *
 * So: retry a couple times to ride out the transient DB blip that's plausible
 * precisely when the pipeline just failed (pool exhaustion / connection drop /
 * timeout), and if it STILL fails, log loudly so ops can see the stuck book
 * instead of discarding the failure.
 */
export async function markBookErrored(bookId: string, jobId: string): Promise<void> {
  const MAX_ATTEMPTS = 3;
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    try {
      await bookRepository.update(bookId, { processingStatus: 'error' });
      return;
    } catch (err: any) {
      if (attempt === MAX_ATTEMPTS) {
        console.error(
          `[processing] CRITICAL: failed to set book ${bookId} to 'error' after ${MAX_ATTEMPTS} attempts (job ${jobId}). Book may be stuck showing 'processing' — manual intervention required.`,
          err,
        );
        return;
      }
      // Short linear backoff before retrying the status write.
      await new Promise((resolve) => setTimeout(resolve, 200 * attempt));
    }
  }
}

/**
 * Refund a failed job and leave a record of what happened on the job's own
 * processing log, so an owed-but-unissued refund is visible next to the
 * failure that caused it instead of only in the server console (KAN-303).
 */
const REFUND_LOG: Record<RefundOutcome, { message: string; level: string }> = {
  'refunded': { message: 'Processing failed — payment refunded', level: 'info' },
  'no-charge': { message: 'Processing failed — no charge to refund', level: 'info' },
  'refund-failed': {
    message: 'Processing failed — REFUND FAILED, manual refund required',
    level: 'error',
  },
};

/**
 * Thrown to unwind a pipeline whose job is no longer active — in practice, one
 * the user cancelled. Both pipelines' catch blocks recognise it and take the
 * quiet exit (no failJob, no markBookErrored, no refund) instead of the failure
 * tail, because whoever made the job terminal already wrote its outcome.
 */
class JobCancelledError extends Error {
  constructor(jobId: string) {
    super(`Processing job ${jobId} is no longer active — stopping pipeline`);
    this.name = 'JobCancelledError';
  }
}

/**
 * Advance a job's progress, or bail out if it has gone terminal.
 *
 * Every stage boundary already ticks progress, so routing those ticks through
 * here turns all of them into cancellation checkpoints for free — including the
 * ones immediately before the two paid stages (Mathpix, Anthropic OCR). Nothing
 * else in the pipeline had any cancellation awareness before KAN-332.
 */
async function advance(jobId: string, progress: number, stage: string): Promise<void> {
  const updated = await processingLogRepository.updateJobProgress(jobId, progress, stage);
  if (!updated) throw new JobCancelledError(jobId);
}

/**
 * Cancellation checkpoint that does not write a progress row. Used inside the
 * paid per-page loops, whose own progress ticks only fire at the end of each
 * iteration — without these, a cancel still pays for the whole in-flight batch.
 */
async function assertJobActive(jobId: string): Promise<void> {
  if (!(await processingLogRepository.isJobActive(jobId))) {
    throw new JobCancelledError(jobId);
  }
}

/**
 * Shared quiet exit for a cancelled run: leave one log line explaining why the
 * pipeline stopped, next to the 'cancel' entry cancelJob already wrote.
 */
async function logCancelledExit(jobId: string, stageLabel: string): Promise<void> {
  await processingLogRepository
    .append(jobId, 'cancel', `${stageLabel} stopped: job is no longer active (cancelled)`)
    .catch((err) => console.error(`[processing] failed to log cancelled exit for job ${jobId}`, err));
}

async function refundAndLog(jobId: string): Promise<void> {
  const outcome = await billingService.refundFailedJob(jobId);
  const { message, level } = REFUND_LOG[outcome];
  // Never let the audit-log write resurface as an unhandled pipeline error —
  // the refund itself has already happened by this point.
  await processingLogRepository
    .append(jobId, 'refund', message, level)
    .catch((err) => console.error(`[processing] failed to log refund outcome for job ${jobId}`, err));
}

export const processingService = {
  /**
   * Dispatch the right per-format pipeline based on the book's catalog format.
   * PDFs run the full 8-stage pipeline; EPUBs run a much simpler pipeline
   * (unzip + parse OPF/XHTML + extract plain text + insert sections).
   */
  async orchestratePipeline(jobId: string, fileHash: string, bookId: string, mode: string = 'full'): Promise<void> {
    inFlightJobIds.add(jobId);
    try {
      // Look up the catalog to decide which pipeline to run.
      const catalog = await bookRepository.findCatalogByHash(fileHash);
      if (catalog?.format === 'epub') {
        return await orchestrateEpubPipeline(jobId, fileHash, bookId);
      }
      return await orchestratePdfPipeline(jobId, fileHash, bookId, mode);
    } finally {
      inFlightJobIds.delete(jobId);
    }
  },

  /**
   * Cancel a processing job.
   *
   * Deliberately issues NO refund. This path calls failJob directly rather than
   * going through either pipeline's catch, so the KAN-303 failure refund does
   * not reach it — and that is the intended policy: a user choosing to stop
   * their own job is a product decision, not the pipeline failing them. If that
   * policy ever changes, wire it up here explicitly rather than by moving the
   * refund onto the shared failJob path, which would refund cancels by accident.
   */
  async cancelJob(jobId: string): Promise<void> {
    await processingLogRepository.append(jobId, 'cancel', 'Processing cancelled by user');
    await processingLogRepository.failJob(jobId, 'Cancelled by user');
    const job = await processingLogRepository.getJob(jobId);
    if (job?.bookId) {
      const bookId = job.bookId;
      // Clean up structure created during processing, then reset book status.
      // Soft-delete (not hard-delete) inside a transaction so sync ships deletedAt
      // tombstones to other devices instead of leaving them with stale chapters/
      // sections they could resurrect on their next push. Mirrors the retry path
      // (src/routes/processing.ts) — KAN-229 / KAN-254 fixed retry; KAN-270 the cancel path.
      await db.transaction(async (tx) => {
        await sectionRepository.softDeleteByBookId(bookId, tx);
        await chapterRepository.softDeleteByBookId(bookId, tx);
      });
      await bookRepository.update(bookId, { processingStatus: 'error' });
    }
  },
};

/**
 * Original PDF pipeline — 8 stages (download, metadata, toc, structure,
 * text extraction, Mathpix, OCR, cover + finalize). Unchanged by the EPUB
 * feature beyond being extracted from orchestratePipeline as a private fn.
 */
async function orchestratePdfPipeline(jobId: string, fileHash: string, bookId: string, mode: string = 'full'): Promise<void> {
    // Mirror of the pdfjs document below, visible to the exit paths. A cancel is
    // now an expected way out of this pipeline, and bailing without destroying
    // the document would leak a whole book's page cache on every cancel.
    let openDoc: { destroy: () => Promise<void> } | null = null;
    try {
      // ── Stage 1: Download PDF (0-5%) ──────────────────────────────
      await advance(jobId, 0, 'download');
      await processingLogRepository.append(jobId, 'download', 'Downloading PDF from storage...');

      const [pdfFile] = await db.select().from(pdfFiles).where(eq(pdfFiles.fileHash, fileHash)).limit(1);
      if (!pdfFile) throw new Error('PDF file not found in storage');

      const pdfBuffer = await storageService.downloadPdf(pdfFile.r2Key);
      await advance(jobId, 5, 'download');
      await processingLogRepository.append(jobId, 'download', `PDF downloaded (${(pdfBuffer.length / 1024 / 1024).toFixed(1)} MB)`);

      // ── Stage 2: Extract metadata (5-10%) ─────────────────────────
      await advance(jobId, 5, 'metadata');
      await processingLogRepository.append(jobId, 'metadata', 'Extracting PDF metadata...');

      // Load document ONCE and reuse for all stages
      const doc = await pdfService.loadDocument(pdfBuffer);
      openDoc = doc;
      const totalPages = doc.numPages;

      let metadataTitle = 'unknown';
      let metadataAuthor = 'unknown';
      try {
        const meta = await doc.getMetadata();
        const info = meta?.info as any;
        metadataTitle = info?.Title || 'unknown';
        metadataAuthor = info?.Author || 'unknown';
      } catch (err: any) {
        await processingLogRepository.append(
          jobId, 'metadata',
          `getMetadata() threw: ${err?.message ?? String(err)} — falling back to title="unknown", author="unknown"`,
          'warn',
        );
      }

      await processingLogRepository.append(
        jobId, 'metadata',
        `Metadata extracted: ${totalPages} pages, title="${metadataTitle}", author="${metadataAuthor}"`,
      );
      await advance(jobId, 10, 'metadata');

      // ── Stage 3: Parse TOC (10-15%) ───────────────────────────────
      await advance(jobId, 10, 'toc');
      await processingLogRepository.append(jobId, 'toc', 'Extracting table of contents...');

      const outline = await pdfService.extractOutlineFromDoc(doc);
      const hasToc = outline !== null && outline.length > 0;

      await processingLogRepository.append(
        jobId, 'toc',
        hasToc
          ? `TOC found with ${outline.length} top-level entries`
          : 'No TOC found — will use batch structure',
      );
      await advance(jobId, 15, 'toc');

      // ── Stage 4: Build structure (15-20%) ─────────────────────────
      await advance(jobId, 15, 'structure');
      await processingLogRepository.append(jobId, 'structure', 'Building chapter/section structure...');

      if (hasToc && outline) {
        await buildStructureFromOutline(jobId, bookId, pdfBuffer, outline, totalPages);
      } else {
        await buildBatchStructure(jobId, bookId, totalPages);
      }

      await advance(jobId, 20, 'structure');
      await processingLogRepository.append(jobId, 'structure', 'Structure built successfully');

      // ── Stage 5: Extract text (20-80%) ────────────────────────────
      await advance(jobId, 20, 'text_extraction');
      await processingLogRepository.append(jobId, 'text_extraction', 'Starting text extraction...');

      const allSections = await sectionRepository.findByBookId(bookId);
      const totalSections = allSections.length;

      for (let i = 0; i < totalSections; i++) {
        const section = allSections[i];
        const startPage = section.startPage ?? 1;
        const endPage = section.endPage ?? startPage;

        // Mirror frontend's NibService.getCleanText():
        // 1. Extract rich page range (with font resolution)
        // 2. Parse entire range with NibParser.parseDocument() (handles cross-page paragraphs)
        // 3. Get NibDocument.fullText (headers/footers/footnotes removed)
        let sectionText: string | null = null;
        try {
          const rawPages = await pdfService.extractRichPageRangeFromDoc(doc, startPage, endPage);
          const docData = parser.parseDocument(rawPages, metadataTitle, metadataAuthor);
          const nibDoc = NibDocument.fromData(docData);
          sectionText = nibDoc.fullText.trim() || null;
        } catch (err: any) {
          await processingLogRepository.append(
            jobId, 'text_extraction',
            `NibParser failed for section "${section.title}": ${err.message}, trying raw extraction`,
            'warn',
          );
          // Fallback: raw text extraction (same as frontend fallback)
          try {
            const pageTexts: string[] = [];
            for (let p = startPage; p <= endPage; p++) {
              const text = await pdfService.extractPageTextFromDoc(doc, p);
              if (text.trim()) pageTexts.push(text);
            }
            sectionText = pageTexts.join('\n\n') || null;
          } catch {
            // Page has no extractable text
          }
        }

        if (sectionText) {
          await sectionRepository.update(section.id, { extractedText: sectionText });
        }

        await advance(jobId, textExtractionProgress(i + 1, totalSections), 'text_extraction');

        if ((i + 1) % 5 === 0 || i === totalSections - 1) {
          await processingLogRepository.append(
            jobId, 'text_extraction',
            `Extracted text for ${i + 1}/${totalSections} sections`,
          );
        }
      }

      // ── Stage 5b: Mathpix rich content (skip in toc-only mode) ──────
      if (mode === 'toc-only') {
        await processingLogRepository.append(jobId, 'mathpix', TOC_ONLY_MATHPIX_SKIP_MESSAGE);
        await advance(jobId, 80, 'mathpix');
      } else {
      const { mathpixService } = await import('./mathpix.service.js');
      if (mathpixService.isConfigured()) {
        await advance(jobId, MATHPIX_START_PROGRESS, 'mathpix');

        try {
          // Cherry-pick: only send pages that likely contain tables or formulas
          const sectionsForMathpix = await sectionRepository.findByBookId(bookId);

          // Patterns that indicate rich content needing Mathpix
          const richContentPattern = /\$.*\$|\\frac|\\sum|\\int|\\sqrt|\\begin\{|\\end\{|\|[-+|]+\||[│┃┆┊]|^\s*[-|]+\s*$/m;
          const tableHeaderPattern = /(\t.*){2,}|(\s{2,}\S+){3,}/m;

          // Collect unique page numbers that need Mathpix processing
          const pagesNeedingMathpix = new Set<number>();
          for (const section of sectionsForMathpix) {
            const text = section.extractedText ?? '';
            if (richContentPattern.test(text) || tableHeaderPattern.test(text)) {
              const startPage = section.startPage ?? 1;
              const endPage = section.endPage ?? startPage;
              for (let p = startPage; p <= endPage; p++) {
                pagesNeedingMathpix.add(p);
              }
            }
          }

          const sortedPages = Array.from(pagesNeedingMathpix).sort((a, b) => a - b);
          await processingLogRepository.append(
            jobId, 'mathpix',
            `Cherry-picked ${sortedPages.length} of ${totalPages} pages for Mathpix (tables/formulas detected)`,
          );

          if (sortedPages.length === 0) {
            await processingLogRepository.append(jobId, 'mathpix', 'No pages with tables/formulas detected — skipping Mathpix');
          } else {
            // Process cherry-picked pages via per-page image API (5 concurrent).
            // A page with no entry here is one Mathpix never covered; a genuinely
            // empty page maps to '' so it doesn't count against its section.
            const pageMarkdown = new Map<number, string>(); // page number → markdown
            const CONCURRENCY = 5;

            for (let i = 0; i < sortedPages.length; i += CONCURRENCY) {
              // Mathpix bills per page and this loop's own progress tick only
              // fires after the batch resolves, so check before spending.
              await assertJobActive(jobId);
              const batch = sortedPages.slice(i, i + CONCURRENCY);
              const results = await Promise.all(
                batch.map(async (pageNum) => {
                  try {
                    const imageBuffer = await pdfService.renderPageToImageFromDoc(doc, pageNum, 2.0);
                    const md = await mathpixService.convertPageToMarkdown(imageBuffer);
                    return { pageNum, md };
                  } catch (err: any) {
                    // A blank page with no text has nothing for Mathpix to add.
                    // A blank render of a page that DOES have text is a failed
                    // render (KAN-315), so that one still leaves the page uncovered.
                    if (err instanceof BlankRasterError) {
                      const pageText = await pdfService.extractPageTextFromDoc(doc, pageNum).catch(() => null);
                      if (pageText !== null && !pageText.trim()) return { pageNum, md: '' };
                    }
                    await processingLogRepository.append(
                      jobId, 'mathpix',
                      `Warning: Mathpix failed for page ${pageNum}: ${err.message}`,
                      'warn',
                    );
                    return { pageNum, md: null };
                  }
                }),
              );
              for (const { pageNum, md } of results) {
                if (md !== null) pageMarkdown.set(pageNum, md.trim() ? md : '');
              }

              // Progress: 75-80% range
              const progress = Math.round(MATHPIX_START_PROGRESS + ((i + batch.length) / sortedPages.length) * 5);
              await advance(jobId, progress, 'mathpix');
            }

            await processingLogRepository.append(jobId, 'mathpix', `Mathpix returned content for ${[...pageMarkdown.values()].filter(Boolean).length} pages`);

            // Map per-page markdown to sections
            const { updates, partialCount } = mapPageMarkdownToSections(sectionsForMathpix, pageMarkdown);
            for (const { sectionId, richContent } of updates) {
              await sectionRepository.update(sectionId, { richContent });
            }

            const partialNote = partialCount > 0
              ? ` (${partialCount} skipped: Mathpix covered only part of their pages)`
              : '';
            await processingLogRepository.append(
              jobId, 'mathpix',
              `Mapped rich content to ${updates.length} sections${partialNote}`,
            );
          }
        } catch (err: any) {
          // This try wraps a progress tick, so it would otherwise swallow the
          // cancellation bail-out as a Mathpix warning and let the run continue.
          if (err instanceof JobCancelledError) throw err;
          await processingLogRepository.append(
            jobId, 'mathpix',
            `Mathpix failed: ${err.message}`,
            'warn',
          );
        }

        await advance(jobId, 80, 'mathpix');
      } else {
        await processingLogRepository.append(jobId, 'mathpix', 'Mathpix not configured — skipping rich content extraction');
      }
      } // end mode !== 'toc-only'

      // ── Stage 6: OCR fallback (skip in toc-only mode) ──────────────
      if (mode === 'toc-only') {
        await processingLogRepository.append(jobId, 'ocr', 'TOC-only mode — skipping OCR');
        await advance(jobId, 90, 'ocr');
      } else {
      await advance(jobId, 80, 'ocr');
      await processingLogRepository.append(jobId, 'ocr', 'Checking for sections needing OCR...');

      const updatedSections = await sectionRepository.findByBookId(bookId);
      const emptySections = updatedSections.filter(s => !s.extractedText || s.extractedText.trim().length < 20);

      if (emptySections.length > 0) {
        await processingLogRepository.append(
          jobId, 'ocr',
          `Found ${emptySections.length} sections with insufficient text — running OCR...`,
        );

        // OCR runs on the job owner's own AI key (bring your own key,
        // 2026-11-17). Without a key that can read images the stage is skipped
        // with one clear log line instead of one failure per page.
        const ocrOwner = (await processingLogRepository.getJob(jobId))?.userId;
        const { runAi } = await import('../ai/service.js');
        let ocrBlocked = !ocrOwner;
        if (!ocrOwner) {
          await processingLogRepository.append(jobId, 'ocr', 'Skipping OCR: this job has no owner to run AI for', 'warn');
        }

        for (let i = 0; i < emptySections.length && !ocrBlocked; i++) {
          const section = emptySections[i];
          const startPage = section.startPage ?? 1;
          const endPage = section.endPage ?? startPage;

          let ocrText = '';
          for (let page = startPage; page <= endPage; page++) {
            // One model call per page and the stage's progress tick only fires
            // once the whole section is done — a long section would keep
            // billing the reader's key well past the cancel without this checkpoint.
            await assertJobActive(jobId);
            try {
              const imageBuffer = await pdfService.renderPageToImage(pdfBuffer, page, 2.0);
              const result = await runAi(ocrOwner!, 'processing-ocr', {
                prompt: 'Extract all readable text from this page image. Return only the text content, preserving paragraph structure. Do not add any commentary.',
                images: [{ mediaType: 'image/png', data: imageBuffer.toString('base64') }],
                maxTokens: 4096,
                timeoutMs: 90_000,
              });
              if (result.text.trim()) {
                ocrText += (ocrText ? '\n\n' : '') + result.text;
              }
            } catch (err: any) {
              if (err?.code === 'AI_KEY_REQUIRED' || err?.code === 'AI_KEY_NO_VISION' || err?.code === 'AI_KEY_REJECTED') {
                await processingLogRepository.append(
                  jobId, 'ocr',
                  `Skipping OCR: ${err.message} Then use Retry to OCR the ${emptySections.length - i} remaining sections.`,
                  'warn',
                );
                ocrBlocked = true;
                break;
              }
              await processingLogRepository.append(
                jobId, 'ocr',
                `Warning: OCR failed for page ${page}: ${err.message}`,
                'warn',
              );
            }
          }

          if (ocrText.trim()) {
            await sectionRepository.update(section.id, { extractedText: ocrText.trim() });
          }

          const progress = Math.round(80 + ((i + 1) / emptySections.length) * 10);
          await advance(jobId, progress, 'ocr');
        }

        await processingLogRepository.append(jobId, 'ocr', `OCR completed for ${emptySections.length} sections`);
      } else {
        await processingLogRepository.append(jobId, 'ocr', 'No sections need OCR — all have text');
      }

      await advance(jobId, 90, 'ocr');
      } // end mode !== 'toc-only' for OCR

      // ── Stage 7: Generate cover (90-95%) ──────────────────────────
      await advance(jobId, 90, 'cover');
      await processingLogRepository.append(jobId, 'cover', 'Checking cover image...');

      const catalog = await bookRepository.findCatalogByHash(fileHash);
      if (catalog && !catalog.coverUrl) {
        try {
          const coverBuffer = await pdfService.renderPageToImage(pdfBuffer, 1, 2.0);
          const coverBase64 = `data:image/png;base64,${coverBuffer.toString('base64')}`;

          await bookRepository.updateCatalog(catalog.id, { coverUrl: coverBase64 });
          await processingLogRepository.append(jobId, 'cover', 'Cover generated from page 1');
        } catch (err: any) {
          await processingLogRepository.append(
            jobId, 'cover',
            `Warning: cover generation failed: ${err.message}`,
            'warn',
          );
        }
      } else {
        await processingLogRepository.append(jobId, 'cover', 'Cover already exists — skipping');
      }

      await advance(jobId, 95, 'cover');

      // ── Stage 8: Finalize (95-100%) ───────────────────────────────
      await advance(jobId, 95, 'finalize');
      await processingLogRepository.append(jobId, 'finalize', 'Finalizing processing...');

      // completeJob is the atomic gate here: it only lands while the job is
      // still active, so a cancel arriving after the checkpoint above still
      // wins and the book is never marked complete for a job that didn't
      // complete. Hence it runs BEFORE the book's status write.
      if (!(await processingLogRepository.completeJob(jobId))) {
        throw new JobCancelledError(jobId);
      }
      await bookRepository.update(bookId, { processingStatus: 'complete', structureSource: 'ai' });
      await processingLogRepository.append(jobId, 'finalize', 'Processing complete!');

      await doc.destroy().catch(() => {});
    } catch (error: any) {
      await openDoc?.destroy().catch(() => {});
      if (error instanceof JobCancelledError) {
        // cancelJob already wrote 'Cancelled by user' on the job and set the book
        // to 'error'. Running the failure tail here would overwrite that outcome
        // and refund a cancel, which the cancelJob policy explicitly rejects.
        await logCancelledExit(jobId, 'PDF pipeline');
        return;
      }
      const errorMessage = error.message ?? 'Unknown error';
      await processingLogRepository.append(jobId, 'error', `Pipeline failed: ${errorMessage}`, 'error');
      if (!(await processingLogRepository.failJob(jobId, errorMessage))) {
        // A cancel or a retry claim beat us to this job's terminal status, so it
        // owns the book state and the refund decision. Stop here rather than
        // double-refunding (refundFailedJob is not idempotent).
        await logCancelledExit(jobId, 'PDF pipeline');
        return;
      }
      await markBookErrored(bookId, jobId);
      // The customer paid for processing that never finished — give the money
      // back here, at the point of failure. The catch above deliberately does
      // not rethrow (see the file header), so the worker's outer net in
      // process-pdf.ts never sees a stage failure and cannot do it (KAN-303).
      // Runs last: it never throws, so the 'error' state above is already safe.
      await refundAndLog(jobId);
    }
}

// ─── EPUB pipeline ─────────────────────────────────────────────────────────
/**
 * EPUB processing pipeline — much simpler than PDF. No Mathpix, no OCR, no
 * pdfjs. Stages: download, parse (unzip + OPF + chapters), structure (one
 * chapter per EPUB chapter, one section per chapter), cover, finalize.
 */
async function orchestrateEpubPipeline(jobId: string, fileHash: string, bookId: string): Promise<void> {
  try {
    // ── Stage 1: Download (0-10%) ────────────────────────────────
    await advance(jobId, 0, 'download');
    await processingLogRepository.append(jobId, 'download', 'Downloading EPUB from storage...');

    const [file] = await db.select().from(pdfFiles).where(eq(pdfFiles.fileHash, fileHash)).limit(1);
    if (!file) throw new Error('EPUB file not found in storage');

    const epubBuffer = await storageService.downloadPdf(file.r2Key);
    await advance(jobId, 10, 'download');
    await processingLogRepository.append(jobId, 'download', `EPUB downloaded (${(epubBuffer.length / 1024).toFixed(0)} KB)`);

    // ── Stage 2: Parse (10-40%) ──────────────────────────────────
    await advance(jobId, 10, 'parse');
    await processingLogRepository.append(jobId, 'parse', 'Parsing EPUB structure...');

    const book = parseEpub(epubBuffer);
    if (book.chapters.length === 0) {
      throw new Error('EPUB contains no readable chapters');
    }
    await processingLogRepository.append(jobId, 'parse', `Parsed ${book.chapters.length} chapter(s), title="${book.title}", author="${book.author ?? 'unknown'}"`);
    await advance(jobId, 40, 'parse');

    // ── Stage 3: Structure + text (40-85%) ───────────────────────
    await advance(jobId, 40, 'structure');
    await processingLogRepository.append(jobId, 'structure', 'Writing chapters and sections to the database...');

    // EPUBs don't have real pages. Use chapterIndex as the page number so the
    // existing page-based progress + navigation logic still works.
    let sectionOrder = 0;
    for (const ch of book.chapters) {
      // Check before inserting, not after: this loop's progress tick runs at the
      // end of the iteration, so without this a cancel would still re-create a
      // chapter/section over the tombstones cancelJob just wrote.
      await assertJobActive(jobId);
      const chapter = await chapterRepository.create({
        bookId,
        title: ch.title,
        startPage: ch.chapterIndex,
        endPage: ch.chapterIndex,
        sortOrder: ch.chapterIndex - 1,
      });
      await sectionRepository.create({
        bookId,
        chapterId: chapter.id,
        title: ch.title,
        startPage: ch.chapterIndex,
        endPage: ch.chapterIndex,
        sectionType: 'content',
        sortOrder: ++sectionOrder,
        extractedText: ch.plainText,
      });
      const pct = 40 + Math.round((sectionOrder / book.chapters.length) * 45);
      await advance(jobId, pct, 'structure');
    }
    await processingLogRepository.append(jobId, 'structure', `Wrote ${book.chapters.length} section(s) with extracted text`);

    // ── Stage 4: Cover (85-95%) ──────────────────────────────────
    await advance(jobId, 85, 'cover');
    const catalog = await bookRepository.findCatalogByHash(fileHash);
    if (catalog) {
      // EPUB uploads send totalPages: 0 and rely on this backfill. The chapter
      // count is known whether or not a cover was found, so it must NOT live
      // inside the cover branch — do one patch and add the cover to it only
      // when there is a new one to store.
      const patch: Parameters<typeof bookRepository.updateCatalog>[1] = {
        totalPages: book.chapters.length,
      };
      // Backfill title/author from EPUB metadata if the user accepted the default
      if (!catalog.title || catalog.title === 'Untitled') patch.title = book.title;
      if (!catalog.author && book.author) patch.author = book.author;
      if (!catalog.coverUrl && book.coverImage) {
        const mime = book.coverMimeType || 'image/jpeg';
        patch.coverUrl = `data:${mime};base64,${book.coverImage.toString('base64')}`;
      }
      await bookRepository.updateCatalog(catalog.id, patch);

      if (patch.coverUrl) {
        await processingLogRepository.append(jobId, 'cover', 'Cover extracted from EPUB metadata');
      } else if (!catalog.coverUrl) {
        await processingLogRepository.append(jobId, 'cover', 'EPUB has no cover image — skipping', 'warn');
      } else {
        await processingLogRepository.append(jobId, 'cover', 'Cover already exists — skipping');
      }
    } else {
      await processingLogRepository.append(jobId, 'cover', 'No catalog entry for this file — skipping cover and page count', 'warn');
    }
    await advance(jobId, 95, 'cover');

    // ── Stage 5: Finalize (95-100%) ──────────────────────────────
    await advance(jobId, 95, 'finalize');
    // Same atomic gate as the PDF pipeline — completeJob before the book write.
    if (!(await processingLogRepository.completeJob(jobId))) {
      throw new JobCancelledError(jobId);
    }
    await bookRepository.update(bookId, { processingStatus: 'complete', structureSource: 'epub' });
    await processingLogRepository.append(jobId, 'finalize', 'EPUB processing complete');
  } catch (error: any) {
    if (error instanceof JobCancelledError) {
      // Quiet exit — cancelJob owns this job's outcome (see the PDF pipeline).
      await logCancelledExit(jobId, 'EPUB pipeline');
      return;
    }
    const errorMessage = error.message ?? 'Unknown error';
    await processingLogRepository.append(jobId, 'error', `EPUB pipeline failed: ${errorMessage}`, 'error');
    if (!(await processingLogRepository.failJob(jobId, errorMessage))) {
      await logCancelledExit(jobId, 'EPUB pipeline');
      return;
    }
    await markBookErrored(bookId, jobId);
    // Same contract as the PDF pipeline above — refund at the point of failure
    // because this catch does not rethrow either (KAN-303).
    await refundAndLog(jobId);
  }
}

// ─── Helper: Build structure from PDF outline/TOC ───────────────────────────
// Ported from frontend's buildStructureFromOutline + walkOutlineTree + flattenOutline
// This is the battle-tested logic that handles:
// - Chapter vs section detection based on nesting
// - Introduction injection when parent starts before first child
// - Prefix notation for deep nesting ("Part 1 > Chapter 1")
// - Mixed leaf/nested children
// - Page range computation using flattened leaf list

interface ChapterSections {
  chapterTitle: string;
  sections: { title: string; pageNumber: number | null }[];
}

function walkOutlineTree(
  items: OutlineItem[],
  parentPrefix: string,
  result: ChapterSections[],
): void {
  for (const item of items) {
    const children = item.children || [];
    if (children.length === 0) {
      // Leaf node → standalone chapter with one section
      result.push({
        chapterTitle: item.title,
        sections: [{ title: item.title, pageNumber: item.pageNumber }],
      });
    } else if (children.every(c => !c.children || c.children.length === 0)) {
      // All children are leaves → this is a chapter, children are sections
      const title = parentPrefix ? `${parentPrefix} > ${item.title}` : item.title;
      const sections: { title: string; pageNumber: number | null }[] = [];

      // Inject "Introduction" section if parent starts before first child
      const firstChildPage = children[0]?.pageNumber ?? null;
      if (
        item.pageNumber != null &&
        firstChildPage != null &&
        item.pageNumber < firstChildPage
      ) {
        sections.push({
          title: `${item.title} — Introduction`,
          pageNumber: item.pageNumber,
        });
      }

      for (const c of children) {
        sections.push({ title: c.title, pageNumber: c.pageNumber });
      }

      result.push({ chapterTitle: title, sections });
    } else {
      // Has nested children → grouping level, recurse
      const prefix = parentPrefix ? `${parentPrefix} > ${item.title}` : item.title;

      // Inject "Introduction" if parent starts before first child
      const firstPage = children.reduce((min: number | null, c) => {
        if (c.pageNumber == null) return min;
        if (min == null) return c.pageNumber;
        return c.pageNumber < min ? c.pageNumber : min;
      }, null as number | null);

      let pending: { title: string; pageNumber: number | null }[] = [];
      if (
        item.pageNumber != null &&
        firstPage != null &&
        item.pageNumber < firstPage
      ) {
        pending.push({
          title: `${item.title} — Introduction`,
          pageNumber: item.pageNumber,
        });
      }

      // Walk children in outline order (KAN-384): consecutive direct leaves
      // share a chapter, and each nested child recurses in place, so the flat
      // leaf list — and every page range computed from it — stays in document
      // order. A trailing leaf run (e.g. "Summary") becomes its own chapter.
      const flush = () => {
        if (pending.length > 0) {
          result.push({ chapterTitle: prefix, sections: pending });
          pending = [];
        }
      };
      for (const c of children) {
        if (c.children && c.children.length > 0) {
          flush();
          walkOutlineTree([c], prefix, result);
        } else {
          pending.push({ title: c.title, pageNumber: c.pageNumber });
        }
      }
      flush();
    }
  }
}

/** Where the Mathpix stage's 75-80% band starts. */
const MATHPIX_START_PROGRESS = 75;

/**
 * Text extraction's progress after `done` of `total` sections: 20% climbing to
 * the Mathpix start. It used to climb to 80, so a full-mode run read
 * 80 -> 75 -> 80 when Mathpix began and looked like it had restarted (KAN-442).
 */
export function textExtractionProgress(done: number, total: number): number {
  return Math.round(20 + (done / total) * (MATHPIX_START_PROGRESS - 20));
}

/**
 * Turn Mathpix's per-page markdown into per-section richContent.
 *
 * A section only gets richContent when EVERY page of its startPage..endPage
 * range has markdown. The reader prefers richContent over extractedText, so a
 * partly covered section (a neighbour flagged for Mathpix shares its first
 * page, or one of its pages failed in Mathpix) would otherwise show only those
 * pages and silently lose the rest. Those sections keep richContent null and
 * fall back to the full extractedText (KAN-413). A page mapped to '' counts as
 * covered: Mathpix saw it and there was nothing on it.
 */
export function mapPageMarkdownToSections(
  sections: { id: string; startPage: number | null; endPage: number | null }[],
  pageMarkdown: Map<number, string>,
): { updates: { sectionId: string; richContent: string }[]; partialCount: number } {
  const updates: { sectionId: string; richContent: string }[] = [];
  let partialCount = 0;
  for (const section of sections) {
    const startPage = section.startPage ?? 1;
    const endPage = section.endPage ?? startPage;

    const sectionMd: string[] = [];
    let missing = 0;
    for (let page = startPage; page <= endPage; page++) {
      const md = pageMarkdown.get(page);
      if (md === undefined) missing++;
      else if (md) sectionMd.push(md);
    }

    if (sectionMd.length === 0) continue;
    if (missing > 0) {
      partialCount++;
      continue;
    }
    updates.push({ sectionId: section.id, richContent: sectionMd.join('\n\n') });
  }
  return { updates, partialCount };
}

export async function buildStructureFromOutline(
  jobId: string,
  bookId: string,
  pdfBuffer: Buffer,
  outline: OutlineItem[],
  totalPages: number,
): Promise<void> {
  // Walk tree to get chapter/section pairs (mirrors frontend exactly)
  const result: ChapterSections[] = [];
  walkOutlineTree(outline, '', result);

  // Build flat ordered list of ALL leaf sections for page range computation
  const allLeaves: { title: string; pageNumber: number | null; chapterIdx: number; sectionIdx: number }[] = [];
  result.forEach((ch, ci) => {
    ch.sections.forEach((s, si) => {
      allLeaves.push({ title: s.title, pageNumber: s.pageNumber, chapterIdx: ci, sectionIdx: si });
    });
  });

  let chapterOrder = 0;
  let sectionOrder = 0;

  for (let ci = 0; ci < result.length; ci++) {
    const ch = result[ci];

    // Compute chapter page range from its sections
    const chapterSections = allLeaves.filter(l => l.chapterIdx === ci);
    const firstPage = chapterSections[0]?.pageNumber ?? 1;

    // Find next section AFTER this chapter to determine endPage
    const lastSectionGlobalIdx = allLeaves.findIndex(
      l => l.chapterIdx === ci && l.sectionIdx === ch.sections.length - 1
    );
    const nextLeaf = allLeaves[lastSectionGlobalIdx + 1];
    const endPage = nextLeaf?.pageNumber != null
      ? nextLeaf.pageNumber - 1
      : totalPages;

    const chapter = await chapterRepository.create({
      bookId,
      title: ch.chapterTitle,
      startPage: firstPage,
      endPage: Math.max(firstPage, endPage),
      sortOrder: ++chapterOrder,
    });

    await processingLogRepository.append(
      jobId, 'structure',
      `Chapter: "${ch.chapterTitle}" (pages ${firstPage}-${Math.max(firstPage, endPage)}, ${ch.sections.length} sections)`,
    );

    // Create sections with computed page ranges
    for (let si = 0; si < ch.sections.length; si++) {
      const sec = ch.sections[si];
      const startPage = sec.pageNumber ?? firstPage;

      // Next section's page determines this section's end
      const nextSec = ch.sections[si + 1];
      let secEndPage: number;
      if (nextSec?.pageNumber != null) {
        secEndPage = nextSec.pageNumber - 1;
      } else if (si === ch.sections.length - 1) {
        // Last section in chapter — find next chapter's start
        const nextChSections = result[ci + 1]?.sections;
        if (nextChSections?.[0]?.pageNumber != null) {
          secEndPage = nextChSections[0].pageNumber - 1;
        } else {
          secEndPage = Math.max(firstPage, endPage);
        }
      } else {
        secEndPage = Math.max(firstPage, endPage);
      }
      secEndPage = Math.max(startPage, secEndPage);

      await sectionRepository.create({
        bookId,
        chapterId: chapter.id,
        title: sec.title,
        startPage,
        endPage: secEndPage,
        sectionType: 'content',
        sortOrder: ++sectionOrder,
      });
    }
  }

  await processingLogRepository.append(
    jobId, 'structure',
    `Created ${result.length} chapters with ${allLeaves.length} sections from TOC`,
  );
}

// ─── Helper: Build batch structure when no TOC is available ─────────────────

// Smart batch sizing based on total page count
function getBatchSize(totalPages: number): number {
  if (totalPages <= 20) return totalPages; // 1 chapter total
  if (totalPages <= 100) return 10;
  if (totalPages <= 500) return 20;
  return 30;
}

async function buildBatchStructure(
  jobId: string,
  bookId: string,
  totalPages: number,
): Promise<void> {
  const batchSize = getBatchSize(totalPages);
  const numBatches = Math.ceil(totalPages / batchSize);
  let sectionOrder = 0;

  for (let i = 0; i < numBatches; i++) {
    const batchStart = i * batchSize + 1;
    const batchEnd = Math.min((i + 1) * batchSize, totalPages);

    const chapter = await chapterRepository.create({
      bookId,
      title: `Pages ${batchStart}-${batchEnd}`,
      startPage: batchStart,
      endPage: batchEnd,
      sortOrder: i,
    });

    // One section per page (matches frontend's buildNibChapters)
    for (let page = batchStart; page <= batchEnd; page++) {
      await sectionRepository.create({
        bookId,
        chapterId: chapter.id,
        title: `Page ${page}`,
        startPage: page,
        endPage: page,
        sectionType: 'content',
        sortOrder: ++sectionOrder,
      });
    }
  }

  await processingLogRepository.append(
    jobId, 'structure',
    `Created ${numBatches} batch chapters with ${totalPages} per-page sections`,
  );
}
