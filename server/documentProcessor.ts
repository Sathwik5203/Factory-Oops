import path from 'path';
import mammoth from 'mammoth';
import { extractText } from 'unpdf';

export const DEFAULT_CHUNK_SIZE = 1000;
export const DEFAULT_CHUNK_OVERLAP = 200;
export const MAX_FILE_SIZE_BYTES = 10 * 1024 * 1024; // 10 MB per file

export const ALLOWED_EXTENSIONS = new Set(['.pdf', '.docx', '.txt', '.md', '.csv', '.json']);

export const ALLOWED_MIME_TYPES = new Set([
  'application/pdf',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  'text/plain',
  'text/markdown',
  'text/csv',
  'application/csv',
  'application/json',
  'application/octet-stream', // some browsers omit MIME for .md/.csv; extension is strictly checked
]);

export interface ExtractedPage {
  pageNumber?: number;
  text: string;
}

export interface ProcessedChunk {
  chunkIndex: number;
  pageNumber?: number;
  text: string;
  charCount: number;
}

export interface ChunkConfig {
  chunkSize: number;
  chunkOverlap: number;
}

export function sanitizeFilename(rawName: string): string {
  const base = path.basename(rawName || 'document.txt');
  return base.replace(/[^a-zA-Z0-9._\- ]+/g, '_').replace(/\s+/g, ' ').trim().slice(0, 140) || 'document.txt';
}

export function validateUploadedFile(file: { originalname: string; mimetype: string; size: number }): {
  valid: boolean;
  ext: string;
  safeName: string;
  error?: string;
} {
  const safeName = sanitizeFilename(file.originalname);
  const ext = path.extname(safeName).toLowerCase();

  if (!ALLOWED_EXTENSIONS.has(ext)) {
    return {
      valid: false,
      ext,
      safeName,
      error: `Unsupported file type "${ext || 'unknown'}". Allowed formats: PDF, DOCX, TXT, MD, CSV, JSON.`,
    };
  }

  if (file.mimetype && !ALLOWED_MIME_TYPES.has(file.mimetype.toLowerCase())) {
    return {
      valid: false,
      ext,
      safeName,
      error: `Unsupported MIME type "${file.mimetype}" for "${safeName}".`,
    };
  }

  if (file.size <= 0) {
    return {
      valid: false,
      ext,
      safeName,
      error: `File "${safeName}" is empty.`,
    };
  }

  if (file.size > MAX_FILE_SIZE_BYTES) {
    return {
      valid: false,
      ext,
      safeName,
      error: `File "${safeName}" exceeds the 10 MB maximum upload limit.`,
    };
  }

  return { valid: true, ext, safeName };
}

export function normalizeChunkConfig(raw?: Partial<ChunkConfig>): ChunkConfig {
  const rawSize = Number(raw?.chunkSize);
  const chunkSize = Number.isFinite(rawSize)
    ? Math.min(4000, Math.max(200, Math.round(rawSize)))
    : DEFAULT_CHUNK_SIZE;

  const rawOverlap = Number(raw?.chunkOverlap);
  const maxAllowedOverlap = Math.floor(chunkSize * 0.5);
  const chunkOverlap = Number.isFinite(rawOverlap)
    ? Math.min(maxAllowedOverlap, Math.max(0, Math.round(rawOverlap)))
    : Math.min(DEFAULT_CHUNK_OVERLAP, maxAllowedOverlap);

  return { chunkSize, chunkOverlap };
}

export function cleanText(input: string): string {
  return (input || '')
    .replace(/\u0000/g, '') // strip null bytes
    .replace(/[\u0001-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, ' ') // strip control chars
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n')
    .replace(/\u00A0/g, ' ') // non-breaking space
    .replace(/[ \t]+/g, ' ')
    .replace(/ *\n */g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

export async function extractDocumentPages(
  buffer: Buffer,
  ext: string
): Promise<{ pages: ExtractedPage[]; pageCount: number; fullText: string }> {
  const normalizedExt = ext.toLowerCase();

  if (normalizedExt === '.pdf') {
    const uint8 = new Uint8Array(buffer.buffer, buffer.byteOffset, buffer.byteLength);
    const result = await extractText(uint8, { mergePages: false });
    const rawPages = Array.isArray(result.text) ? result.text : [String(result.text || '')];
    const pages: ExtractedPage[] = rawPages
      .map((pageText, idx) => ({
        pageNumber: idx + 1,
        text: cleanText(String(pageText || '')),
      }))
      .filter(p => p.text.length > 0);

    if (pages.length === 0) {
      throw new Error('No extractable text was found in this PDF. It may be scanned or image-only.');
    }

    return {
      pages,
      pageCount: rawPages.length || pages.length,
      fullText: pages.map(p => `[Page ${p.pageNumber}]\n${p.text}`).join('\n\n'),
    };
  }

  if (normalizedExt === '.docx') {
    const result = await mammoth.extractRawText({ buffer });
    const cleaned = cleanText(result.value || '');
    if (!cleaned) {
      throw new Error('No extractable text was found in this DOCX document.');
    }
    return {
      pages: [{ pageNumber: undefined, text: cleaned }],
      pageCount: 1,
      fullText: cleaned,
    };
  }

  // Plain text formats: .txt, .md, .csv, .json
  const rawString = buffer.toString('utf8');
  let cleaned = cleanText(rawString);

  if (normalizedExt === '.json') {
    try {
      const parsed = JSON.parse(rawString);
      cleaned = cleanText(JSON.stringify(parsed, null, 2));
    } catch {
      // keep raw cleaned text if not strict JSON
    }
  }

  if (!cleaned) {
    throw new Error('No readable text content found in the uploaded file.');
  }

  return {
    pages: [{ pageNumber: undefined, text: cleaned }],
    pageCount: 1,
    fullText: cleaned,
  };
}

function splitTextWithOverlap(text: string, chunkSize: number, chunkOverlap: number): string[] {
  const cleaned = cleanText(text);
  if (!cleaned) return [];
  if (cleaned.length <= chunkSize) return [cleaned];

  const chunks: string[] = [];
  let start = 0;

  while (start < cleaned.length) {
    let end = Math.min(start + chunkSize, cleaned.length);
    if (end < cleaned.length) {
      const sliceWindow = cleaned.slice(start, end);
      const minBreak = Math.floor(chunkSize * 0.45);
      const lastParagraph = sliceWindow.lastIndexOf('\n\n');
      const lastLine = sliceWindow.lastIndexOf('\n');
      const lastSentence = sliceWindow.lastIndexOf('. ');
      const lastSpace = sliceWindow.lastIndexOf(' ');

      const candidate = [lastParagraph, lastLine, lastSentence].find(pos => pos >= minBreak);
      if (candidate !== undefined) {
        end = start + candidate + (candidate === lastSentence ? 1 : 0);
      } else if (lastSpace >= minBreak) {
        end = start + lastSpace;
      }
    }

    const piece = cleaned.slice(start, end).trim();
    if (piece) {
      chunks.push(piece);
    }

    if (end >= cleaned.length) break;
    const nextStart = end - chunkOverlap;
    start = nextStart > start ? nextStart : end;
  }

  return chunks;
}

export function chunkExtractedPages(
  pages: ExtractedPage[],
  config?: Partial<ChunkConfig>
): ProcessedChunk[] {
  const { chunkSize, chunkOverlap } = normalizeChunkConfig(config);
  const allChunks: ProcessedChunk[] = [];
  let idx = 0;

  for (const page of pages) {
    const pieces = splitTextWithOverlap(page.text, chunkSize, chunkOverlap);
    for (const text of pieces) {
      allChunks.push({
        chunkIndex: idx++,
        pageNumber: page.pageNumber,
        text,
        charCount: text.length,
      });
    }
  }

  return allChunks;
}
