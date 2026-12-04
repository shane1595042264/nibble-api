import { describe, it, expect, beforeEach, vi } from 'vitest';
import { Hono } from 'hono';
import AdmZip from 'adm-zip';

// POST /books/upload capped the file-metadata title/author at 255 and 400ed the
// whole upload past it, so a PDF with a long embedded author list could never be
// imported (KAN-398). They are now clamped to the same 500 used everywhere else.
const bookService = vi.hoisted(() => ({ handleUpload: vi.fn() }));
vi.mock('../../../src/services/book.service.js', () => ({ bookService }));

const { bookRoutes, clampUploadField, BOOK_AUTHOR_MAX, BOOK_CUSTOM_TITLE_MAX } =
  await import('../../../src/routes/books.js');
const { errorHandler } = await import('../../../src/middleware/error-handler.js');

const USER_ID = '11111111-1111-4111-8111-111111111111';
const PDF = new TextEncoder().encode('%PDF-1.4 test %%EOF');

function upload(fields: Record<string, string>, file = new File([PDF], 'paper.pdf', { type: 'application/pdf' })) {
  const app = new Hono();
  app.onError(errorHandler);
  app.use('/books/*', async (c, next) => {
    c.set('user', { id: USER_ID });
    await next();
  });
  app.route('/books', bookRoutes);
  const form = new FormData();
  form.append('file', file);
  for (const [k, v] of Object.entries(fields)) form.append(k, v);
  return app.request('/books/upload', { method: 'POST', body: form });
}

describe('clampUploadField', () => {
  it('leaves values within the bound unchanged apart from trimming', () => {
    expect(clampUploadField('  A Title ', 500)).toBe('A Title');
    expect(clampUploadField('a'.repeat(500), 500)).toHaveLength(500);
  });

  it('truncates by code point without splitting a surrogate pair', () => {
    const result = clampUploadField('\u{1F4DA}'.repeat(600), 500);
    expect(Array.from(result)).toHaveLength(500);
    expect(result).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/);
  });
});

describe('POST /books/upload title/author bounds', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    bookService.handleUpload.mockResolvedValue({ remoteId: 'b', catalogId: 'c', jobId: null });
  });

  it('accepts a 778-char author and a 900-char title, clamped to the bounds', async () => {
    const author = Array.from({ length: 40 }, (_, i) => `Researcher Number${i} Lastname`).join(', ');
    expect(author.length).toBeGreaterThan(255);
    const res = await upload({ title: 't'.repeat(900), author, totalPages: '1', mode: 'toc-only' });
    expect(res.status).toBe(200);
    const [, , , , title, sentAuthor, mode] = bookService.handleUpload.mock.calls[0];
    expect(title).toHaveLength(BOOK_CUSTOM_TITLE_MAX);
    expect(sentAuthor).toBe(author.slice(0, BOOK_AUTHOR_MAX).trimEnd());
    expect(mode).toBe('toc-only');
  });

  it('passes short values through unchanged', async () => {
    const res = await upload({ title: 'Short', author: 'Ann Author', totalPages: '3' });
    expect(res.status).toBe(200);
    const [, , , totalPages, title, author, mode] = bookService.handleUpload.mock.calls[0];
    expect([totalPages, title, author, mode]).toEqual([3, 'Short', 'Ann Author', 'full']);
  });

  it('still rejects an invalid mode', async () => {
    const res = await upload({ title: 'Short', mode: 'bogus' });
    expect(res.status).toBe(400);
    expect(bookService.handleUpload).not.toHaveBeenCalled();
  });
});

// The client only knows an EPUB's file name, so the upload reads the book's own
// dc:title/dc:creator rather than naming the catalog row after the file (KAN-437).
function epub(metadata: string, name = 'OceanofPDF.com_junk_name-v2.epub'): File {
  const zip = new AdmZip();
  zip.addFile('mimetype', Buffer.from('application/epub+zip'));
  zip.addFile('META-INF/container.xml', Buffer.from(
    '<?xml version="1.0"?><container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">' +
    '<rootfiles><rootfile full-path="content.opf" media-type="application/oebps-package+xml"/></rootfiles></container>',
  ));
  zip.addFile('content.opf', Buffer.from(
    '<?xml version="1.0"?><package xmlns="http://www.idpf.org/2007/opf" version="2.0">' +
    `<metadata xmlns:dc="http://purl.org/dc/elements/1.1/">${metadata}</metadata><manifest/><spine/></package>`,
  ));
  return new File([new Uint8Array(zip.toBuffer())], name, { type: 'application/epub+zip' });
}

describe('POST /books/upload EPUB title/author (KAN-437)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    bookService.handleUpload.mockResolvedValue({ remoteId: 'b', catalogId: 'c', jobId: null });
  });

  const sent = () => {
    const call = bookService.handleUpload.mock.calls[0];
    return { title: call[4], author: call[5], format: call[7], titleFromFile: call[8] };
  };

  it('names the book after its dc:title when the client sent the file-name stem', async () => {
    const res = await upload(
      { title: 'OceanofPDF.com_junk_name-v2' },
      epub('<dc:title>Real Title</dc:title><dc:creator>Ann Author</dc:creator>'),
    );
    expect(res.status).toBe(200);
    expect(sent()).toEqual({ title: 'Real Title', author: 'Ann Author', format: 'epub', titleFromFile: true });
  });

  it('uses dc:title when no title was sent at all, and keeps an all-digit one (KAN-400)', async () => {
    await upload({}, epub('<dc:title>1984</dc:title>'));
    expect(sent()).toEqual({ title: '1984', author: undefined, format: 'epub', titleFromFile: true });
  });

  it('keeps the file-name stem when the EPUB has no dc:title', async () => {
    await upload({ title: 'OceanofPDF.com_junk_name-v2' }, epub('<dc:language>en</dc:language>'));
    expect(sent()).toEqual({ title: 'OceanofPDF.com_junk_name-v2', author: undefined, format: 'epub', titleFromFile: false });
  });

  it('lets a title and author the client chose win', async () => {
    await upload({ title: 'My Own Name', author: 'Me' }, epub('<dc:title>Real Title</dc:title><dc:creator>Ann</dc:creator>'));
    expect(sent()).toEqual({ title: 'My Own Name', author: 'Me', format: 'epub', titleFromFile: false });
  });

  it('clamps an over-long dc:title like the form field', async () => {
    await upload({}, epub(`<dc:title>${'t'.repeat(900)}</dc:title>`));
    expect(sent().title).toHaveLength(BOOK_CUSTOM_TITLE_MAX);
  });

  it('leaves PDF uploads alone', async () => {
    await upload({ title: 'paper' });
    expect(sent()).toEqual({ title: 'paper', author: undefined, format: 'pdf', titleFromFile: false });
  });
});

// formData() threw on a body that isn't multipart and a text "file" field reached
// file.arrayBuffer(), so all three answered an opaque 500 (KAN-438).
describe('POST /books/upload malformed bodies (KAN-438)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  function post(init: RequestInit) {
    const app = new Hono();
    app.onError(errorHandler);
    app.use('/books/*', async (c, next) => {
      c.set('user', { id: USER_ID });
      await next();
    });
    app.route('/books', bookRoutes);
    return app.request('/books/upload', { method: 'POST', ...init });
  }

  it('answers 400 for a body that is not multipart', async () => {
    const res = await post({ headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ file: 'x' }) });
    expect(res.status).toBe(400);
    expect((await res.json()).error).toEqual({
      code: 'VALIDATION_ERROR',
      message: 'Expected a multipart/form-data upload',
      status: 400,
    });
  });

  it('answers 400 for an empty body', async () => {
    const res = await post({});
    expect(res.status).toBe(400);
    expect((await res.json()).error.message).toBe('Expected a multipart/form-data upload');
  });

  it('treats a text "file" field as no file', async () => {
    const form = new FormData();
    form.append('file', 'not a file');
    const res = await post({ body: form });
    expect(res.status).toBe(400);
    expect((await res.json()).error.message).toBe('No file provided');
    expect(bookService.handleUpload).not.toHaveBeenCalled();
  });
});
