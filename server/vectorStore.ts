import fs from 'fs';
import path from 'path';
import type { RAGChatMessage, RAGCustomDocument } from '../src/types/index.ts';
import type { ExtractedPage } from './documentProcessor.ts';

export interface PersistedDocument extends RAGCustomDocument {
  pages: ExtractedPage[];
}

export interface PersistedVectorRecord {
  hash: string;
  embeddingModel: string;
  vector: number[];
  updatedAt: string;
}

export interface PersistedIndexMeta {
  lastIndexedAt: Record<string, string>;
}

const DATA_DIR = path.resolve(process.cwd(), 'data');

function resolveSafeDataFile(filename: string): string {
  const cleanName = path.basename(filename);
  const resolved = path.resolve(DATA_DIR, cleanName);
  if (!resolved.startsWith(DATA_DIR + path.sep)) {
    throw new Error('Invalid storage path outside confined data directory.');
  }
  return resolved;
}

function ensureDataDir() {
  if (!fs.existsSync(DATA_DIR)) {
    fs.mkdirSync(DATA_DIR, { recursive: true });
  }
}

function atomicWriteJson(filePath: string, data: unknown) {
  ensureDataDir();
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmpPath, JSON.stringify(data), 'utf8');
  fs.renameSync(tmpPath, filePath);
}

function readJsonFile<T>(filePath: string, fallback: T): T {
  try {
    if (!fs.existsSync(filePath)) return fallback;
    const raw = fs.readFileSync(filePath, 'utf8');
    if (!raw.trim()) return fallback;
    return JSON.parse(raw) as T;
  } catch (err) {
    console.warn(`[VectorStore] Failed to read ${path.basename(filePath)}, using fallback:`, err);
    return fallback;
  }
}

export class PersistentVectorStore {
  private readonly docsFile = resolveSafeDataFile('rag_documents.json');
  private readonly vectorsFile = resolveSafeDataFile('rag_vectors.json');
  private readonly historyFile = resolveSafeDataFile('rag_chat_history.json');
  private readonly metaFile = resolveSafeDataFile('rag_meta.json');

  private documents: Map<string, PersistedDocument> = new Map();
  private vectors: Map<string, PersistedVectorRecord> = new Map();
  private chatHistory: Map<string, RAGChatMessage[]> = new Map();
  private meta: PersistedIndexMeta = { lastIndexedAt: {} };

  constructor() {
    this.loadFromDisk();
  }

  private loadFromDisk() {
    ensureDataDir();

    const docList = readJsonFile<PersistedDocument[]>(this.docsFile, []);
    this.documents.clear();
    for (const doc of docList) {
      if (doc && doc.id && doc.factory_id) {
        this.documents.set(doc.id, doc);
      }
    }

    const vectorList = readJsonFile<PersistedVectorRecord[]>(this.vectorsFile, []);
    this.vectors.clear();
    for (const rec of vectorList) {
      if (rec && rec.hash && Array.isArray(rec.vector) && rec.vector.length > 0) {
        const key = this.vectorKey(rec.hash, rec.embeddingModel);
        this.vectors.set(key, rec);
      }
    }

    const historyObj = readJsonFile<Record<string, RAGChatMessage[]>>(this.historyFile, {});
    this.chatHistory.clear();
    for (const [k, msgs] of Object.entries(historyObj)) {
      if (Array.isArray(msgs)) {
        this.chatHistory.set(k, msgs);
      }
    }

    this.meta = readJsonFile<PersistedIndexMeta>(this.metaFile, { lastIndexedAt: {} });

    console.log(
      `[VectorStore] Restored ${this.documents.size} document(s), ${this.vectors.size} persistent embedding(s) from disk.`
    );
  }

  private vectorKey(hash: string, embeddingModel: string): string {
    return `${embeddingModel}::${hash}`;
  }

  private persistDocuments() {
    atomicWriteJson(this.docsFile, Array.from(this.documents.values()));
  }

  private persistVectors() {
    atomicWriteJson(this.vectorsFile, Array.from(this.vectors.values()));
  }

  private persistHistory() {
    const obj: Record<string, RAGChatMessage[]> = {};
    for (const [k, msgs] of this.chatHistory.entries()) {
      obj[k] = msgs;
    }
    atomicWriteJson(this.historyFile, obj);
  }

  private persistMeta() {
    atomicWriteJson(this.metaFile, this.meta);
  }

  // --- Document CRUD ---
  public hasAnyDocuments(): boolean {
    return this.documents.size > 0;
  }

  public getDocument(id: string): PersistedDocument | undefined {
    return this.documents.get(id);
  }

  public listDocuments(factoryId: string | null): PersistedDocument[] {
    const all = Array.from(this.documents.values());
    const filtered = factoryId ? all.filter(d => d.factory_id === factoryId) : all;
    return filtered.sort((a, b) => b.created_at.localeCompare(a.created_at));
  }

  public upsertDocument(doc: PersistedDocument): PersistedDocument {
    this.documents.set(doc.id, doc);
    this.persistDocuments();
    return doc;
  }

  public deleteDocument(id: string): boolean {
    const existed = this.documents.delete(id);
    if (existed) {
      this.persistDocuments();
    }
    return existed;
  }

  // --- Vector CRUD ---
  public getVector(hash: string, embeddingModel: string): number[] | undefined {
    return this.vectors.get(this.vectorKey(hash, embeddingModel))?.vector;
  }

  public hasVector(hash: string, embeddingModel: string): boolean {
    return this.vectors.has(this.vectorKey(hash, embeddingModel));
  }

  public setVectors(entries: Array<{ hash: string; embeddingModel: string; vector: number[] }>) {
    if (entries.length === 0) return;
    const now = new Date().toISOString();
    for (const entry of entries) {
      const key = this.vectorKey(entry.hash, entry.embeddingModel);
      this.vectors.set(key, {
        hash: entry.hash,
        embeddingModel: entry.embeddingModel,
        vector: entry.vector,
        updatedAt: now,
      });
    }
    this.persistVectors();
  }

  public pruneOrphanedVectors(activeHashes: Set<string>, embeddingModel: string): number {
    let removed = 0;
    for (const [key, rec] of this.vectors.entries()) {
      if (rec.embeddingModel === embeddingModel && !activeHashes.has(rec.hash)) {
        this.vectors.delete(key);
        removed++;
      }
    }
    if (removed > 0) {
      this.persistVectors();
    }
    return removed;
  }

  public getVectorCount(): number {
    return this.vectors.size;
  }

  // --- Index Metadata ---
  public getLastIndexedAt(scopeKey: string): string | null {
    return this.meta.lastIndexedAt[scopeKey] || null;
  }

  public setLastIndexedAt(scopeKey: string, isoTime: string) {
    this.meta.lastIndexedAt[scopeKey] = isoTime;
    this.persistMeta();
  }

  // --- Persistent Chat History ---
  private historyKey(userId: string, factoryId: string | null): string {
    return `${userId}::${factoryId || 'ALL'}`;
  }

  public getChatHistory(userId: string, factoryId: string | null): RAGChatMessage[] {
    return [...(this.chatHistory.get(this.historyKey(userId, factoryId)) || [])];
  }

  public appendChatMessages(userId: string, factoryId: string | null, newMessages: RAGChatMessage[]) {
    const key = this.historyKey(userId, factoryId);
    const existing = this.chatHistory.get(key) || [];
    const combined = [...existing, ...newMessages].slice(-50); // keep latest 50 messages per scope
    this.chatHistory.set(key, combined);
    this.persistHistory();
  }

  public clearChatHistory(userId: string, factoryId: string | null) {
    this.chatHistory.delete(this.historyKey(userId, factoryId));
    this.persistHistory();
  }

  public getStorageInfo() {
    return {
      backend: 'Persistent Local JSON Vector Database (Atomic Disk Storage)',
      directory: 'data/',
      documents_count: this.documents.size,
      vectors_count: this.vectors.size,
    };
  }
}

export const vectorStore = new PersistentVectorStore();
