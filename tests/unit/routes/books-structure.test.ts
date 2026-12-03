import { describe, it, expect, beforeEach, vi } from 'vitest';
import { Hono } from 'hono';

// PUT /books/:id/structure soft-deletes every section and re-inserts the new layout.
// Sections whose page range survives must keep their text, Mathpix content and
// reading position instead of coming back blank (KAN-352).
const bookService = vi.hoisted(() => ({ getBook: vi.fn() }));
vi.mock('../../../src/services/book.service.js', () => ({ bookService }));

const bookRepo = vi.hoisted(() => ({ findCatalogById: vi.fn(), update: vi.fn() }));
vi.mock('../../../src/repositories/book.repository.js', () => ({ bookRepository: bookRepo }));

const sectionRepo = vi.hoisted(() => ({ findByBookId: vi.fn(), softDeleteByBookId: vi.fn() }));
vi.mock('../../../src/repositories/section.repository.js', () => ({ sectionRepository: sectionRepo }));

const chapterRepo = vi.hoisted(() => ({ findByBookId: vi.fn(), softDeleteByBookId: vi.fn() }));
vi.mock('../../../src/repositories/chapter.repository.js', () => ({ chapterRepository: chapterRepo }));

// Records every bulk insert and echoes the rows back with generated ids.
const inserts = vi.hoisted(() => [] as Array<{ table: unknown; rows: Array<Record<string, unknown>> }>);
vi.mock('../../../src/db/index.js', () => {
  let n = 0;
  const tx = {
    insert: (table: unknown) => ({
      values: (rows: Array<Record<string, unknown>>) => {
        inserts.push({ table, rows });
        return { returning: async () => rows.map((r) => ({ id: `new-${++n}`, ...r })) };
      },
    }),
  };
  return { db: { transaction: async (fn: (t: typeof tx) => unknown) => fn(tx) } };
});

const { bookRoutes } = await import('../../../src/routes/books.js');
const { errorHandler } = await import('../../../src/middleware/error-handler.js');
const { sections } = await import('../../../src/db/schema.js');

const USER_ID = '11111111-1111-4111-8111-111111111111';
const BOOK_ID = '33333333-3333-4333-8333-333333333333';
const READ_AT = new Date('2026-01-02T03:04:05Z');

function makeApp() {
  const app = new Hono();
  app.onError(errorHandler);
  app.use('/books/*', async (c, next) => {
    c.set('user', { id: USER_ID });
    await next();
  });
  app.route('/books', bookRoutes);
  return app;
}

const putStructure = (chapters: unknown) =>
  makeApp().request(`/books/${BOOK_ID}/structure`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ chapters }),
  });

const insertedSections = () => inserts.find((i) => i.table === sections)?.rows ?? [];

const oldSection = (id: string, startPage: number, endPage: number, extra: Record<string, unknown> = {}) => ({
  id,
  bookId: BOOK_ID,
  startPage,
  endPage,
  isRead: false,
  readAt: null,
  extractedText: `text ${id}`,
  richContent: `# rich ${id}`,
  scrollProgress: 0.4,
  lastPageViewed: endPage,
  ...extra,
});

describe('PUT /books/:id/structure', () => {
  beforeEach(() => {
    inserts.length = 0;
    vi.clearAllMocks();
    bookService.getBook.mockResolvedValue({ id: BOOK_ID, catalogId: 'cat', updatedAt: new Date() });
    bookRepo.findCatalogById.mockResolvedValue({ totalPages: 30 });
    bookRepo.update.mockResolvedValue({ updatedAt: new Date() });
    chapterRepo.findByBookId.mockResolvedValue([]);
    sectionRepo.findByBookId.mockResolvedValue([
      oldSection('a', 1, 10, { isRead: true, readAt: READ_AT }),
      oldSection('b', 11, 20),
      oldSection('c', 21, 30),
    ]);
  });

  it('carries text and progress onto kept ranges and leaves split pieces text-less', async () => {
    const res = await putStructure([
      { title: 'One', startPage: 1, endPage: 10 },
      {
        title: 'Two',
        startPage: 11,
        endPage: 30,
        sections: [
          { title: 'Two', startPage: 11, endPage: 20 },
          { title: 'Three a', startPage: 21, endPage: 25 },
          { title: 'Three b', startPage: 26, endPage: 30 },
        ],
      },
    ]);
    expect(res.status).toBe(200);

    // Old rows are tombstoned before the re-insert.
    expect(sectionRepo.softDeleteByBookId).toHaveBeenCalledWith(BOOK_ID, expect.anything());

    const rows = insertedSections();
    expect(rows).toHaveLength(4);
    expect(rows[0]).toMatchObject({
      startPage: 1, endPage: 10,
      extractedText: 'text a', richContent: '# rich a',
      scrollProgress: 0.4, lastPageViewed: 10,
      isRead: true, readAt: READ_AT,
    });
    expect(rows[1]).toMatchObject({
      startPage: 11, endPage: 20,
      extractedText: 'text b', richContent: '# rich b',
      scrollProgress: 0.4, lastPageViewed: 20,
      isRead: false, readAt: null,
    });
    for (const split of rows.slice(2)) {
      expect(split).toMatchObject({
        extractedText: null, richContent: null, scrollProgress: 0, lastPageViewed: null,
      });
    }
  });

  it('hands an old row to at most one new section', async () => {
    sectionRepo.findByBookId.mockResolvedValue([oldSection('a', 1, 10)]);

    await putStructure([
      {
        title: 'One',
        startPage: 1,
        endPage: 10,
        sections: [
          { title: 'Dup 1', startPage: 1, endPage: 10 },
          { title: 'Dup 2', startPage: 1, endPage: 10 },
        ],
      },
    ]);

    const rows = insertedSections();
    expect(rows.map((r) => r.extractedText)).toEqual(['text a', null]);
  });

  // Reorganize Chapters sends chapters with no sections, so every multi-section chapter
  // is merged into one. Read coverage is summed across the old rows (KAN-362).
  describe('read state of merged sections', () => {
    const LATER = new Date('2026-03-04T05:06:07Z');
    const mergeInto = (startPage: number, endPage: number) =>
      putStructure([{ title: 'Merged', startPage, endPage }]);

    it('keeps two equal read halves read, with the latest readAt', async () => {
      sectionRepo.findByBookId.mockResolvedValue([
        oldSection('a', 1, 5, { isRead: true, readAt: READ_AT }),
        oldSection('b', 6, 10, { isRead: true, readAt: LATER }),
      ]);
      await mergeInto(1, 10);
      expect(insertedSections()[0]).toMatchObject({ isRead: true, readAt: LATER, extractedText: null });
    });

    it('keeps a chapter read when 2 of 3 equal sections are read', async () => {
      sectionRepo.findByBookId.mockResolvedValue([
        oldSection('a', 1, 3, { isRead: true, readAt: READ_AT }),
        oldSection('b', 4, 6, { isRead: true, readAt: READ_AT }),
        oldSection('c', 7, 9),
      ]);
      await mergeInto(1, 9);
      expect(insertedSections()[0]).toMatchObject({ isRead: true, readAt: READ_AT });
    });

    it('leaves a chapter unread when only 1 of 3 sections is read', async () => {
      sectionRepo.findByBookId.mockResolvedValue([
        oldSection('a', 1, 3, { isRead: true, readAt: READ_AT }),
        oldSection('b', 4, 6),
        oldSection('c', 7, 9),
      ]);
      await mergeInto(1, 9);
      expect(insertedSections()[0]).toMatchObject({ isRead: false, readAt: null });
    });

    it('does not count pages twice when old read rows overlap', async () => {
      sectionRepo.findByBookId.mockResolvedValue([
        oldSection('a', 1, 4, { isRead: true, readAt: READ_AT }),
        oldSection('b', 2, 4, { isRead: true, readAt: READ_AT }),
        oldSection('c', 3, 5, { isRead: true, readAt: READ_AT }),
        oldSection('d', 6, 10),
      ]);
      // Pages 1-5 read out of 1-10 is exactly half, so not read; summing would give 10/10.
      await mergeInto(1, 10);
      expect(insertedSections()[0]).toMatchObject({ isRead: false });
    });

    it('only counts the part of a read row inside the new range', async () => {
      sectionRepo.findByBookId.mockResolvedValue([
        oldSection('a', 1, 20, { isRead: true, readAt: READ_AT }),
        oldSection('b', 21, 30),
      ]);
      await putStructure([
        { title: 'Head', startPage: 1, endPage: 18 },
        { title: 'Tail', startPage: 19, endPage: 30 },
      ]);
      expect(insertedSections().map((r) => r.isRead)).toEqual([true, false]);
    });
  });

  // Divide Sections re-sends every other chapter verbatim, so an overlap the stored
  // structure already has must not fail a save that never touched it (KAN-419).
  describe('chapter overlaps', () => {
    const storedChapter = (startPage: number, endPage: number) => ({ id: `ch-${startPage}-${endPage}`, startPage, endPage });

    it('accepts an overlap that is already stored', async () => {
      chapterRepo.findByBookId.mockResolvedValue([storedChapter(1, 5), storedChapter(5, 5), storedChapter(6, 10)]);
      const res = await putStructure([
        { title: 'A', startPage: 1, endPage: 5 },
        { title: 'B', startPage: 5, endPage: 5 },
        {
          title: 'C', startPage: 6, endPage: 10,
          sections: [{ title: 'C1', startPage: 6, endPage: 8 }, { title: 'C2', startPage: 9, endPage: 10 }],
        },
      ]);
      expect(res.status).toBe(200);
    });

    it('accepts an already-stored duplicated chapter row', async () => {
      chapterRepo.findByBookId.mockResolvedValue([storedChapter(13, 20), storedChapter(13, 20)]);
      const res = await putStructure([
        { title: 'Preface', startPage: 13, endPage: 20 },
        { title: 'Preface', startPage: 13, endPage: 20 },
      ]);
      expect(res.status).toBe(200);
    });

    it('rejects an overlap the save creates, naming both chapters', async () => {
      chapterRepo.findByBookId.mockResolvedValue([storedChapter(1, 5), storedChapter(6, 10)]);
      const res = await putStructure([
        { title: 'A', startPage: 1, endPage: 6 },
        { title: 'C', startPage: 6, endPage: 10 },
      ]);
      expect(res.status).toBe(400);
      const body = await res.json() as { error: { code: string; message: string } };
      expect(body.error.code).toBe('VALIDATION_ERROR');
      expect(body.error.message).toBe('Chapter "A" (pages 1-6) overlaps chapter "C" (pages 6-10)');
      expect(chapterRepo.softDeleteByBookId).not.toHaveBeenCalled();
    });

    it('rejects duplicating a range that is stored only once', async () => {
      chapterRepo.findByBookId.mockResolvedValue([storedChapter(13, 20)]);
      const res = await putStructure([
        { title: 'Preface', startPage: 13, endPage: 20 },
        { title: 'Preface copy', startPage: 13, endPage: 20 },
      ]);
      expect(res.status).toBe(400);
    });

    it('rejects overlaps on a book with no stored chapters', async () => {
      const res = await putStructure([
        { title: 'A', startPage: 1, endPage: 5 },
        { title: 'B', startPage: 5, endPage: 9 },
      ]);
      expect(res.status).toBe(400);
    });
  });

  // Every section gets a new id, so the book's Continue Reading pointer has to follow
  // its section to the new row or it points at a tombstone (KAN-435).
  describe('last-accessed section', () => {
    const readingB = () => bookService.getBook.mockResolvedValue({
      id: BOOK_ID, catalogId: 'cat', updatedAt: new Date(),
      lastAccessedSectionId: 'b', lastAccessedScrollProgress: 0.6, lastAccessedWordIndex: 42,
    });
    const newIdOf = async (res: Response, startPage: number) => {
      const body = await res.json() as { sections: Array<{ id: string; startPage: number }> };
      return body.sections.find((s) => s.startPage === startPage)?.id;
    };

    it('follows a kept range to its new row and keeps scroll and word', async () => {
      readingB();
      const res = await putStructure([
        {
          title: 'One', startPage: 1, endPage: 10,
          sections: [{ title: '1a', startPage: 1, endPage: 5 }, { title: '1b', startPage: 6, endPage: 10 }],
        },
        { title: 'Two', startPage: 11, endPage: 20 },
        { title: 'Three', startPage: 21, endPage: 30 },
      ]);
      const newB = await newIdOf(res, 11);
      const update = { lastAccessedSectionId: newB, lastAccessedScrollProgress: 0.6, lastAccessedWordIndex: 42 };
      expect(bookRepo.update).toHaveBeenCalledWith(BOOK_ID, { structureSource: 'manual', ...update });
    });

    it('moves to the new section holding the old start page when the range is split', async () => {
      readingB();
      const res = await putStructure([
        { title: 'One', startPage: 1, endPage: 10 },
        {
          title: 'Two', startPage: 11, endPage: 20,
          sections: [{ title: '2a', startPage: 11, endPage: 15 }, { title: '2b', startPage: 16, endPage: 20 }],
        },
        { title: 'Three', startPage: 21, endPage: 30 },
      ]);
      const body = await res.clone().json() as Record<string, unknown>;
      const update = { lastAccessedSectionId: await newIdOf(res, 11), lastAccessedScrollProgress: 0, lastAccessedWordIndex: 0 };
      expect(bookRepo.update).toHaveBeenCalledWith(BOOK_ID, { structureSource: 'manual', ...update });
      expect(body).toMatchObject(update);
    });

    it('lands on a merged chapter that swallowed the old section', async () => {
      readingB();
      const res = await putStructure([
        { title: 'One', startPage: 1, endPage: 10 },
        { title: 'Rest', startPage: 11, endPage: 30 },
      ]);
      expect(bookRepo.update).toHaveBeenCalledWith(BOOK_ID, expect.objectContaining({
        lastAccessedSectionId: await newIdOf(res, 11), lastAccessedWordIndex: 0,
      }));
    });

    it('leaves the pointer alone when the book has none', async () => {
      await putStructure([{ title: 'All', startPage: 1, endPage: 30 }]);
      expect(bookRepo.update).toHaveBeenCalledWith(BOOK_ID, { structureSource: 'manual' });
    });
  });
});
