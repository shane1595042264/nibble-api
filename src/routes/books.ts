import { Hono } from 'hono';
import { z } from 'zod';
import { bookService } from '../services/book.service.js';
import { AppError } from '../lib/errors.js';
import { config } from '../lib/config.js';
import { assertUuidPathParam } from '../lib/query-guards.js';
import { parseTocSuggestions, detectTocPageOffset } from '../lib/toc-suggestions.js';

export const bookRoutes = new Hono();

// ─── Helpers ──────────────────────────────────────────────────────

/** Strip characters unsafe for Content-Disposition filenames and limit length */
function sanitizeFilename(name: string, maxLength = 100): string {
  const cleaned = name
    .replace(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g, '\uFFFD') // lone surrogates break encodeURIComponent
    .replace(/["\\\r\n\x00-\x1f\x7f]/g, '') // remove quotes, backslashes, control chars
    .replace(/[/:*?<>|]/g, '_');             // replace filesystem-unsafe chars
  // Truncate by code point so a surrogate pair is never split in half.
  return Array.from(cleaned).slice(0, maxLength).join('').trim() || 'download';
}

/**
 * RFC 6266 Content-Disposition. Header values must be ByteStrings, so a raw
 * em dash, curly quote or CJK title made Headers.set throw and the download
 * 500 (KAN-391). filename= is an ASCII-only fallback; filename*= carries the
 * real title as percent-encoded UTF-8.
 */
export function contentDisposition(title: string, ext: string): string {
  const name = `${sanitizeFilename(title)}.${ext}`;
  const asciiName = name.replace(/[^\x20-\x7e]/g, '_');
  // encodeURIComponent leaves ' ( ) * alone, but RFC 5987 attr-char excludes them.
  const encodedName = encodeURIComponent(name).replace(
    /['()*]/g,
    (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`,
  );
  return `attachment; filename="${asciiName}"; filename*=UTF-8''${encodedName}`;
}

// ─── Field limits ──────────────────────────────────────────────────

// Exported so POST /sync can bound the same columns with the same numbers
// instead of duplicating literals that would silently drift apart.
// Precedent: SECTION_TITLE_MAX & co. in sections.ts, imported by sync.ts.
export const BOOK_CUSTOM_TITLE_MAX = 500;
export const BOOK_COVER_URL_MAX = 2048;
export const BOOK_AUTHOR_MAX = 500;

/**
 * POST /upload's title/author come from the file's own metadata, not from
 * anything the user typed, so an over-long value is cut rather than 400ing the
 * whole upload (KAN-398). Truncates by code point so a surrogate pair survives.
 */
export function clampUploadField(value: string, max: number): string {
  const chars = Array.from(value.trim());
  return chars.length <= max ? chars.join('') : chars.slice(0, max).join('').trimEnd();
}

// ─── Zod schemas ───────────────────────────────────────────────────

// processingStatus and structureSource are backend-managed (processing worker writes)
// and intentionally omitted here. .strict() makes clients get a 400 when they send
// any unlisted field rather than having it silently stripped.
export const updateBookSchema = z.object({
  customTitle: z.string().max(BOOK_CUSTOM_TITLE_MAX).optional(),
  coverUrl: z.string().url().max(BOOK_COVER_URL_MAX).optional(),
  lastReadAt: z.string().datetime().optional(),
  lastAccessedSectionId: z.string().uuid().optional(),
  lastAccessedScrollProgress: z.number().min(0).max(1).optional(),
  lastAccessedWordIndex: z.coerce.number().int().optional(),
}).strict();

// ─── Routes ────────────────────────────────────────────────────────

// No POST /match or POST / (create from catalogId). Neither had a client caller,
// and together they let any user find another user's upload by title, shelve it
// and download it, bypassing the admin-only Marketplace (KAN-390). Books are
// created by POST /upload (needs the file bytes) or admin add-to-shelf.

// POST /upload — upload a PDF or EPUB
bookRoutes.post('/upload', async (c) => {
  // formData() throws a TypeError for a body that isn't multipart/form-data
  // (or urlencoded), which the error handler would log as a 500 (KAN-438).
  let formData: FormData;
  try {
    formData = await c.req.formData();
  } catch {
    throw new AppError('VALIDATION_ERROR', 'Expected a multipart/form-data upload', 400);
  }
  const file = formData.get('file');
  if (!file || typeof file === 'string') {
    throw new AppError('VALIDATION_ERROR', 'No file provided', 400);
  }

  // uploadBodyLimit (index.ts) already capped the request body; this checks the
  // file part itself, which the multipart overhead allowance could let run over.
  const maxBytes = config.MAX_UPLOAD_SIZE_MB * 1024 * 1024;
  if (file.size > maxBytes) {
    return c.json({ error: `File size exceeds the ${config.MAX_UPLOAD_SIZE_MB}MB limit` }, 413);
  }

  const buffer = Buffer.from(await file.arrayBuffer());

  // Detect format from magic bytes so the client can't lie with a misleading MIME.
  // PDF: %PDF (0x25 0x50 0x44 0x46). EPUB: ZIP PK\x03\x04 (0x50 0x4B 0x03 0x04).
  const isPdf = buffer.length >= 4 && buffer[0] === 0x25 && buffer[1] === 0x50 && buffer[2] === 0x44 && buffer[3] === 0x46;
  const isZip = buffer.length >= 4 && buffer[0] === 0x50 && buffer[1] === 0x4b && buffer[2] === 0x03 && buffer[3] === 0x04;
  // Extra EPUB sanity: .epub extension OR declared epub MIME (ZIP alone isn't proof)
  const claimsEpub = file.type === 'application/epub+zip' || /\.epub$/i.test(file.name);
  const isEpub = isZip && claimsEpub;

  if (!isPdf && !isEpub) {
    return c.json({ error: 'Only PDF and EPUB files are allowed' }, 400);
  }
  const format: 'pdf' | 'epub' = isPdf ? 'pdf' : 'epub';

  const { sha256 } = await import('../lib/hash.js');
  const fileHash = sha256(buffer);

  const defaultTitle = file.name.replace(/\.(pdf|epub)$/i, '');
  const rawTitle = (formData.get('title') as string) || defaultTitle;
  const rawAuthor = formData.get('author') as string | undefined;
  const rawTotalPages = (formData.get('totalPages') as string) || '0';
  const rawMode = (formData.get('mode') as string) || 'full';

  const uploadFields = z.object({
    title: z.string().transform(v => clampUploadField(v, BOOK_CUSTOM_TITLE_MAX)),
    author: z.string().transform(v => clampUploadField(v, BOOK_AUTHOR_MAX)).optional(),
    totalPages: z.coerce.number().int().min(0).max(10000),
    mode: z.enum(['full', 'toc-only']),
  }).safeParse({ title: rawTitle, author: rawAuthor || undefined, totalPages: rawTotalPages, mode: rawMode });

  if (!uploadFields.success) {
    return c.json({ error: `Validation error: ${uploadFields.error.issues.map(i => i.message).join(', ')}` }, 400);
  }

  let { title, author } = uploadFields.data;
  const { totalPages, mode } = uploadFields.data;

  // An EPUB names itself. The client only knows the file name, so unless it sent
  // a title of its own, the book's dc:title/dc:creator name the catalog row
  // instead of a stem like "OceanofPDF.com_Dune_-_v2" (KAN-437).
  let titleFromFile = false;
  if (format === 'epub') {
    const { readEpubMetadata } = await import('../services/epub.service.js');
    const meta = readEpubMetadata(buffer);
    const sentTitle = ((formData.get('title') as string) || '').trim();
    if (meta.title && (!sentTitle || sentTitle === defaultTitle.trim())) {
      title = clampUploadField(meta.title, BOOK_CUSTOM_TITLE_MAX);
      titleFromFile = true;
    }
    if (!author && meta.author) author = clampUploadField(meta.author, BOOK_AUTHOR_MAX);
  }

  const user = c.get('user');
  const result = await bookService.handleUpload(user.id, fileHash, buffer, totalPages, title, author, mode, format, titleFromFile);
  return c.json({ ...result, jobId: result.jobId });
});

bookRoutes.get('/', async (c) => {
  const user = c.get('user');
  const books = await bookService.listBooks(user.id);
  return c.json(books);
});

bookRoutes.get('/:id', async (c) => {
  const user = c.get('user');
  const id = assertUuidPathParam(c.req.param('id'), 'id');
  const book = await bookService.getBook(id, user.id);
  return c.json(book);
});

bookRoutes.put('/:id', async (c) => {
  const user = c.get('user');
  const body = await c.req.json();
  const parsed = updateBookSchema.safeParse(body);
  if (!parsed.success) {
    throw new AppError('VALIDATION_ERROR', parsed.error.message, 400);
  }
  const id = assertUuidPathParam(c.req.param('id'), 'id');
  const book = await bookService.updateBook(id, user.id, parsed.data);
  return c.json(book);
});

// GET /:id/download — download PDF from R2
bookRoutes.get('/:id/download', async (c) => {
  const user = c.get('user');
  const id = assertUuidPathParam(c.req.param('id'), 'id');
  const book = await bookService.getBook(id, user.id);

  const { bookRepository } = await import('../repositories/book.repository.js');
  const catalog = await bookRepository.findCatalogById(book.catalogId);
  if (!catalog) throw new AppError('NOT_FOUND', 'Catalog entry not found', 404);

  const { db } = await import('../db/index.js');
  const { pdfFiles } = await import('../db/schema.js');
  const { eq } = await import('drizzle-orm');
  const [pdfFile] = await db.select().from(pdfFiles).where(eq(pdfFiles.fileHash, catalog.fileHash)).limit(1);
  if (!pdfFile) throw new AppError('NOT_FOUND', 'PDF file not found', 404);

  const isEpub = catalog.format === 'epub';
  const contentType = isEpub ? 'application/epub+zip' : 'application/pdf';
  const ext = isEpub ? 'epub' : 'pdf';
  // Built before the R2 stream opens, so a throw here can't leave it open.
  const disposition = contentDisposition(catalog.title || 'book', ext);

  const { storageService } = await import('../services/storage.service.js');
  // Stream the R2 body straight through. Buffering it here cost ~2x the file
  // size in heap per request, and the largest stored book is 77 MB (KAN-329).
  const { stream, contentLength } = await storageService.openBookFileStream(pdfFile.r2Key);

  c.header('Content-Type', contentType);
  c.header('Content-Disposition', disposition);
  // Set Content-Length explicitly so streaming does not silently downgrade the
  // response to chunked encoding — clients keep seeing the same headers as before.
  if (contentLength !== undefined) c.header('Content-Length', String(contentLength));
  return c.body(stream);
});

// GET /:id/summary — get book with catalog info for sync
bookRoutes.get('/:id/summary', async (c) => {
  const user = c.get('user');
  const id = assertUuidPathParam(c.req.param('id'), 'id');
  const book = await bookService.getBook(id, user.id);
  const { bookRepository } = await import('../repositories/book.repository.js');
  const catalog = await bookRepository.findCatalogById(book.catalogId);
  return c.json({ book, catalog });
});

bookRoutes.delete('/:id', async (c) => {
  const user = c.get('user');
  const id = assertUuidPathParam(c.req.param('id'), 'id');
  const book = await bookService.deleteBook(id, user.id);
  return c.json(book);
});

// PUT /:id/metadata — update shared catalog metadata (author, description, cover, etc.)
// Only writes the catalog when the caller is its sole live holder (KAN-371).
// `title` is still accepted by the schema for backward compatibility with deployed
// clients, but the service drops it: per-user renames live in books.custom_title and
// catalog titles are admin-only (PUT /admin/catalog/:id).
// title bound matches the structureSchema chapterItem (500); description gets the
// most headroom because it can carry a paragraph or two.
export const updateMetadataSchema = z.object({
  title: z.string().min(1).max(500).optional(),
  author: z.string().max(500).optional(),
  description: z.string().max(2000).optional(),
  coverUrl: z.string().url().max(BOOK_COVER_URL_MAX).optional().nullable(),
  language: z.string().max(100).optional(),
  publisher: z.string().max(500).optional(),
  publishYear: z.number().int().optional().nullable(),
});

bookRoutes.put('/:id/metadata', async (c) => {
  const user = c.get('user');
  const body = await c.req.json();
  const parsed = updateMetadataSchema.safeParse(body);
  if (!parsed.success) {
    throw new AppError('VALIDATION_ERROR', parsed.error.message, 400);
  }
  const id = assertUuidPathParam(c.req.param('id'), 'id');
  const result = await bookService.updateBookMetadata(id, user.id, parsed.data);
  return c.json(result);
});

// ─── Smart Split: Structure endpoints ─────────────────────────────

const chapterItemSchema = z.object({
  title: z.string().max(500),
  startPage: z.number().int().positive(),
  endPage: z.number().int().positive(),
  sections: z.array(z.object({
    title: z.string().max(500),
    startPage: z.number().int().positive(),
    endPage: z.number().int().positive(),
  }).refine(s => s.startPage <= s.endPage, {
    message: 'Section startPage must be <= endPage',
  })).max(200).optional(),
}).refine(ch => ch.startPage <= ch.endPage, {
  message: 'Chapter startPage must be <= endPage',
});

const structureSchema = z.object({
  chapters: z.array(chapterItemSchema).max(500),
  // Optional optimistic-lock token. If supplied, server rejects with 409 STALE_BOOK
  // when the stored books.updatedAt no longer matches — prevents silent cross-tab overwrite.
  expectedUpdatedAt: z.string().datetime().optional(),
});

type PageRange = { title: string; startPage: number; endPage: number };

/**
 * First overlapping chapter pair the save would CREATE, or null.
 *
 * Divide Sections and Reorganize re-send every untouched chapter verbatim, and the
 * outline import stores overlapping chapters (two bookmarks on one page, whole-book
 * catch-alls, duplicated rows). Rejecting every overlap therefore failed every save on
 * those books, whichever chapter was edited (KAN-419). A pair is tolerated when both
 * ranges are already stored as distinct rows: the stored structure overlaps the same way.
 */
export function findNewChapterOverlap(
  requested: PageRange[],
  stored: Array<{ startPage: number | null; endPage: number | null }>,
): [PageRange, PageRange] | null {
  const storedCount = new Map<string, number>();
  for (const ch of stored) {
    if (ch.startPage == null || ch.endPage == null) continue;
    const key = `${ch.startPage}-${ch.endPage}`;
    storedCount.set(key, (storedCount.get(key) ?? 0) + 1);
  }
  for (let i = 0; i < requested.length; i++) {
    for (let j = i + 1; j < requested.length; j++) {
      const a = requested[i];
      const b = requested[j];
      if (a.startPage > b.endPage || b.startPage > a.endPage) continue;
      const keyA = `${a.startPage}-${a.endPage}`;
      const keyB = `${b.startPage}-${b.endPage}`;
      const alreadyStored = keyA === keyB
        ? (storedCount.get(keyA) ?? 0) >= 2
        : storedCount.has(keyA) && storedCount.has(keyB);
      if (!alreadyStored) return [a, b];
    }
  }
  return null;
}

type PagedRow = { id: string; startPage: number | null; endPage: number | null };

/** Where the book's last-accessed position lands after a structure save. Undefined = leave it. */
export function pickLastAccessed(
  oldSection: PagedRow | undefined,
  newSections: PagedRow[],
  claimedOldIds: Array<string | null>,
  book: { lastAccessedScrollProgress: number | null; lastAccessedWordIndex: number | null },
) {
  if (!oldSection || newSections.length === 0) return undefined;
  const claimed = claimedOldIds.indexOf(oldSection.id);
  if (claimed >= 0) {
    return {
      lastAccessedSectionId: newSections[claimed].id,
      lastAccessedScrollProgress: book.lastAccessedScrollProgress ?? 0,
      lastAccessedWordIndex: book.lastAccessedWordIndex,
    };
  }
  const page = oldSection.startPage;
  const target = (page == null ? undefined
    : newSections.find((s) => s.startPage != null && s.endPage != null && s.startPage <= page && page <= s.endPage)
      ?? newSections.find((s) => s.startPage != null && s.startPage > page))
    ?? newSections[newSections.length - 1];
  // The old scroll and word index described a different range. 0, not null: sync pulls
  // treat a null word index as "keep the local one".
  return { lastAccessedSectionId: target.id, lastAccessedScrollProgress: 0, lastAccessedWordIndex: 0 };
}

const suggestStructureSchema = z.object({
  tocPages: z.array(z.number().int().positive()).min(1).max(20),
});

// PUT /:id/structure — replace entire chapter/section structure
bookRoutes.put('/:id/structure', async (c) => {
  const user = c.get('user');
  const bookId = assertUuidPathParam(c.req.param('id'), 'id');
  const book = await bookService.getBook(bookId, user.id);

  const body = await c.req.json();
  const parsed = structureSchema.safeParse(body);
  if (!parsed.success) {
    throw new AppError('VALIDATION_ERROR', parsed.error.message, 400);
  }

  // Optimistic-lock check: bail BEFORE the destructive delete/insert transaction if
  // another writer has touched this book since the client loaded it. expectedUpdatedAt
  // is optional — older clients keep working (best-effort path).
  if (parsed.data.expectedUpdatedAt) {
    const expectedMs = new Date(parsed.data.expectedUpdatedAt).getTime();
    if (book.updatedAt.getTime() !== expectedMs) {
      return c.json(
        { error: 'STALE_BOOK', currentUpdatedAt: book.updatedAt.toISOString() },
        409,
      );
    }
  }

  // Validate page numbers are within the book's total page count
  const { bookRepository } = await import('../repositories/book.repository.js');
  const catalog = await bookRepository.findCatalogById(book.catalogId);
  const totalPages = catalog?.totalPages;
  if (totalPages && totalPages > 0) {
    for (const ch of parsed.data.chapters) {
      if (ch.endPage > totalPages) {
        throw new AppError('VALIDATION_ERROR', `Chapter "${ch.title}" endPage (${ch.endPage}) exceeds total pages (${totalPages})`, 400);
      }
      if (ch.startPage > totalPages) {
        throw new AppError('VALIDATION_ERROR', `Chapter "${ch.title}" startPage (${ch.startPage}) exceeds total pages (${totalPages})`, 400);
      }
      if (ch.sections) {
        for (const sec of ch.sections) {
          if (sec.endPage > totalPages) {
            throw new AppError('VALIDATION_ERROR', `Section "${sec.title}" endPage (${sec.endPage}) exceeds total pages (${totalPages})`, 400);
          }
        }
      }
    }
  }

  const { db } = await import('../db/index.js');
  const { chapters, sections } = await import('../db/schema.js');
  const { sectionRepository } = await import('../repositories/section.repository.js');
  const { chapterRepository } = await import('../repositories/chapter.repository.js');

  const overlap = findNewChapterOverlap(parsed.data.chapters, await chapterRepository.findByBookId(book.id));
  if (overlap) {
    const [a, b] = overlap;
    throw new AppError(
      'VALIDATION_ERROR',
      `Chapter "${a.title}" (pages ${a.startPage}-${a.endPage}) overlaps chapter "${b.title}" (pages ${b.startPage}-${b.endPage})`,
      400,
    );
  }

  // Save old sections for progress preservation
  const oldSections = await sectionRepository.findByBookId(book.id);

  const { newChapters, newSections, claimedOldIds } = await db.transaction(async (tx) => {
    // Soft-delete existing structure so sync ships deletedAt tombstones to other devices
    // and they don't resurrect the old layout on their next push (KAN-229).
    await sectionRepository.softDeleteByBookId(book.id, tx);
    await chapterRepository.softDeleteByBookId(book.id, tx);

    // Bulk insert chapters in input order. Postgres preserves order in INSERT ... RETURNING,
    // so insertedChapters[ci] corresponds to parsed.data.chapters[ci].
    const chapterRows = parsed.data.chapters.map((ch, ci) => ({
      bookId: book.id,
      title: ch.title,
      startPage: ch.startPage,
      endPage: ch.endPage,
      sortOrder: ci,
    }));
    const insertedChapters = chapterRows.length === 0
      ? []
      : await tx.insert(chapters).values(chapterRows).returning();

    // A new section with exactly an old section's page range keeps that row's extracted
    // text, Mathpix rich content and reading position — the re-insert would otherwise drop
    // them for every section in the book (KAN-352). Each old row is claimed at most once.
    // Split/merged ranges stay text-less: extracted_text is per section, not per page.
    const oldByRange = new Map<string, typeof oldSections>();
    for (const oldSec of oldSections) {
      if (oldSec.startPage == null || oldSec.endPage == null) continue;
      const key = `${oldSec.startPage}-${oldSec.endPage}`;
      const bucket = oldByRange.get(key);
      if (bucket) bucket.push(oldSec);
      else oldByRange.set(key, [oldSec]);
    }

    // Build all section rows with progress preservation, then bulk insert in one round-trip.
    const sectionRows: Array<typeof sections.$inferInsert> = [];
    const claimedOldIds: Array<string | null> = [];
    let sectionOrder = 0;
    for (let ci = 0; ci < parsed.data.chapters.length; ci++) {
      const ch = parsed.data.chapters[ci];
      const insertedChapter = insertedChapters[ci];
      const chapterSections = ch.sections && ch.sections.length > 0
        ? ch.sections
        : [{ title: ch.title, startPage: ch.startPage, endPage: ch.endPage }];

      for (const sec of chapterSections) {
        // Progress preservation: the new section is read when old read sections together
        // cover >50% of its pages. Summed across rows, not per row, so merging several read
        // sections into one keeps it read (KAN-362). Clamped ranges are merged first because
        // old rows can overlap each other and must not count a page twice.
        const newRange = sec.endPage - sec.startPage + 1;
        const readSpans: Array<[number, number]> = [];
        let latestReadAt: Date | null = null;
        for (const oldSec of oldSections) {
          if (!oldSec.isRead || oldSec.startPage == null || oldSec.endPage == null) continue;
          const overlapStart = Math.max(sec.startPage, oldSec.startPage);
          const overlapEnd = Math.min(sec.endPage, oldSec.endPage);
          if (overlapEnd < overlapStart) continue;
          readSpans.push([overlapStart, overlapEnd]);
          if (oldSec.readAt && (!latestReadAt || oldSec.readAt > latestReadAt)) latestReadAt = oldSec.readAt;
        }
        readSpans.sort((x, y) => x[0] - y[0]);
        let readPages = 0;
        let coveredThrough = sec.startPage - 1;
        for (const [start, end] of readSpans) {
          if (end <= coveredThrough) continue;
          readPages += end - Math.max(start, coveredThrough + 1) + 1;
          coveredThrough = end;
        }
        const isRead = readPages / newRange > 0.5;

        const match = oldByRange.get(`${sec.startPage}-${sec.endPage}`)?.shift();

        sectionRows.push({
          bookId: book.id,
          chapterId: insertedChapter.id,
          title: sec.title,
          startPage: sec.startPage,
          endPage: sec.endPage,
          sectionType: 'content',
          sortOrder: ++sectionOrder,
          isRead,
          readAt: isRead ? (match?.readAt ?? latestReadAt ?? new Date()) : null,
          extractedText: match?.extractedText ?? null,
          richContent: match?.richContent ?? null,
          scrollProgress: match?.scrollProgress ?? 0,
          lastPageViewed: match?.lastPageViewed ?? null,
        });
        claimedOldIds.push(match?.id ?? null);
      }
    }

    const insertedSections = sectionRows.length === 0
      ? []
      : await tx.insert(sections).values(sectionRows).returning();

    return { newChapters: insertedChapters, newSections: insertedSections, claimedOldIds };
  });

  // Every section got a new id, so books.last_accessed_section_id would point at a
  // tombstone and Continue Reading would lose its place (KAN-435). Follow the old row
  // to the new row that claimed it by exact range, keeping scroll and word position.
  // Otherwise land on the new section holding the old start page, from its top.
  const lastAccess = pickLastAccessed(
    oldSections.find((s) => s.id === book.lastAccessedSectionId),
    newSections,
    claimedOldIds,
    book,
  );

  // Update book structure source. This UPDATE re-stamps books.updatedAt via $onUpdate,
  // so the token the client just spent is already dead — return the new one so the next
  // save (and the optimistic-lock check above) can succeed without waiting for a sync.
  const updatedBook = await bookRepository.update(book.id, { structureSource: 'manual', ...lastAccess });

  return c.json({
    chapters: newChapters,
    sections: newSections,
    updatedAt: (updatedBook?.updatedAt ?? book.updatedAt).toISOString(),
    ...(lastAccess ?? {}),
  });
});

// POST /:id/suggest-structure — use Claude Vision to parse TOC pages
bookRoutes.post('/:id/suggest-structure', async (c) => {
  const user = c.get('user');
  const bookId = assertUuidPathParam(c.req.param('id'), 'id');
  const book = await bookService.getBook(bookId, user.id);

  const body = await c.req.json();
  const parsed = suggestStructureSchema.safeParse(body);
  if (!parsed.success) {
    throw new AppError('VALIDATION_ERROR', parsed.error.message, 400);
  }

  const { bookRepository } = await import('../repositories/book.repository.js');
  const catalog = await bookRepository.findCatalogById(book.catalogId);
  if (!catalog) throw new AppError('NOT_FOUND', 'Catalog entry not found', 404);

  const { db } = await import('../db/index.js');
  const { pdfFiles } = await import('../db/schema.js');
  const { eq } = await import('drizzle-orm');
  const [pdfFile] = await db.select().from(pdfFiles).where(eq(pdfFiles.fileHash, catalog.fileHash)).limit(1);
  if (!pdfFile) throw new AppError('NOT_FOUND', 'PDF file not found', 404);

  const { storageService } = await import('../services/storage.service.js');
  const pdfBuffer = await storageService.downloadPdf(pdfFile.r2Key);

  const { pdfService } = await import('../services/pdf.service.js');
  const doc = await pdfService.loadDocument(pdfBuffer);

  try {
    // Try rendering TOC pages as images; fall back to text extraction
    let useImages = true;
    const tocContent: Array<{ type: 'image'; data: string; mediaType: string } | { type: 'text'; text: string }> = [];

    for (const pageNum of parsed.data.tocPages) {
      try {
        const imageBuffer = await pdfService.renderPageToImageFromDoc(doc, pageNum, 2.0);
        tocContent.push({
          type: 'image',
          data: imageBuffer.toString('base64'),
          mediaType: 'image/png',
        });
      } catch {
        // Page render failed or came back blank — fall back to text for all pages
        useImages = false;
        break;
      }
    }

    // If image rendering failed, extract text instead
    if (!useImages) {
      tocContent.length = 0;
      for (const pageNum of parsed.data.tocPages) {
        const text = await pdfService.extractPageTextFromDoc(doc, pageNum);
        tocContent.push({ type: 'text', text: `--- Page ${pageNum} ---\n${text}` });
      }
    }

    // Build Claude prompt
    const systemPrompt = `You are an expert at parsing book tables of contents. Extract the chapter/section structure from the provided TOC page(s).

Return a JSON object with this exact format:
{
  "chapters": [
    {
      "title": "Chapter Title",
      "startPage": 1,
      "endPage": 15,
      "sections": [
        { "title": "Section Title", "startPage": 1, "endPage": 5 }
      ]
    }
  ]
}

Rules:
- Use the page numbers shown in the TOC
- If a chapter has no sub-sections, omit the "sections" field
- For nested structures (Part > Chapter > Section), use ">" prefix notation for the chapter title (e.g. "Part 1 > Chapter 1")
- Ensure endPage of one chapter/section is one less than startPage of the next
- Return ONLY valid JSON, no markdown fences or commentary`;

    // 2-shot examples, then the TOC itself: page images go along as images,
    // and the text fallback is inlined into the prompt.
    const textPages = tocContent.filter((i): i is { type: 'text'; text: string } => i.type === 'text').map((i) => i.text);
    const images = tocContent
      .filter((i): i is { type: 'image'; data: string; mediaType: string } => i.type === 'image')
      .map((i) => ({ mediaType: i.mediaType, data: i.data }));
    const prompt = `Example 1 input: A TOC showing "Chapter 1: Intro ..... 1" and "Chapter 2: Methods ..... 15"
Example 1 output: {"chapters":[{"title":"Chapter 1: Intro","startPage":1,"endPage":14},{"title":"Chapter 2: Methods","startPage":15,"endPage":30}]}

Example 2 input: A TOC showing "Part I" with "1. Basics ... 3" and "2. Advanced ... 20" under it
Example 2 output: {"chapters":[{"title":"Part I > 1. Basics","startPage":3,"endPage":19},{"title":"Part I > 2. Advanced","startPage":20,"endPage":40}]}

Now parse the following TOC${images.length > 0 ? ' (the page images are attached in order)' : ''}:${textPages.length > 0 ? `\n\n${textPages.join('\n\n')}` : ''}`;

    // Runs on the reader's own key (bring your own key, 2026-11-17); a reader
    // without one gets AI_KEY_REQUIRED (409) from runAi.
    // tocPages accepts up to 20 pages (suggestStructureSchema), and a dense nested
    // TOC blows well past 4096 output tokens. Raising the cap alone would only trade
    // a truncation for a timeout, hence both move together.
    const { runAi } = await import('../ai/service.js');
    const result = await runAi(user.id, 'toc', {
      system: systemPrompt,
      prompt,
      images,
      maxTokens: 16384,
      json: true,
      timeoutMs: 120_000,
      signal: c.req.raw.signal,
    });

    // Parse + shape-check the model's reply. Every failure in here classifies as
    // AI_ERROR/502 rather than leaking a SyntaxError (-> 400 'Invalid JSON body') or a
    // TypeError (-> 500) that blames the caller for the model's output. See KAN-313.
    const suggestions = parseTocSuggestions(result.text, result.truncated ? 'max_tokens' : null);

    // Flatten nested structure using > prefix for chapter accordion display
    const flatChapters: Array<{ title: string; startPage: number; endPage: number }> = [];
    for (const ch of suggestions.chapters) {
      if (Array.isArray(ch.sections) && ch.sections.length > 0) {
        for (const sec of ch.sections) {
          flatChapters.push({
            title: `${ch.title} > ${sec.title}`,
            startPage: sec.startPage,
            endPage: sec.endPage,
          });
        }
      } else {
        flatChapters.push({
          title: ch.title,
          startPage: ch.startPage,
          endPage: ch.endPage,
        });
      }
    }

    // The suggestions stay in printed page numbers; the client shifts them by
    // pageOffset (and lets the reader correct it) before placing dividers. KAN-410.
    const pageLabels: string[] | null = await doc.getPageLabels().catch(() => null);
    const { pageOffset, pageOffsetSource } = await detectTocPageOffset({
      chapters: suggestions.chapters,
      pageLabels,
      numPages: doc.numPages,
      firstSearchPage: Math.max(...parsed.data.tocPages) + 1,
      getPageText: (pageNum) => pdfService.extractPageTextFromDoc(doc, pageNum),
    });

    return c.json({ suggestions, flatChapters, pageOffset, pageOffsetSource });
  } finally {
    await doc.destroy().catch(() => {});
  }
});
