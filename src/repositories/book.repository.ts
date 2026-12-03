import { eq, and, isNull, gte, sql, desc, inArray, count } from 'drizzle-orm';
import { db } from '../db/index.js';
import { books, bookCatalog, chapters, sections, vocabulary } from '../db/schema.js';
import { MAX_LIST_ROWS, warnIfCapped } from '../lib/query-guards.js';

export const bookRepository = {
  // ─── User books ────────────────────────────────────────────────

  async findById(id: string) {
    const [book] = await db
      .select()
      .from(books)
      .where(and(eq(books.id, id), isNull(books.deletedAt)))
      .limit(1);
    return book ?? null;
  },

  async findByUserId(userId: string) {
    const rows = await db
      .select()
      .from(books)
      .where(and(eq(books.userId, userId), isNull(books.deletedAt)))
      .limit(MAX_LIST_ROWS);
    return warnIfCapped(rows, { entity: 'books', userId });
  },

  async findByUserIdAndCatalogId(userId: string, catalogId: string) {
    const [book] = await db
      .select()
      .from(books)
      .where(
        and(
          eq(books.userId, userId),
          eq(books.catalogId, catalogId),
          isNull(books.deletedAt),
        ),
      )
      .limit(1);
    return book ?? null;
  },

  /** Find soft-deleted book for the same user+catalog (for re-upload after delete) */
  async findDeletedByUserIdAndCatalogId(userId: string, catalogId: string) {
    const [book] = await db
      .select()
      .from(books)
      .where(
        and(
          eq(books.userId, userId),
          eq(books.catalogId, catalogId),
          sql`${books.deletedAt} IS NOT NULL`,
        ),
      )
      .limit(1);
    return book ?? null;
  },

  /**
   * Count every books row pointing at a catalog, soft-deleted ones included.
   * books.catalog_id is onDelete 'restrict', which ignores deleted_at — a
   * soft-deleted book still blocks the catalog delete (and cleanup.ts likewise
   * treats it as protecting the catalog until it is hard-deleted).
   */
  async countByCatalogId(catalogId: string) {
    const [row] = await db
      .select({ total: count() })
      .from(books)
      .where(eq(books.catalogId, catalogId));
    return row?.total ?? 0;
  },

  /**
   * Whether any OTHER user has a live (not soft-deleted) book on this catalog row.
   * book_catalog is shared by every holder, so user-scoped writes to it must check this.
   */
  async hasOtherLiveHolder(catalogId: string, userId: string) {
    const [row] = await db
      .select({ id: books.id })
      .from(books)
      .where(
        and(
          eq(books.catalogId, catalogId),
          sql`${books.userId} <> ${userId}`,
          isNull(books.deletedAt),
        ),
      )
      .limit(1);
    return !!row;
  },

  /** Restore a soft-deleted book by clearing deletedAt and resetting processing state */
  async restore(id: string, data?: Partial<{ processingStatus: string; structureSource: string }>) {
    const [restored] = await db
      .update(books)
      .set({ deletedAt: null, ...data })
      .where(eq(books.id, id))
      .returning();
    return restored ?? null;
  },

  async create(data: {
    userId: string;
    catalogId: string;
    customTitle?: string;
    coverUrl?: string;
    structureSource?: string;
    processingStatus?: string;
  }) {
    const [created] = await db.insert(books).values(data).returning();
    return created;
  },

  async update(
    id: string,
    data: Partial<{
      customTitle: string;
      coverUrl: string;
      structureSource: string;
      processingStatus: string;
      lastReadAt: Date;
      lastAccessedSectionId: string;
      lastAccessedScrollProgress: number;
      lastAccessedWordIndex: number | null;
    }>,
  ) {
    const [updated] = await db
      .update(books)
      .set(data)
      .where(eq(books.id, id))
      .returning();
    return updated ?? null;
  },

  async softDelete(id: string) {
    const [deleted] = await db
      .update(books)
      .set({ deletedAt: new Date() })
      .where(eq(books.id, id))
      .returning();
    return deleted ?? null;
  },

  /** Hard delete book + chapters + sections + vocab + processing jobs/logs. Catalog entry (marketplace) is preserved. */
  async hardDelete(id: string) {
    // Delete processing logs first (FK → processing_jobs)
    const { processingJobs, processingLogs } = await import('../db/schema.js');
    const jobs = await db.select({ id: processingJobs.id }).from(processingJobs).where(eq(processingJobs.bookId, id));
    for (const job of jobs) {
      await db.delete(processingLogs).where(eq(processingLogs.jobId, job.id));
    }
    await db.delete(processingJobs).where(eq(processingJobs.bookId, id));
    await db.delete(sections).where(eq(sections.bookId, id));
    await db.delete(chapters).where(eq(chapters.bookId, id));
    await db.delete(vocabulary).where(eq(vocabulary.bookId, id));
    await db.delete(books).where(eq(books.id, id));
  },

  // includeDeleted: see chapterRepository.findByIds.
  async findByIds(ids: string[], opts: { includeDeleted?: boolean } = {}) {
    if (ids.length === 0) return [];
    const rows = await db
      .select()
      .from(books)
      .where(opts.includeDeleted ? inArray(books.id, ids) : and(inArray(books.id, ids), isNull(books.deletedAt)))
      .limit(MAX_LIST_ROWS);
    return warnIfCapped(rows, { entity: 'books', scope: { idsRequested: ids.length } });
  },

  async findModifiedSince(userId: string, since: Date) {
    const rows = await db
      .select()
      .from(books)
      .where(and(eq(books.userId, userId), gte(books.updatedAt, since)))
      .limit(MAX_LIST_ROWS);
    return warnIfCapped(rows, { entity: 'books', userId, scope: { since: since.toISOString() } });
  },

  // ─── Book catalog ─────────────────────────────────────────────

  async findCatalogByIds(ids: string[]) {
    if (ids.length === 0) return [];
    return db
      .select()
      .from(bookCatalog)
      .where(inArray(bookCatalog.id, ids));
  },

  async findCatalogById(id: string) {
    const [catalog] = await db
      .select()
      .from(bookCatalog)
      .where(eq(bookCatalog.id, id))
      .limit(1);
    return catalog ?? null;
  },

  async findCatalogByHash(hash: string) {
    const [catalog] = await db
      .select()
      .from(bookCatalog)
      .where(eq(bookCatalog.fileHash, hash))
      .limit(1);
    return catalog ?? null;
  },

  async findCatalogByFuzzyTitle(title: string, limit: number = MAX_LIST_ROWS) {
    const cap = Math.min(limit, MAX_LIST_ROWS);
    // similarity() scores the query against the WHOLE title, so one word of a
    // long title ("Spring" vs "Spring Boot: Up and Running") scored < 0.3 and
    // was dropped (KAN-423). word_similarity() scores it against the best-
    // matching part of the title; the ILIKE makes an exact substring always
    // match. Whole-title similarity breaks ties so the exact title ranks first.
    const pattern = `%${title.replace(/[\\%_]/g, '\\$&')}%`;
    try {
      const rows = await db
        .select()
        .from(bookCatalog)
        .where(
          sql`(word_similarity(${title}, ${bookCatalog.title}) > 0.3 OR ${bookCatalog.title} ILIKE ${pattern})`,
        )
        .orderBy(
          desc(sql`word_similarity(${title}, ${bookCatalog.title})`),
          desc(sql`similarity(${bookCatalog.title}, ${title})`),
        )
        .limit(cap);
      return warnIfCapped(rows, {
        entity: 'bookCatalog',
        scope: { fuzzyTitle: title, limit: cap },
      });
    } catch (err) {
      // pg_trgm extension missing — degrade to empty result instead of 500.
      // Migration 0012 enables it, but guard in case it's ever stripped.
      const msg = err instanceof Error ? err.message : String(err);
      if (msg.includes('similarity') || msg.includes('pg_trgm')) {
        console.warn(
          '[book.repository] findCatalogByFuzzyTitle degraded to [] — pg_trgm unavailable: ' +
            msg,
        );
        return [];
      }
      throw err;
    }
  },

  async createCatalog(data: {
    title: string;
    author?: string;
    description?: string;
    coverUrl?: string;
    isbn?: string;
    language?: string;
    publisher?: string;
    publishYear?: number;
    categories?: string[];
    fileHash: string;
    totalPages?: number;
    format?: 'pdf' | 'epub';
    metadataSource?: string;
  }) {
    const [created] = await db.insert(bookCatalog).values(data).returning();
    return created;
  },

  async updateCatalog(
    id: string,
    data: Partial<{
      title: string;
      author: string;
      description: string;
      coverUrl: string;
      isbn: string;
      language: string;
      publisher: string;
      publishYear: number;
      categories: string[];
      totalPages: number;
      userCount: number;
      metadataSource: string;
    }>,
  ) {
    const [updated] = await db
      .update(bookCatalog)
      .set(data)
      .where(eq(bookCatalog.id, id))
      .returning();
    return updated ?? null;
  },

  /**
   * Atomically bump a catalog's adoption counter. Read-modify-write from JS
   * (SELECT userCount, then UPDATE to userCount + 1) silently loses one of two
   * concurrent adds of the same book, so the increment is expressed in SQL.
   */
  async incrementCatalogUserCount(id: string) {
    const [updated] = await db
      .update(bookCatalog)
      .set({ userCount: sql`${bookCatalog.userCount} + 1` })
      .where(eq(bookCatalog.id, id))
      .returning();
    return updated ?? null;
  },

  /**
   * Refresh a catalog row's updatedAt without changing any field.
   * reclaimOrphanedStorage (jobs/cleanup.ts) treats bookCatalog.updatedAt as
   * the marker that separates an in-flight upload against a currently
   * unreferenced catalog from a genuinely abandoned one, so handleUpload has
   * to touch the row before it starts uploading to R2 — even when it has
   * nothing to write yet.
   */
  async touchCatalog(id: string) {
    await db
      .update(bookCatalog)
      .set({ updatedAt: new Date() })
      .where(eq(bookCatalog.id, id));
  },
};
