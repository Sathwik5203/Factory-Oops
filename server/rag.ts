import crypto from 'crypto';
import path from 'path';
import { ThinkingLevel, Type } from '@google/genai';
import {
  EMBEDDING_MODEL,
  GENERATION_MODEL,
  formatGeminiError,
  getGeminiClient,
  withRetry,
} from './gemini.ts';
import { supabaseAdapter } from './supabase.ts';
import {
  DEFAULT_CHUNK_OVERLAP,
  DEFAULT_CHUNK_SIZE,
  chunkExtractedPages,
  cleanText,
  extractDocumentPages,
  normalizeChunkConfig,
  validateUploadedFile,
  type ChunkConfig,
} from './documentProcessor.ts';
import { vectorStore, type PersistedDocument } from './vectorStore.ts';
import type {
  RAGChatMessage,
  RAGChunk,
  RAGCitation,
  RAGCustomDocument,
  RAGIndexStatus,
  RAGQueryResponse,
  RAGSearchResponse,
  RAGSourceType,
  UserRole,
} from '../src/types/index.ts';

interface InternalChunk extends RAGChunk {
  contentHash: string;
  tokens: string[];
  termFreq: Map<string, number>;
}

const STOP_WORDS = new Set([
  'the', 'is', 'at', 'which', 'on', 'and', 'a', 'an', 'of', 'to', 'in', 'for', 'with',
  'by', 'as', 'from', 'that', 'this', 'are', 'be', 'or', 'it', 'its', 'was', 'were',
  'has', 'have', 'had', 'do', 'does', 'did', 'can', 'could', 'should', 'would', 'will',
  'what', 'when', 'where', 'who', 'why', 'how', 'me', 'my', 'our', 'about', 'any', 'all',
  'tell', 'give', 'list', 'please', 'explain',
]);

// Minimum relevance floor to avoid hallucinating on completely unrelated questions
const MIN_VECTOR_RELEVANCE = 0.56;
const MIN_HYBRID_RELEVANCE = 0.38;

const DEFAULT_TOP_K = 5;

const V04_SYSTEM_INSTRUCTION =
  'You are a project-specific AI assistant. Answer questions using the retrieved project documents and data. ' +
  'Do not invent information. If the retrieved context does not contain the answer, clearly state that the ' +
  'information is not available in the uploaded documents. Keep answers simple, accurate, and relevant. ' +
  'Include source references whenever possible.';

function sha256(text: string): string {
  return crypto.createHash('sha256').update(text).digest('hex').slice(0, 16);
}

function tokenize(text: string): string[] {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9\-_.°%]+/g, ' ')
    .split(/\s+/)
    .map(t => t.replace(/^[\-_.]+|[\-_.]+$/g, ''))
    .filter(t => t.length >= 2 && !STOP_WORDS.has(t));
}

function buildTermFreq(tokens: string[]): Map<string, number> {
  const tf = new Map<string, number>();
  for (const token of tokens) {
    tf.set(token, (tf.get(token) || 0) + 1);
  }
  return tf;
}

function cosineSimilarity(a: number[], b: number[]): number {
  if (!a || !b || a.length === 0 || a.length !== b.length) return 0;
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i];
    normA += a[i] * a[i];
    normB += b[i] * b[i];
  }
  const denom = Math.sqrt(normA) * Math.sqrt(normB);
  return denom === 0 ? 0 : dot / denom;
}

function toPublicDocument(doc: PersistedDocument): RAGCustomDocument {
  const { pages: _pages, ...publicDoc } = doc;
  return publicDoc;
}

function formatRoleLabel(role: UserRole): string {
  switch (role) {
    case 'SUPER_ADMIN':
      return 'Super Admin (Global Multi-Factory Oversight)';
    case 'ADMIN':
    case 'FACTORY_OWNER':
      return 'Plant Admin / Owner';
    case 'MANAGER_SUPERVISOR':
    case 'FACTORY_MANAGER':
    case 'SUPERVISOR':
      return 'Manager / Shift Supervisor';
    case 'TECHNICIAN':
    case 'OPERATOR':
      return 'Maintenance Technician / Operator';
    case 'PRODUCTION_PLANNER':
    case 'ANALYST':
      return 'Production Planner / Analyst';
    default:
      return role;
  }
}

class FactoryOpsRAGEngine {
  private scopeDirty: Set<string> = new Set();

  constructor() {
    this.seedInitialDocsIfEmpty();
  }

  private seedInitialDocsIfEmpty() {
    if (vectorStore.hasAnyDocuments()) {
      return;
    }

    const seedDocs: Array<{
      id: string;
      factory_id: string;
      title: string;
      category: string;
      filename: string;
      content: string;
      uploaded_by: string;
      created_at: string;
    }> = [
      {
        id: 'DOC-APX-001',
        factory_id: 'FAC-001',
        title: 'Apex Shift Handover & Escalation Playbook',
        category: 'Escalation Guide',
        filename: 'apex_escalation_playbook.md',
        content: [
          'Tier 1 Machine Warning: When spindle temperature exceeds 68°C or vibration exceeds 3.5 mm/s RMS on any CNC or Milling asset, the line operator must log a Medium incident within 15 minutes and notify the shift supervisor.',
          'Tier 2 Critical Escalation: When vibration exceeds 5.0 mm/s RMS, hydraulic pressure drops more than 15% below nominal bar, or a safety interlock trips, halt production immediately, apply LOTO (Lockout/Tagout), and escalate to the Lead Technician with a Critical Work Order.',
          'Spare Parts Staging: Critical bearing kits (6205-2RS, 7208-BECBP) and servo drive fuses are stocked in Aisle B, Bin 14 of the Central Maintenance Crib. Target MTTR for Tier 2 bearing faults is 3.5 hours.',
          'Shift Handover Checklist: Outgoing supervisors must record open Critical/High incidents, machines under maintenance, pending parts deliveries, and any scrap rate above 2.0% before shift swap at 06:00, 14:00, and 22:00.',
        ].join('\n\n'),
        uploaded_by: 'Plant Engineering',
        created_at: '2026-10-01T08:00:00Z',
      },
      {
        id: 'DOC-ORN-001',
        factory_id: 'FAC-005',
        title: 'Orion Hydraulic Press Thermal Mitigation Note',
        category: 'Troubleshooting Guide',
        filename: 'orion_thermal_note.md',
        content: [
          'For 2000T Forging Press units (ORN-FRG-01, ORN-FRG-02), lube oil temperature above 65°C indicates reduced heat exchanger efficiency or scaled cooling coils.',
          'Before scheduling ram guide rail replacement, perform oil heat exchanger descaling and verify cooling tower return flow exceeds 110 L/min.',
          'If guide rail thermal expansion alerts occur twice within 48 hours, verify gib clearance with feeler gauges (spec: 0.15–0.22 mm) after cool-down.',
        ].join('\n\n'),
        uploaded_by: 'Heavy Forge Superintendent',
        created_at: '2026-10-06T04:00:00Z',
      },
    ];

    for (const seed of seedDocs) {
      const cleaned = cleanText(seed.content);
      const pages = [{ pageNumber: 1, text: cleaned }];
      const chunks = chunkExtractedPages(pages, {
        chunkSize: DEFAULT_CHUNK_SIZE,
        chunkOverlap: DEFAULT_CHUNK_OVERLAP,
      });

      vectorStore.upsertDocument({
        ...seed,
        file_type: 'md',
        file_size_bytes: Buffer.byteLength(cleaned, 'utf8'),
        page_count: 1,
        content: cleaned,
        pages,
        chunk_count: chunks.length,
        chunk_size: DEFAULT_CHUNK_SIZE,
        chunk_overlap: DEFAULT_CHUNK_OVERLAP,
        status: 'pending',
        error_message: null,
        last_indexed_at: null,
      });
    }
  }

  public invalidateFactory(factoryId?: string | null) {
    if (factoryId) {
      this.scopeDirty.add(factoryId);
    }
    this.scopeDirty.add('ALL');
  }

  // --- Chat History (Persistent) ---
  public getChatHistory(userId: string, factoryId: string | null): RAGChatMessage[] {
    return vectorStore.getChatHistory(userId, factoryId);
  }

  public appendChatMessages(userId: string, factoryId: string | null, messages: RAGChatMessage[]) {
    vectorStore.appendChatMessages(userId, factoryId, messages);
  }

  public clearChatHistory(userId: string, factoryId: string | null) {
    vectorStore.clearChatHistory(userId, factoryId);
  }

  // --- Custom Document CRUD + Ingestion ---
  public getCustomDocuments(factoryId: string | null): RAGCustomDocument[] {
    return vectorStore.listDocuments(factoryId).map(toPublicDocument);
  }

  public getCustomDocumentById(id: string): RAGCustomDocument | null {
    const doc = vectorStore.getDocument(id);
    return doc ? toPublicDocument(doc) : null;
  }

  public async ingestUploadedFile(params: {
    factoryId: string;
    file: { originalname: string; mimetype: string; size: number; buffer: Buffer };
    category: string;
    title?: string;
    uploadedBy: string;
    chunkConfig?: Partial<ChunkConfig>;
  }): Promise<{ document: RAGCustomDocument; indexed: boolean; indexWarning: string | null }> {
    const validation = validateUploadedFile(params.file);
    if (!validation.valid) {
      const err = new Error(validation.error || 'Invalid uploaded file');
      (err as any).status = 400;
      throw err;
    }

    const { chunkSize, chunkOverlap } = normalizeChunkConfig(params.chunkConfig);
    const docId = `DOC-${Date.now()}-${Math.floor(Math.random() * 1000)}`;
    const baseTitle =
      params.title?.trim() ||
      validation.safeName.replace(/\.[^/.]+$/, '').replace(/[_-]+/g, ' ').trim() ||
      validation.safeName;

    // Extract text + page numbers
    const extracted = await extractDocumentPages(params.file.buffer, validation.ext);
    const chunks = chunkExtractedPages(extracted.pages, { chunkSize, chunkOverlap });

    const persisted: PersistedDocument = {
      id: docId,
      factory_id: params.factoryId,
      title: baseTitle,
      category: params.category.trim() || 'Uploaded Document',
      filename: validation.safeName,
      file_type: validation.ext.replace('.', '').toUpperCase(),
      file_size_bytes: params.file.size,
      page_count: extracted.pageCount,
      content: extracted.fullText,
      pages: extracted.pages,
      uploaded_by: params.uploadedBy,
      created_at: new Date().toISOString(),
      chunk_count: chunks.length,
      chunk_size: chunkSize,
      chunk_overlap: chunkOverlap,
      status: 'processing',
      error_message: null,
      last_indexed_at: null,
    };

    vectorStore.upsertDocument(persisted);
    this.invalidateFactory(params.factoryId);

    const { indexed, indexWarning } = await this.embedDocumentRecord(persisted);
    const updated = vectorStore.getDocument(docId) || persisted;
    return { document: toPublicDocument(updated), indexed, indexWarning };
  }

  public async addCustomDocument(params: {
    factoryId: string;
    title: string;
    category: string;
    content: string;
    filename?: string;
    uploadedBy: string;
    chunkConfig?: Partial<ChunkConfig>;
  }): Promise<{ document: RAGCustomDocument; indexed: boolean; indexWarning: string | null }> {
    const cleaned = cleanText(params.content);
    if (!cleaned) {
      const err = new Error('Document content cannot be empty.');
      (err as any).status = 400;
      throw err;
    }

    const { chunkSize, chunkOverlap } = normalizeChunkConfig(params.chunkConfig);
    const pages = [{ pageNumber: 1, text: cleaned }];
    const chunks = chunkExtractedPages(pages, { chunkSize, chunkOverlap });
    const ext = params.filename ? path.extname(params.filename).replace('.', '').toUpperCase() : 'TEXT';

    const doc: PersistedDocument = {
      id: `DOC-${Date.now()}-${Math.floor(Math.random() * 1000)}`,
      factory_id: params.factoryId,
      title: params.title.trim(),
      category: params.category.trim() || 'Knowledge Document',
      filename: params.filename?.trim() || undefined,
      file_type: ext || 'TEXT',
      file_size_bytes: Buffer.byteLength(cleaned, 'utf8'),
      page_count: 1,
      content: cleaned,
      pages,
      uploaded_by: params.uploadedBy,
      created_at: new Date().toISOString(),
      chunk_count: chunks.length,
      chunk_size: chunkSize,
      chunk_overlap: chunkOverlap,
      status: 'processing',
      error_message: null,
      last_indexed_at: null,
    };

    vectorStore.upsertDocument(doc);
    this.invalidateFactory(params.factoryId);

    const { indexed, indexWarning } = await this.embedDocumentRecord(doc);
    const updated = vectorStore.getDocument(doc.id) || doc;
    return { document: toPublicDocument(updated), indexed, indexWarning };
  }

  private buildChunksForCustomDoc(doc: PersistedDocument, factoryName: string): InternalChunk[] {
    const pages =
      Array.isArray(doc.pages) && doc.pages.length > 0
        ? doc.pages
        : [{ pageNumber: doc.page_count === 1 ? 1 : undefined, text: doc.content }];

    const processed = chunkExtractedPages(pages, {
      chunkSize: doc.chunk_size || DEFAULT_CHUNK_SIZE,
      chunkOverlap: doc.chunk_overlap ?? DEFAULT_CHUNK_OVERLAP,
    });

    const docLabel = doc.filename || doc.title;

    return processed.map((part, idx) => {
      const pageLabel = part.pageNumber ? `Page ${part.pageNumber}` : `Section ${idx + 1}`;
      const section =
        processed.length > 1
          ? `${doc.category} • ${pageLabel} (Chunk ${idx + 1}/${processed.length})`
          : `${doc.category} • ${pageLabel}`;

      return this.makeChunk({
        id: `document:${doc.id}:${idx + 1}`,
        sourceType: 'document',
        sourceId: doc.id,
        factoryId: doc.factory_id,
        factoryName,
        documentName: docLabel,
        pageNumber: part.pageNumber,
        title: doc.title,
        section,
        content:
          `Factory: ${factoryName} (${doc.factory_id})\nDocument: ${doc.title}` +
          (doc.filename ? ` (${doc.filename})` : '') +
          (part.pageNumber ? ` | Page: ${part.pageNumber}` : '') +
          `\nCategory: ${doc.category}\nUploaded By: ${doc.uploaded_by}\n\n${part.text}`,
        updatedAt: doc.created_at,
      });
    });
  }

  private async embedDocumentRecord(
    doc: PersistedDocument,
    force = false
  ): Promise<{ indexed: boolean; indexWarning: string | null; newlyEmbedded: number }> {
    if (!process.env.GEMINI_API_KEY || !process.env.GEMINI_API_KEY.trim()) {
      vectorStore.upsertDocument({
        ...doc,
        status: 'pending',
        error_message: 'GEMINI_API_KEY is not configured; embeddings pending.',
      });
      return {
        indexed: false,
        newlyEmbedded: 0,
        indexWarning: 'Document saved. Configure GEMINI_API_KEY in Settings > Secrets to generate embeddings.',
      };
    }

    try {
      const factory = await supabaseAdapter.getFactoryById(doc.factory_id);
      const docChunks = this.buildChunksForCustomDoc(doc, factory?.name || doc.factory_id);
      const { embeddedNow } = await this.ensureEmbeddings(docChunks, force);
      const now = new Date().toISOString();

      vectorStore.upsertDocument({
        ...doc,
        chunk_count: docChunks.length,
        status: 'indexed',
        error_message: null,
        last_indexed_at: now,
      });
      vectorStore.setLastIndexedAt(doc.factory_id, now);
      return { indexed: true, indexWarning: null, newlyEmbedded: embeddedNow };
    } catch (err: any) {
      const formatted = formatGeminiError(err);
      vectorStore.upsertDocument({
        ...doc,
        status: 'failed',
        error_message: formatted.message,
      });
      return { indexed: false, indexWarning: formatted.message, newlyEmbedded: 0 };
    }
  }

  public async reindexDocument(
    docId: string,
    factoryId: string | null,
    isSuperAdmin: boolean,
    chunkConfig?: Partial<ChunkConfig>,
    force = true
  ): Promise<{ document: RAGCustomDocument; newly_embedded: number; duration_ms: number }> {
    const started = Date.now();
    const existing = vectorStore.getDocument(docId);
    if (!existing) {
      const err = new Error('Document not found.');
      (err as any).status = 404;
      throw err;
    }

    if (!isSuperAdmin && existing.factory_id !== factoryId) {
      const err = new Error('Forbidden: Document belongs to another factory.');
      (err as any).status = 403;
      throw err;
    }

    const { chunkSize, chunkOverlap } = chunkConfig
      ? normalizeChunkConfig(chunkConfig)
      : {
          chunkSize: existing.chunk_size || DEFAULT_CHUNK_SIZE,
          chunkOverlap: existing.chunk_overlap ?? DEFAULT_CHUNK_OVERLAP,
        };

    const updatedRecord: PersistedDocument = {
      ...existing,
      chunk_size: chunkSize,
      chunk_overlap: chunkOverlap,
      status: 'processing',
      error_message: null,
    };
    vectorStore.upsertDocument(updatedRecord);

    const res = await this.embedDocumentRecord(updatedRecord, force);
    if (!res.indexed && res.indexWarning) {
      const err = new Error(res.indexWarning);
      (err as any).status = 502;
      throw err;
    }

    const finalDoc = vectorStore.getDocument(docId) || updatedRecord;
    return {
      document: toPublicDocument(finalDoc),
      newly_embedded: res.newlyEmbedded,
      duration_ms: Date.now() - started,
    };
  }

  public async deleteCustomDocument(
    id: string,
    factoryId: string | null,
    isSuperAdmin: boolean
  ): Promise<boolean> {
    const existing = vectorStore.getDocument(id);
    if (!existing) return false;

    if (!isSuperAdmin && existing.factory_id !== factoryId) {
      return false;
    }

    const removed = vectorStore.deleteDocument(id);
    if (removed) {
      this.invalidateFactory(existing.factory_id);
      // Prune orphaned vectors no longer referenced by any active chunk across all factories
      const { chunks } = await this.buildCorpusChunks(null);
      const activeHashes = new Set(chunks.map(c => c.contentHash));
      vectorStore.pruneOrphanedVectors(activeHashes, EMBEDDING_MODEL);
    }
    return removed;
  }

  // --- Chunk Builder ---
  private makeChunk(input: {
    id: string;
    sourceType: RAGSourceType;
    sourceId: string;
    factoryId: string;
    factoryName: string;
    machineId?: string;
    documentName?: string;
    pageNumber?: number;
    title: string;
    section: string;
    content: string;
    updatedAt?: string;
  }): InternalChunk {
    const normalized = `${input.title} | ${input.section}\n${input.content}`.trim();
    const contentHash = sha256(`${input.factoryId}:${input.sourceType}:${input.sourceId}:${normalized}`);
    const tokens = tokenize(normalized);
    return {
      ...input,
      content: input.content.trim(),
      contentHash,
      tokens,
      termFreq: buildTermFreq(tokens),
    };
  }

  private async buildCorpusChunks(
    factoryId: string | null,
    allowedSourceTypes?: RAGSourceType[],
    documentIds?: string[]
  ): Promise<{ chunks: InternalChunk[]; sourceCounts: Record<RAGSourceType, number>; totalDocuments: number }> {
    const allFactories = await supabaseAdapter.getFactories();
    const targetFactories = factoryId
      ? allFactories.filter(f => f.id === factoryId)
      : allFactories;

    const factoryNameMap = new Map<string, string>();
    for (const f of allFactories) {
      factoryNameMap.set(f.id, f.name);
    }

    const docFilter = documentIds && documentIds.length > 0 ? new Set(documentIds) : null;
    const typeAllowed = (t: RAGSourceType) => {
      if (docFilter) {
        // When filtering to specific uploaded/SOP IDs, only include matching IDs
        return true;
      }
      return !allowedSourceTypes || allowedSourceTypes.length === 0 || allowedSourceTypes.includes(t);
    };

    const chunks: InternalChunk[] = [];
    const sourceCounts: Record<RAGSourceType, number> = {
      sop: 0,
      machine: 0,
      incident: 0,
      work_order: 0,
      maintenance: 0,
      production: 0,
      data_quality: 0,
      document: 0,
    };
    let totalDocuments = 0;

    for (const factory of targetFactories) {
      const fId = factory.id;
      const fName = factoryNameMap.get(fId) || factory.name;

      // 8. Uploaded / Custom Knowledge Documents (Persistent Vector DB)
      if (typeAllowed('document')) {
        const docs = vectorStore.listDocuments(fId);
        for (const doc of docs) {
          if (docFilter && !docFilter.has(doc.id)) continue;
          totalDocuments++;
          sourceCounts.document++;
          chunks.push(...this.buildChunksForCustomDoc(doc, fName));
        }
      }

      // If filtering specifically to custom document IDs, skip unrelated operational tables unless their ID is requested
      const [machines, production, maintenance, incidents, workOrders, sops, dq] = await Promise.all([
        supabaseAdapter.getMachines(fId),
        supabaseAdapter.getProduction(fId),
        supabaseAdapter.getMaintenance(fId),
        supabaseAdapter.getIncidents(fId),
        supabaseAdapter.getWorkOrders(fId),
        supabaseAdapter.getSOPs(fId),
        supabaseAdapter.getDataQuality(fId),
      ]);

      // 1. SOPs
      if (typeAllowed('sop')) {
        for (const sop of sops) {
          if (docFilter && !docFilter.has(sop.sop_id) && !docFilter.has(sop.id)) continue;
          totalDocuments++;
          sourceCounts.sop++;
          const safetyText = sop.safety_precautions.map((p, i) => `${i + 1}. ${p}`).join('\n');
          const stepsText = sop.steps.map((s, i) => `Step ${i + 1}: ${s}`).join('\n');

          chunks.push(
            this.makeChunk({
              id: `sop:${sop.sop_id}:safety`,
              sourceType: 'sop',
              sourceId: sop.sop_id,
              factoryId: fId,
              factoryName: fName,
              documentName: `${sop.sop_id} — ${sop.title}`,
              pageNumber: 1,
              title: sop.title,
              section: 'Metadata & Safety Precautions',
              content:
                `Factory: ${fName} (${fId})\nSOP ID: ${sop.sop_id} (${sop.version})\n` +
                `Category: ${sop.category}\nMachine Type: ${sop.machine_type}\n` +
                `Target Audience: ${sop.target_audience}\nAuthor: ${sop.author}\n` +
                `Last Updated: ${sop.last_updated}\n` +
                `Mandatory Safety Precautions:\n${safetyText || 'None listed.'}`,
              updatedAt: sop.last_updated,
            })
          );

          const stepChunks = chunkExtractedPages([{ pageNumber: 1, text: stepsText }], {
            chunkSize: DEFAULT_CHUNK_SIZE,
            chunkOverlap: DEFAULT_CHUNK_OVERLAP,
          });
          stepChunks.forEach((sc, idx) => {
            chunks.push(
              this.makeChunk({
                id: `sop:${sop.sop_id}:steps:${idx + 1}`,
                sourceType: 'sop',
                sourceId: sop.sop_id,
                factoryId: fId,
                factoryName: fName,
                documentName: `${sop.sop_id} — ${sop.title}`,
                pageNumber: 1,
                title: sop.title,
                section:
                  stepChunks.length > 1
                    ? `Procedural Steps (Part ${idx + 1}/${stepChunks.length})`
                    : 'Procedural Steps',
                content:
                  `Factory: ${fName} (${fId})\nSOP ID: ${sop.sop_id} | Machine Type: ${sop.machine_type}\n` +
                  `Procedural Execution Steps:\n${sc.text}`,
                updatedAt: sop.last_updated,
              })
            );
          });
        }
      }

      if (docFilter) continue; // skip non-document operational records when specific doc IDs are selected

      // 2. Machines
      if (typeAllowed('machine')) {
        for (const m of machines) {
          totalDocuments++;
          sourceCounts.machine++;
          chunks.push(
            this.makeChunk({
              id: `machine:${m.machine_id}`,
              sourceType: 'machine',
              sourceId: m.machine_id,
              factoryId: fId,
              factoryName: fName,
              machineId: m.machine_id,
              documentName: `Machine Telemetry (${m.machine_id})`,
              title: `${m.machine_id} — ${m.name}`,
              section: `Line: ${m.line} (${m.status.toUpperCase()})`,
              content:
                `Factory: ${fName} (${fId})\nMachine ID: ${m.machine_id}\nName: ${m.name}\n` +
                `Type: ${m.type}\nProduction Line: ${m.line}\nStatus: ${m.status}\n` +
                `OEE: ${m.oee}%\nHealth Score: ${m.health_score}/100\n` +
                `Telemetry — Temperature: ${m.temperature_c}°C, Vibration: ${m.vibration_mms} mm/s, ` +
                `Pressure: ${m.pressure_bar} bar, Speed: ${m.speed_rpm} RPM\n` +
                `Assigned Operator: ${m.operator}\nInstalled: ${m.install_date}\nLast Service: ${m.last_service_date}`,
              updatedAt: m.last_service_date,
            })
          );
        }
      }

      // 3. Incidents
      if (typeAllowed('incident')) {
        for (const inc of incidents) {
          totalDocuments++;
          sourceCounts.incident++;
          chunks.push(
            this.makeChunk({
              id: `incident:${inc.incident_id}`,
              sourceType: 'incident',
              sourceId: inc.incident_id,
              factoryId: fId,
              factoryName: fName,
              machineId: inc.machine_id,
              documentName: `Incident Log (${inc.incident_id})`,
              title: `${inc.incident_id} — ${inc.title}`,
              section: `Severity: ${inc.severity} | Status: ${inc.status}`,
              content:
                `Factory: ${fName} (${fId})\nIncident ID: ${inc.incident_id}\nMachine ID: ${inc.machine_id}\n` +
                `Title: ${inc.title}\nSeverity: ${inc.severity}\nStatus: ${inc.status}\n` +
                `Description: ${inc.description}\nReported By: ${inc.reported_by}\nReported At: ${inc.reported_at}` +
                (inc.root_cause ? `\nRoot Cause: ${inc.root_cause}` : '') +
                (inc.resolution_notes ? `\nResolution Notes: ${inc.resolution_notes}` : '') +
                (inc.resolved_at ? `\nResolved At: ${inc.resolved_at}` : ''),
              updatedAt: inc.resolved_at || inc.reported_at,
            })
          );
        }
      }

      // 4. Work Orders
      if (typeAllowed('work_order')) {
        for (const wo of workOrders) {
          totalDocuments++;
          sourceCounts.work_order++;
          chunks.push(
            this.makeChunk({
              id: `work_order:${wo.work_order_id}`,
              sourceType: 'work_order',
              sourceId: wo.work_order_id,
              factoryId: fId,
              factoryName: fName,
              machineId: wo.machine_id,
              documentName: `Work Order (${wo.work_order_id})`,
              title: `${wo.work_order_id} — ${wo.title}`,
              section: `Priority: ${wo.priority} | Status: ${wo.status}`,
              content:
                `Factory: ${fName} (${fId})\nWork Order ID: ${wo.work_order_id}\nMachine ID: ${wo.machine_id}\n` +
                `Title: ${wo.title}\nPriority: ${wo.priority}\nStatus: ${wo.status}\n` +
                `Assigned Technician: ${wo.assigned_to}\nDue Date: ${wo.due_date}\nCreated At: ${wo.created_at}\n` +
                `Estimated Hours: ${wo.estimated_hours}` +
                (wo.actual_hours !== undefined ? `\nActual Hours: ${wo.actual_hours}` : '') +
                (wo.parts_required ? `\nParts Required: ${wo.parts_required}` : '') +
                (wo.completed_at ? `\nCompleted At: ${wo.completed_at}` : ''),
              updatedAt: wo.completed_at || wo.created_at,
            })
          );
        }
      }

      // 5. Maintenance Records
      if (typeAllowed('maintenance')) {
        for (const rec of maintenance) {
          totalDocuments++;
          sourceCounts.maintenance++;
          chunks.push(
            this.makeChunk({
              id: `maintenance:${rec.id}`,
              sourceType: 'maintenance',
              sourceId: rec.id,
              factoryId: fId,
              factoryName: fName,
              machineId: rec.machine_id,
              documentName: `Maintenance Log (${rec.id})`,
              title: `${rec.type} Maintenance — ${rec.machine_id}`,
              section: `Status: ${rec.status}`,
              content:
                `Factory: ${fName} (${fId})\nMaintenance ID: ${rec.id}\nMachine ID: ${rec.machine_id}\n` +
                `Type: ${rec.type}\nStatus: ${rec.status}\nScheduled Date: ${rec.scheduled_date}\n` +
                (rec.completed_date ? `Completed Date: ${rec.completed_date}\n` : '') +
                `Technician: ${rec.technician}\nDescription: ${rec.description}\n` +
                `Cost: $${rec.cost_usd.toLocaleString()}\nDowntime Hours: ${rec.downtime_hours}h`,
              updatedAt: rec.completed_date || rec.scheduled_date,
            })
          );
        }
      }

      // 6. Production Summaries
      if (typeAllowed('production') && production.length > 0) {
        const byShift = new Map<string, { target: number; actual: number; defect: number; scrap: number; count: number; cycleSum: number }>();
        const byMachine = new Map<string, { target: number; actual: number; defect: number; scrap: number; count: number; cycleSum: number }>();

        for (const p of production) {
          const s = byShift.get(p.shift) || { target: 0, actual: 0, defect: 0, scrap: 0, count: 0, cycleSum: 0 };
          s.target += p.target_units;
          s.actual += p.actual_units;
          s.defect += p.defective_units;
          s.scrap += p.scrap_kg;
          s.cycleSum += p.cycle_time_sec;
          s.count++;
          byShift.set(p.shift, s);

          const m = byMachine.get(p.machine_id) || { target: 0, actual: 0, defect: 0, scrap: 0, count: 0, cycleSum: 0 };
          m.target += p.target_units;
          m.actual += p.actual_units;
          m.defect += p.defective_units;
          m.scrap += p.scrap_kg;
          m.cycleSum += p.cycle_time_sec;
          m.count++;
          byMachine.set(p.machine_id, m);
        }

        for (const [shift, agg] of byShift.entries()) {
          totalDocuments++;
          sourceCounts.production++;
          const attainment = agg.target > 0 ? ((agg.actual / agg.target) * 100).toFixed(1) : '0.0';
          const defectRate = agg.actual > 0 ? ((agg.defect / agg.actual) * 100).toFixed(2) : '0.00';
          chunks.push(
            this.makeChunk({
              id: `production:${fId}:shift:${shift}`,
              sourceType: 'production',
              sourceId: `PROD-${factory.factory_code}-${shift.toUpperCase()}`,
              factoryId: fId,
              factoryName: fName,
              documentName: `Production Summary (${shift} Shift)`,
              title: `${fName} — ${shift} Shift Production Summary`,
              section: 'Aggregated Shift Output',
              content:
                `Factory: ${fName} (${fId})\nShift: ${shift}\nRuns Logged: ${agg.count}\n` +
                `Target Units: ${agg.target.toLocaleString()}\nActual Units: ${agg.actual.toLocaleString()} (${attainment}% attainment)\n` +
                `Defective Units: ${agg.defect.toLocaleString()} (${defectRate}% defect rate)\n` +
                `Total Scrap: ${agg.scrap.toFixed(1)} kg\nAverage Cycle Time: ${(agg.cycleSum / agg.count).toFixed(1)} sec`,
            })
          );
        }

        for (const [machineId, agg] of byMachine.entries()) {
          totalDocuments++;
          sourceCounts.production++;
          const attainment = agg.target > 0 ? ((agg.actual / agg.target) * 100).toFixed(1) : '0.0';
          const defectRate = agg.actual > 0 ? ((agg.defect / agg.actual) * 100).toFixed(2) : '0.00';
          chunks.push(
            this.makeChunk({
              id: `production:${fId}:machine:${machineId}`,
              sourceType: 'production',
              sourceId: `PROD-${machineId}`,
              factoryId: fId,
              factoryName: fName,
              machineId,
              documentName: `Production Summary (${machineId})`,
              title: `Production Summary — ${machineId}`,
              section: 'Machine Output & Quality',
              content:
                `Factory: ${fName} (${fId})\nMachine ID: ${machineId}\nRuns Logged: ${agg.count}\n` +
                `Target Units: ${agg.target.toLocaleString()}\nActual Units: ${agg.actual.toLocaleString()} (${attainment}% attainment)\n` +
                `Defective Units: ${agg.defect.toLocaleString()} (${defectRate}% defect rate)\n` +
                `Total Scrap: ${agg.scrap.toFixed(1)} kg\nAverage Cycle Time: ${(agg.cycleSum / agg.count).toFixed(1)} sec`,
            })
          );
        }
      }

      // 7. Data Quality / IoT Sensors
      if (typeAllowed('data_quality')) {
        for (const sensor of dq) {
          totalDocuments++;
          sourceCounts.data_quality++;
          chunks.push(
            this.makeChunk({
              id: `data_quality:${sensor.id}`,
              sourceType: 'data_quality',
              sourceId: sensor.id,
              factoryId: fId,
              factoryName: fName,
              machineId: sensor.machine_id,
              documentName: `Sensor Report (${sensor.id})`,
              title: `Sensor Health — ${sensor.sensor_name}`,
              section: `Status: ${sensor.status}`,
              content:
                `Factory: ${fName} (${fId})\nSensor ID: ${sensor.id}\nSensor Name: ${sensor.sensor_name}\n` +
                `Machine ID: ${sensor.machine_id}\nStatus: ${sensor.status}\n` +
                `Uptime: ${sensor.uptime_percentage}%\nData Completeness: ${sensor.data_completeness_pct}%\n` +
                `Latency: ${sensor.latency_ms} ms\nAnomalies Detected: ${sensor.anomalies_detected}\n` +
                `Last Sync: ${sensor.last_sync}`,
              updatedAt: sensor.last_sync,
            })
          );
        }
      }
    }

    return { chunks, sourceCounts, totalDocuments };
  }

  private async ensureEmbeddings(chunks: InternalChunk[], force = false): Promise<{ embeddedNow: number }> {
    const missing: InternalChunk[] = [];
    const seenHashes = new Set<string>();

    for (const chunk of chunks) {
      if (seenHashes.has(chunk.contentHash)) continue;
      if (force || !vectorStore.hasVector(chunk.contentHash, EMBEDDING_MODEL)) {
        seenHashes.add(chunk.contentHash);
        missing.push(chunk);
      }
    }

    if (missing.length === 0) {
      return { embeddedNow: 0 };
    }

    const ai = getGeminiClient();
    const toPersist: Array<{ hash: string; embeddingModel: string; vector: number[] }> = [];
    let embeddedNow = 0;

    // gemini-embedding-2 combines multiple parts in one embedContent call into a single multimodal vector,
    // so we embed each chunk individually with bounded concurrency for true per-chunk vectors.
    const concurrency = 8;
    for (let i = 0; i < missing.length; i += concurrency) {
      const slice = missing.slice(i, i + concurrency);
      const settled = await Promise.all(
        slice.map(async chunk => {
          const text = `${chunk.title} — ${chunk.section}\n${chunk.content}`;
          const result = await withRetry(() =>
            ai.models.embedContent({
              model: EMBEDDING_MODEL,
              contents: [text],
            })
          );
          return { chunk, vector: result.embeddings?.[0]?.values };
        })
      );

      for (const item of settled) {
        if (item.vector && Array.isArray(item.vector) && item.vector.length > 0) {
          toPersist.push({
            hash: item.chunk.contentHash,
            embeddingModel: EMBEDDING_MODEL,
            vector: item.vector,
          });
          embeddedNow++;
        }
      }
    }

    if (toPersist.length > 0) {
      vectorStore.setVectors(toPersist);
    }

    return { embeddedNow };
  }

  private async embedQueryText(query: string): Promise<number[]> {
    const ai = getGeminiClient();
    const result = await withRetry(() =>
      ai.models.embedContent({
        model: EMBEDDING_MODEL,
        contents: [query],
      })
    );
    const vector = result.embeddings?.[0]?.values;
    if (!vector || vector.length === 0) {
      throw new Error('Embedding model returned an empty vector for the query.');
    }
    return vector;
  }

  private computeLexicalScores(query: string, chunks: InternalChunk[]): Map<string, number> {
    const queryTokens = tokenize(query);
    const scores = new Map<string, number>();
    if (queryTokens.length === 0 || chunks.length === 0) {
      return scores;
    }

    const df = new Map<string, number>();
    let totalLen = 0;
    for (const chunk of chunks) {
      totalLen += chunk.tokens.length;
      const seen = new Set(chunk.tokens);
      for (const t of seen) {
        df.set(t, (df.get(t) || 0) + 1);
      }
    }

    const avgLen = totalLen / Math.max(chunks.length, 1);
    const k1 = 1.5;
    const b = 0.75;
    const lowerQuery = query.toLowerCase();

    let maxScore = 0;
    for (const chunk of chunks) {
      let score = 0;
      const docLen = Math.max(chunk.tokens.length, 1);

      for (const qt of queryTokens) {
        const freq = chunk.termFreq.get(qt) || 0;
        if (freq > 0) {
          const docFreq = df.get(qt) || 0;
          const idf = Math.log(1 + (chunks.length - docFreq + 0.5) / (docFreq + 0.5));
          const tfNorm = (freq * (k1 + 1)) / (freq + k1 * (1 - b + b * (docLen / avgLen)));
          score += idf * tfNorm;
        }
      }

      if (chunk.sourceId && lowerQuery.includes(chunk.sourceId.toLowerCase())) {
        score += 6.0;
      }
      if (chunk.machineId && lowerQuery.includes(chunk.machineId.toLowerCase())) {
        score += 4.5;
      }

      if (score > maxScore) maxScore = score;
      scores.set(chunk.id, score);
    }

    // Only normalize if there were meaningful token matches
    if (maxScore > 0) {
      for (const [id, s] of scores.entries()) {
        scores.set(id, s / maxScore);
      }
    }
    return scores;
  }

  public async getStatus(factoryId: string | null): Promise<RAGIndexStatus> {
    const scopeKey = factoryId || 'ALL';
    const { chunks, sourceCounts, totalDocuments } = await this.buildCorpusChunks(factoryId);
    let embeddedChunks = 0;
    for (const chunk of chunks) {
      if (vectorStore.hasVector(chunk.contentHash, EMBEDDING_MODEL)) {
        embeddedChunks++;
      }
    }

    const storage = vectorStore.getStorageInfo();

    return {
      factory_id: factoryId,
      total_documents: totalDocuments,
      total_chunks: chunks.length,
      embedded_chunks: embeddedChunks,
      coverage_pct: chunks.length > 0 ? Math.round((embeddedChunks / chunks.length) * 100) : 100,
      source_counts: sourceCounts,
      embedding_model: EMBEDDING_MODEL,
      generation_model: GENERATION_MODEL,
      last_indexed_at: vectorStore.getLastIndexedAt(scopeKey),
      api_key_configured: Boolean(process.env.GEMINI_API_KEY && process.env.GEMINI_API_KEY.trim()),
      dirty: this.scopeDirty.has(scopeKey) || embeddedChunks < chunks.length,
      storage_backend: storage.backend,
      total_persistent_vectors: storage.vectors_count,
      default_chunk_size: DEFAULT_CHUNK_SIZE,
      default_chunk_overlap: DEFAULT_CHUNK_OVERLAP,
    };
  }

  public async reindex(
    factoryId: string | null,
    force = false
  ): Promise<RAGIndexStatus & { newly_embedded: number; duration_ms: number }> {
    const started = Date.now();
    const scopeKey = factoryId || 'ALL';
    const { chunks } = await this.buildCorpusChunks(factoryId);
    const { embeddedNow } = await this.ensureEmbeddings(chunks, force);

    const now = new Date().toISOString();
    vectorStore.setLastIndexedAt(scopeKey, now);
    this.scopeDirty.delete(scopeKey);

    // Mark custom documents in scope as indexed if all chunks are present
    const docs = vectorStore.listDocuments(factoryId);
    for (const doc of docs) {
      vectorStore.upsertDocument({
        ...doc,
        status: 'indexed',
        error_message: null,
        last_indexed_at: now,
      });
    }

    const status = await this.getStatus(factoryId);
    return {
      ...status,
      newly_embedded: embeddedNow,
      duration_ms: Date.now() - started,
    };
  }

  private async runHybridRetrieval(params: {
    query: string;
    factoryId: string | null;
    topK?: number;
    sourceTypes?: RAGSourceType[];
    documentIds?: string[];
  }): Promise<{
    citations: RAGCitation[];
    totalChunksSearched: number;
    totalDocuments: number;
    newlyEmbedded: number;
    retrievalMs: number;
  }> {
    const retrievalStart = Date.now();
    const topK = Math.min(Math.max(params.topK || DEFAULT_TOP_K, 1), 15);
    const scopeKey = params.factoryId || 'ALL';

    const { chunks, totalDocuments } = await this.buildCorpusChunks(
      params.factoryId,
      params.sourceTypes,
      params.documentIds
    );

    if (chunks.length === 0) {
      return {
        citations: [],
        totalChunksSearched: 0,
        totalDocuments: 0,
        newlyEmbedded: 0,
        retrievalMs: Date.now() - retrievalStart,
      };
    }

    const [{ embeddedNow }, queryVector] = await Promise.all([
      this.ensureEmbeddings(chunks, false),
      this.embedQueryText(params.query),
    ]);

    if (embeddedNow > 0 || !vectorStore.getLastIndexedAt(scopeKey)) {
      const now = new Date().toISOString();
      vectorStore.setLastIndexedAt(scopeKey, now);
      this.scopeDirty.delete(scopeKey);
      // Mark custom documents in this scope as indexed once embeddings succeed
      const docs = vectorStore.listDocuments(params.factoryId);
      for (const doc of docs) {
        if (doc.status !== 'indexed') {
          vectorStore.upsertDocument({
            ...doc,
            status: 'indexed',
            error_message: null,
            last_indexed_at: now,
          });
        }
      }
    }

    const lexicalScores = this.computeLexicalScores(params.query, chunks);

    const ranked = chunks.map(chunk => {
      const vector = vectorStore.getVector(chunk.contentHash, EMBEDDING_MODEL);
      const rawVectorScore = vector ? cosineSimilarity(queryVector, vector) : 0;
      const vectorScore = Math.max(0, Math.min(1, rawVectorScore));
      const lexicalScore = lexicalScores.get(chunk.id) || 0;
      // Weighted hybrid score (65% dense semantic + 35% BM25-lite lexical)
      const score = vectorScore * 0.65 + lexicalScore * 0.35;

      return { chunk, score, vectorScore, lexicalScore };
    });

    ranked.sort((a, b) => b.score - a.score);

    const citations: RAGCitation[] = ranked.slice(0, topK).map((entry, idx) => ({
      ref: `S${idx + 1}`,
      id: entry.chunk.id,
      sourceType: entry.chunk.sourceType,
      sourceId: entry.chunk.sourceId,
      factoryId: entry.chunk.factoryId,
      factoryName: entry.chunk.factoryName,
      machineId: entry.chunk.machineId,
      documentName: entry.chunk.documentName,
      pageNumber: entry.chunk.pageNumber,
      title: entry.chunk.title,
      section: entry.chunk.section,
      content: entry.chunk.content,
      excerpt:
        entry.chunk.content.length > 260
          ? `${entry.chunk.content.slice(0, 260).trim()}...`
          : entry.chunk.content,
      updatedAt: entry.chunk.updatedAt,
      score: Math.round(entry.score * 1000) / 1000,
      vectorScore: Math.round(entry.vectorScore * 1000) / 1000,
      lexicalScore: Math.round(entry.lexicalScore * 1000) / 1000,
    }));

    return {
      citations,
      totalChunksSearched: chunks.length,
      totalDocuments,
      newlyEmbedded: embeddedNow,
      retrievalMs: Date.now() - retrievalStart,
    };
  }

  public async search(params: {
    query: string;
    factoryId: string | null;
    topK?: number;
    sourceTypes?: RAGSourceType[];
    documentIds?: string[];
  }): Promise<RAGSearchResponse> {
    const result = await this.runHybridRetrieval(params);
    return {
      query: params.query,
      results: result.citations,
      stats: {
        factory_scope: params.factoryId || 'ALL_FACTORIES',
        total_documents: result.totalDocuments,
        total_chunks_searched: result.totalChunksSearched,
        newly_embedded: result.newlyEmbedded,
        retrieval_ms: result.retrievalMs,
        embedding_model: EMBEDDING_MODEL,
      },
    };
  }

  public async query(params: {
    query: string;
    factoryId: string | null;
    factoryName?: string | null;
    userId?: string;
    userRole: UserRole;
    topK?: number;
    sourceTypes?: RAGSourceType[];
    documentIds?: string[];
    history?: Array<{ role: 'user' | 'assistant'; content: string }>;
  }): Promise<RAGQueryResponse> {
    const totalStart = Date.now();
    const retrieval = await this.runHybridRetrieval({
      query: params.query,
      factoryId: params.factoryId,
      topK: params.topK || DEFAULT_TOP_K,
      sourceTypes: params.sourceTypes,
      documentIds: params.documentIds,
    });

    if (retrieval.citations.length === 0) {
      const response: RAGQueryResponse = {
        answer:
          'This information is not available because no matching documents or records are currently indexed under your selected filters. Please upload relevant PDF, DOCX, TXT, or CSV documents in the Knowledge Base tab or enable additional source types.',
        citations: [],
        followUpQuestions: [
          'Which machines currently have warnings or open incidents?',
          'Summarize the active SOP safety precautions for this plant.',
        ],
        grounded: false,
        noRelevantContext: true,
        stats: {
          factory_scope: params.factoryId || 'ALL_FACTORIES',
          total_documents: retrieval.totalDocuments,
          total_chunks_searched: retrieval.totalChunksSearched,
          newly_embedded: retrieval.newlyEmbedded,
          retrieval_ms: retrieval.retrievalMs,
          generation_ms: 0,
          total_ms: Date.now() - totalStart,
          embedding_model: EMBEDDING_MODEL,
          generation_model: GENERATION_MODEL,
        },
      };
      return response;
    }

    // Check similarity threshold so unrelated queries do not trigger hallucinated answers
    const best = retrieval.citations[0];
    const hasRelevantMatch =
      best.vectorScore >= MIN_VECTOR_RELEVANCE || best.score >= MIN_HYBRID_RELEVANCE;

    if (!hasRelevantMatch) {
      return {
        answer:
          'The requested information is not available in the uploaded documents or factory records. No retrieved passages met the minimum relevance threshold for this question.',
        citations: retrieval.citations.slice(0, 3),
        followUpQuestions: [
          'Summarize the uploaded documents currently available.',
          'Which SOPs and safety procedures are indexed for this plant?',
        ],
        grounded: false,
        noRelevantContext: true,
        stats: {
          factory_scope: params.factoryId || 'ALL_FACTORIES',
          total_documents: retrieval.totalDocuments,
          total_chunks_searched: retrieval.totalChunksSearched,
          newly_embedded: retrieval.newlyEmbedded,
          retrieval_ms: retrieval.retrievalMs,
          generation_ms: 0,
          total_ms: Date.now() - totalStart,
          embedding_model: EMBEDDING_MODEL,
          generation_model: GENERATION_MODEL,
        },
      };
    }

    const contextBlock = retrieval.citations
      .map(c => {
        const docRef = c.documentName || c.title;
        const pageRef = c.pageNumber ? ` | PAGE=${c.pageNumber}` : '';
        return (
          `[${c.ref}] DOCUMENT="${docRef}"${pageRef} | SOURCE_TYPE=${c.sourceType.toUpperCase()} | SOURCE_ID=${c.sourceId} ` +
          `| FACTORY=${c.factoryName} (${c.factoryId})` +
          (c.machineId ? ` | MACHINE=${c.machineId}` : '') +
          ` | SECTION=${c.section} | VECTOR_SIM=${Math.round(c.vectorScore * 100)}% | HYBRID=${Math.round(c.score * 100)}%\n${c.content}`
        );
      })
      .join('\n\n---\n\n');

    const recentHistory = (params.history || [])
      .slice(-4)
      .map(m => `${m.role === 'user' ? 'User' : 'Assistant'}: ${m.content.slice(0, 600)}`)
      .join('\n');

    const scopeDescription = params.factoryId
      ? `${params.factoryName || params.factoryId} (${params.factoryId})`
      : 'Global Multi-Factory Console (all authorized factories)';

    const systemInstruction = [
      V04_SYSTEM_INSTRUCTION,
      `Current User Role: ${formatRoleLabel(params.userRole)}.`,
      `Authorized Plant Scope: ${scopeDescription}.`,
      'CITATION & FORMATTING RULES:',
      '1. Cite every factual claim inline using exact bracket tags like [S1], [S2], including document name and page number when available (e.g., "apex_escalation_playbook.md, Page 1 [S1]").',
      '2. Whenever referencing an SOP, maintenance task, or safety hazard, clearly highlight any Mandatory Safety Precautions.',
      '3. If the context does not contain the answer, respond strictly that the information is not available in the uploaded documents and set `grounded` to false and `noRelevantContext` to true.',
      '4. Format `answer` in clean, concise Markdown. Do NOT append a separate bibliography or "Sources:" section because the UI renders interactive source cards.',
      '5. Provide 2-3 concise `followUpQuestions` supported by the retrieved context.',
    ].join('\n');

    const userPrompt = [
      recentHistory ? `RECENT CONVERSATION:\n${recentHistory}\n` : '',
      `RETRIEVED CONTEXT (TOP ${retrieval.citations.length} CHUNKS):\n${contextBlock}\n`,
      `USER QUESTION:\n${params.query}`,
    ]
      .filter(Boolean)
      .join('\n');

    const genStart = Date.now();
    const ai = getGeminiClient();

    const response = await withRetry(() =>
      ai.models.generateContent({
        model: GENERATION_MODEL,
        contents: userPrompt,
        config: {
          systemInstruction,
          thinkingConfig: { thinkingLevel: ThinkingLevel.LOW },
          responseMimeType: 'application/json',
          responseSchema: {
            type: Type.OBJECT,
            properties: {
              answer: {
                type: Type.STRING,
                description:
                  'Simple, accurate Markdown answer strictly grounded in retrieved context with inline [S1] tags and document/page references.',
              },
              followUpQuestions: {
                type: Type.ARRAY,
                items: { type: Type.STRING },
                description: '2 to 3 concise follow-up questions supported by the context.',
              },
              grounded: {
                type: Type.BOOLEAN,
                description: 'True only if the retrieved context clearly contained the answer.',
              },
              noRelevantContext: {
                type: Type.BOOLEAN,
                description: 'True if the retrieved context did NOT contain the answer to the user question.',
              },
            },
            required: ['answer', 'followUpQuestions', 'grounded', 'noRelevantContext'],
          },
        },
      })
    );

    const generationMs = Date.now() - genStart;
    const rawText = (response.text || '').trim();

    let parsed: {
      answer: string;
      followUpQuestions: string[];
      grounded: boolean;
      noRelevantContext: boolean;
    };
    try {
      parsed = JSON.parse(rawText);
    } catch {
      parsed = {
        answer:
          rawText ||
          'Unable to generate a grounded response from the retrieved documents.',
        followUpQuestions: [],
        grounded: false,
        noRelevantContext: true,
      };
    }

    const result: RAGQueryResponse = {
      answer: parsed.answer,
      citations: retrieval.citations,
      followUpQuestions: Array.isArray(parsed.followUpQuestions)
        ? parsed.followUpQuestions.slice(0, 3)
        : [],
      grounded: typeof parsed.grounded === 'boolean' ? parsed.grounded : true,
      noRelevantContext: Boolean(parsed.noRelevantContext),
      stats: {
        factory_scope: params.factoryId || 'ALL_FACTORIES',
        total_documents: retrieval.totalDocuments,
        total_chunks_searched: retrieval.totalChunksSearched,
        newly_embedded: retrieval.newlyEmbedded,
        retrieval_ms: retrieval.retrievalMs,
        generation_ms: generationMs,
        total_ms: Date.now() - totalStart,
        embedding_model: EMBEDDING_MODEL,
        generation_model: GENERATION_MODEL,
      },
    };

    // Persist conversation turn server-side when userId is provided
    if (params.userId) {
      const nowIso = new Date().toISOString();
      vectorStore.appendChatMessages(params.userId, params.factoryId, [
        {
          id: `msg-u-${Date.now()}`,
          role: 'user',
          content: params.query,
          timestamp: nowIso,
        },
        {
          id: `msg-a-${Date.now() + 1}`,
          role: 'assistant',
          content: result.answer,
          timestamp: nowIso,
          citations: result.citations,
          followUpQuestions: result.followUpQuestions,
          grounded: result.grounded,
          noRelevantContext: result.noRelevantContext,
          stats: result.stats,
        },
      ]);
    }

    return result;
  }
}

export const ragEngine = new FactoryOpsRAGEngine();
export { formatGeminiError };
