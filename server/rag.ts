import crypto from 'crypto';
import { ThinkingLevel, Type } from '@google/genai';
import {
  EMBEDDING_MODEL,
  GENERATION_MODEL,
  formatGeminiError,
  getGeminiClient,
  withRetry,
} from './gemini.ts';
import { supabaseAdapter } from './supabase.ts';
import type {
  RAGChunk,
  RAGCitation,
  RAGCustomDocument,
  RAGIndexStatus,
  RAGQueryResponse,
  RAGSearchResponse,
  RAGSourceType,
  UserRole,
} from '../src/types/index.ts';

interface StoredEmbedding {
  hash: string;
  vector: number[];
}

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
]);

const CHUNK_CHAR_LIMIT = 900;
const CHUNK_OVERLAP = 150;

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

function splitIntoOverlappingChunks(text: string, maxChars = CHUNK_CHAR_LIMIT, overlap = CHUNK_OVERLAP): string[] {
  const cleaned = text.replace(/\r\n/g, '\n').trim();
  if (!cleaned) return [];
  if (cleaned.length <= maxChars) return [cleaned];

  const chunks: string[] = [];
  let start = 0;

  while (start < cleaned.length) {
    let end = Math.min(start + maxChars, cleaned.length);
    if (end < cleaned.length) {
      // Try to snap cleanly to a paragraph, newline, or sentence boundary
      const windowSlice = cleaned.slice(start, end);
      const lastBreak = Math.max(
        windowSlice.lastIndexOf('\n\n'),
        windowSlice.lastIndexOf('\n'),
        windowSlice.lastIndexOf('. ')
      );
      if (lastBreak > maxChars * 0.45) {
        end = start + lastBreak + 1;
      }
    }

    const slice = cleaned.slice(start, end).trim();
    if (slice) chunks.push(slice);
    if (end >= cleaned.length) break;
    start = Math.max(0, end - overlap);
  }

  return chunks;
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
  // Custom uploaded/added documents per factory
  private customDocuments: Map<string, RAGCustomDocument[]> = new Map();
  // Embedding cache keyed by chunk content hash so identical content is embedded once
  private embeddingCache: Map<string, StoredEmbedding> = new Map();
  // Last indexed timestamp per scope key ('ALL' or factoryId)
  private lastIndexedAt: Map<string, string> = new Map();
  // Track corpus dirty flag per scope key
  private scopeDirty: Set<string> = new Set();

  constructor() {
    this.seedInitialCustomDocs();
  }

  private seedInitialCustomDocs() {
    const initialDocs: RAGCustomDocument[] = [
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
        chunk_count: 1,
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
        chunk_count: 1,
      },
    ];

    for (const doc of initialDocs) {
      const list = this.customDocuments.get(doc.factory_id) || [];
      list.push(doc);
      this.customDocuments.set(doc.factory_id, list);
    }
  }

  public invalidateFactory(factoryId?: string | null) {
    if (factoryId) {
      this.scopeDirty.add(factoryId);
    }
    this.scopeDirty.add('ALL');
  }

  public getCustomDocuments(factoryId: string | null): RAGCustomDocument[] {
    if (!factoryId) {
      const all: RAGCustomDocument[] = [];
      for (const list of this.customDocuments.values()) {
        all.push(...list);
      }
      return all.sort((a, b) => b.created_at.localeCompare(a.created_at));
    }
    return [...(this.customDocuments.get(factoryId) || [])].sort((a, b) =>
      b.created_at.localeCompare(a.created_at)
    );
  }

  public addCustomDocument(params: {
    factoryId: string;
    title: string;
    category: string;
    content: string;
    filename?: string;
    uploadedBy: string;
  }): RAGCustomDocument {
    const cleanContent = params.content.trim();
    const parts = splitIntoOverlappingChunks(cleanContent);
    const doc: RAGCustomDocument = {
      id: `DOC-${Date.now()}-${Math.floor(Math.random() * 1000)}`,
      factory_id: params.factoryId,
      title: params.title.trim(),
      category: params.category.trim() || 'Knowledge Document',
      filename: params.filename?.trim() || undefined,
      content: cleanContent,
      uploaded_by: params.uploadedBy,
      created_at: new Date().toISOString(),
      chunk_count: parts.length || 1,
    };

    const existing = this.customDocuments.get(params.factoryId) || [];
    existing.unshift(doc);
    this.customDocuments.set(params.factoryId, existing);
    this.invalidateFactory(params.factoryId);
    return doc;
  }

  public deleteCustomDocument(id: string, factoryId: string | null, isSuperAdmin: boolean): boolean {
    if (isSuperAdmin && !factoryId) {
      for (const [fId, list] of this.customDocuments.entries()) {
        const idx = list.findIndex(d => d.id === id);
        if (idx !== -1) {
          list.splice(idx, 1);
          this.invalidateFactory(fId);
          return true;
        }
      }
      return false;
    }

    if (!factoryId) return false;
    const list = this.customDocuments.get(factoryId) || [];
    const idx = list.findIndex(d => d.id === id);
    if (idx === -1) return false;
    list.splice(idx, 1);
    this.invalidateFactory(factoryId);
    return true;
  }

  private makeChunk(input: {
    id: string;
    sourceType: RAGSourceType;
    sourceId: string;
    factoryId: string;
    factoryName: string;
    machineId?: string;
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
    allowedSourceTypes?: RAGSourceType[]
  ): Promise<{ chunks: InternalChunk[]; sourceCounts: Record<RAGSourceType, number>; totalDocuments: number }> {
    const allFactories = await supabaseAdapter.getFactories();
    const targetFactories = factoryId
      ? allFactories.filter(f => f.id === factoryId)
      : allFactories;

    const factoryNameMap = new Map<string, string>();
    for (const f of allFactories) {
      factoryNameMap.set(f.id, f.name);
    }

    const typeAllowed = (t: RAGSourceType) =>
      !allowedSourceTypes || allowedSourceTypes.length === 0 || allowedSourceTypes.includes(t);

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

      const [machines, production, maintenance, incidents, workOrders, sops, dq] = await Promise.all([
        supabaseAdapter.getMachines(fId),
        supabaseAdapter.getProduction(fId),
        supabaseAdapter.getMaintenance(fId),
        supabaseAdapter.getIncidents(fId),
        supabaseAdapter.getWorkOrders(fId),
        supabaseAdapter.getSOPs(fId),
        supabaseAdapter.getDataQuality(fId),
      ]);

      // 1. SOPs (chunked by overview, safety precautions, and steps)
      if (typeAllowed('sop')) {
        for (const sop of sops) {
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

          const stepChunks = splitIntoOverlappingChunks(stepsText);
          stepChunks.forEach((sc, idx) => {
            chunks.push(
              this.makeChunk({
                id: `sop:${sop.sop_id}:steps:${idx + 1}`,
                sourceType: 'sop',
                sourceId: sop.sop_id,
                factoryId: fId,
                factoryName: fName,
                title: sop.title,
                section: stepChunks.length > 1 ? `Procedural Steps (Part ${idx + 1}/${stepChunks.length})` : 'Procedural Steps',
                content:
                  `Factory: ${fName} (${fId})\nSOP ID: ${sop.sop_id} | Machine Type: ${sop.machine_type}\n` +
                  `Procedural Execution Steps:\n${sc}`,
                updatedAt: sop.last_updated,
              })
            );
          });
        }
      }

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

      // 6. Production Summaries (grouped per shift + overall per machine)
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

      // 8. Custom Knowledge Documents
      if (typeAllowed('document')) {
        const docs = this.customDocuments.get(fId) || [];
        for (const doc of docs) {
          totalDocuments++;
          sourceCounts.document++;
          const parts = splitIntoOverlappingChunks(doc.content);
          parts.forEach((part, idx) => {
            chunks.push(
              this.makeChunk({
                id: `document:${doc.id}:${idx + 1}`,
                sourceType: 'document',
                sourceId: doc.id,
                factoryId: fId,
                factoryName: fName,
                title: doc.title,
                section:
                  parts.length > 1
                    ? `${doc.category} (Part ${idx + 1}/${parts.length})`
                    : doc.category,
                content:
                  `Factory: ${fName} (${fId})\nDocument: ${doc.title}\nCategory: ${doc.category}` +
                  (doc.filename ? `\nFile: ${doc.filename}` : '') +
                  `\nUploaded By: ${doc.uploaded_by}\n\n${part}`,
                updatedAt: doc.created_at,
              })
            );
          });
        }
      }
    }

    return { chunks, sourceCounts, totalDocuments };
  }

  private async ensureEmbeddings(chunks: InternalChunk[], force = false): Promise<{ embeddedNow: number }> {
    const missing: InternalChunk[] = [];
    for (const chunk of chunks) {
      if (force || !this.embeddingCache.has(chunk.contentHash)) {
        missing.push(chunk);
      }
    }

    if (missing.length === 0) {
      return { embeddedNow: 0 };
    }

    const ai = getGeminiClient();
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
          this.embeddingCache.set(item.chunk.contentHash, {
            hash: item.chunk.contentHash,
            vector: item.vector,
          });
          embeddedNow++;
        }
      }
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

    // Build IDF across scoped chunks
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

      // Strong boost for exact ID match (e.g., APX-CNC-02, INC-2026-0509, SOP-FRG-501)
      if (chunk.sourceId && lowerQuery.includes(chunk.sourceId.toLowerCase())) {
        score += 6.0;
      }
      if (chunk.machineId && lowerQuery.includes(chunk.machineId.toLowerCase())) {
        score += 4.5;
      }

      if (score > maxScore) maxScore = score;
      scores.set(chunk.id, score);
    }

    // Normalize to 0..1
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
      if (this.embeddingCache.has(chunk.contentHash)) {
        embeddedChunks++;
      }
    }

    return {
      factory_id: factoryId,
      total_documents: totalDocuments,
      total_chunks: chunks.length,
      embedded_chunks: embeddedChunks,
      coverage_pct: chunks.length > 0 ? Math.round((embeddedChunks / chunks.length) * 100) : 100,
      source_counts: sourceCounts,
      embedding_model: EMBEDDING_MODEL,
      generation_model: GENERATION_MODEL,
      last_indexed_at: this.lastIndexedAt.get(scopeKey) || null,
      api_key_configured: Boolean(process.env.GEMINI_API_KEY && process.env.GEMINI_API_KEY.trim()),
      dirty: this.scopeDirty.has(scopeKey),
    };
  }

  public async reindex(factoryId: string | null, force = false): Promise<RAGIndexStatus & { newly_embedded: number; duration_ms: number }> {
    const started = Date.now();
    const scopeKey = factoryId || 'ALL';
    const { chunks } = await this.buildCorpusChunks(factoryId);
    const { embeddedNow } = await this.ensureEmbeddings(chunks, force);

    this.lastIndexedAt.set(scopeKey, new Date().toISOString());
    this.scopeDirty.delete(scopeKey);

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
  }): Promise<{
    citations: RAGCitation[];
    totalChunksSearched: number;
    totalDocuments: number;
    newlyEmbedded: number;
    retrievalMs: number;
  }> {
    const retrievalStart = Date.now();
    const topK = Math.min(Math.max(params.topK || 6, 1), 15);
    const scopeKey = params.factoryId || 'ALL';

    const { chunks, totalDocuments } = await this.buildCorpusChunks(
      params.factoryId,
      params.sourceTypes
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

    if (embeddedNow > 0 || !this.lastIndexedAt.has(scopeKey)) {
      this.lastIndexedAt.set(scopeKey, new Date().toISOString());
      this.scopeDirty.delete(scopeKey);
    }

    const lexicalScores = this.computeLexicalScores(params.query, chunks);

    const ranked = chunks.map(chunk => {
      const cached = this.embeddingCache.get(chunk.contentHash);
      const rawVectorScore = cached ? cosineSimilarity(queryVector, cached.vector) : 0;
      // Clamp negative cosine similarities to 0 for clean percentage display
      const vectorScore = Math.max(0, Math.min(1, rawVectorScore));
      const lexicalScore = lexicalScores.get(chunk.id) || 0;
      // Weighted hybrid score (65% dense semantic + 35% BM25-lite lexical)
      const score = vectorScore * 0.65 + lexicalScore * 0.35;

      return {
        chunk,
        score,
        vectorScore,
        lexicalScore,
      };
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
      title: entry.chunk.title,
      section: entry.chunk.section,
      content: entry.chunk.content,
      excerpt: entry.chunk.content.length > 260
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
    userRole: UserRole;
    topK?: number;
    sourceTypes?: RAGSourceType[];
    history?: Array<{ role: 'user' | 'assistant'; content: string }>;
  }): Promise<RAGQueryResponse> {
    const totalStart = Date.now();
    const retrieval = await this.runHybridRetrieval({
      query: params.query,
      factoryId: params.factoryId,
      topK: params.topK || 6,
      sourceTypes: params.sourceTypes,
    });

    if (retrieval.citations.length === 0) {
      return {
        answer: 'No factory records matched your selected source filters. Try enabling additional sources (SOPs, Machines, Incidents, Work Orders, or Documents) or uploading relevant documentation.',
        citations: [],
        followUpQuestions: [
          'Which machines currently have warnings or open incidents?',
          'Summarize the active SOP safety precautions for this plant.',
        ],
        grounded: false,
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
      .map(
        c =>
          `[${c.ref}] SOURCE_TYPE=${c.sourceType.toUpperCase()} | SOURCE_ID=${c.sourceId} | FACTORY=${c.factoryName} (${c.factoryId})` +
          (c.machineId ? ` | MACHINE=${c.machineId}` : '') +
          ` | SECTION=${c.section} | RELEVANCE=${Math.round(c.score * 100)}%\n${c.content}`
      )
      .join('\n\n---\n\n');

    const recentHistory = (params.history || [])
      .slice(-4)
      .map(m => `${m.role === 'user' ? 'User' : 'Assistant'}: ${m.content.slice(0, 600)}`)
      .join('\n');

    const scopeDescription = params.factoryId
      ? `${params.factoryName || params.factoryId} (${params.factoryId})`
      : 'Global Multi-Factory Console (all authorized factories)';

    const systemInstruction = [
      'You are the FactoryOps RAG Knowledge Assistant for an industrial operations and maintenance platform.',
      `Current User Role: ${formatRoleLabel(params.userRole)}.`,
      `Authorized Plant Scope: ${scopeDescription}.`,
      'STRICT GROUNDING RULES:',
      '1. Answer ONLY using facts explicitly present in the RETRIEVED FACTORY CONTEXT below.',
      '2. Cite every factual claim inline using exact bracket tokens matching the context, such as [S1], [S2], or [S1][S3].',
      '3. Never invent machine readings, SOP steps, costs, work order IDs, incident causes, or dates.',
      '4. If the retrieved context is insufficient to answer part or all of the question, explicitly state what information is missing from the current records.',
      '5. Whenever referencing an SOP, maintenance task, or machine hazard, surface any relevant Mandatory Safety Precautions clearly.',
      '6. Format the `answer` cleanly using concise Markdown (short headings, bullet points, bold IDs/metrics). Do NOT output a separate "Sources:" section at the bottom because the UI renders interactive citation cards.',
      '7. Provide 2-3 practical, domain-specific `followUpQuestions` grounded in the retrieved context.',
      '8. Set `grounded` to true if the answer is substantially supported by the retrieved context, or false if the context lacked the requested information.',
    ].join('\n');

    const userPrompt = [
      recentHistory ? `RECENT CONVERSATION:\n${recentHistory}\n` : '',
      `RETRIEVED FACTORY CONTEXT:\n${contextBlock}\n`,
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
                description: 'Concise Markdown answer strictly grounded in context with inline [S1], [S2] citation tags.',
              },
              followUpQuestions: {
                type: Type.ARRAY,
                items: { type: Type.STRING },
                description: '2 to 3 concise follow-up questions supported by the factory context.',
              },
              grounded: {
                type: Type.BOOLEAN,
                description: 'True if the retrieved context contained sufficient evidence to answer the question.',
              },
            },
            required: ['answer', 'followUpQuestions', 'grounded'],
          },
        },
      })
    );

    const generationMs = Date.now() - genStart;
    const rawText = (response.text || '').trim();

    let parsed: { answer: string; followUpQuestions: string[]; grounded: boolean };
    try {
      parsed = JSON.parse(rawText);
    } catch {
      parsed = {
        answer: rawText || 'Unable to generate a grounded response from the retrieved factory context.',
        followUpQuestions: [],
        grounded: true,
      };
    }

    return {
      answer: parsed.answer,
      citations: retrieval.citations,
      followUpQuestions: Array.isArray(parsed.followUpQuestions)
        ? parsed.followUpQuestions.slice(0, 3)
        : [],
      grounded: typeof parsed.grounded === 'boolean' ? parsed.grounded : true,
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
  }
}

export const ragEngine = new FactoryOpsRAGEngine();
export { formatGeminiError };
