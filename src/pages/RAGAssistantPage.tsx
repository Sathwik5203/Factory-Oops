import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { api } from '../services/api.ts';
import { useAuth } from '../contexts/AuthContext.tsx';
import type {
  RAGChatMessage,
  RAGCitation,
  RAGCustomDocument,
  RAGDocumentStatus,
  RAGIndexStatus,
  RAGSearchResponse,
  RAGSourceType,
} from '../types/index.ts';
import {
  Sparkles,
  Send,
  Search,
  Database,
  BookOpen,
  Cpu,
  AlertTriangle,
  ClipboardList,
  Wrench,
  TrendingUp,
  Activity,
  FileText,
  RefreshCw,
  Upload,
  Trash2,
  ShieldCheck,
  ShieldAlert,
  ChevronRight,
  RotateCcw,
  CheckCircle2,
  AlertCircle,
  X,
  SlidersHorizontal,
  HardDrive,
  FileUp,
  Filter,
  Clock,
} from 'lucide-react';

type ActiveTab = 'chat' | 'search' | 'knowledge';

const SOURCE_META: Record<
  RAGSourceType,
  { label: string; badge: string; icon: React.ComponentType<{ className?: string }> }
> = {
  sop: { label: 'SOPs', badge: 'bg-emerald-50 text-emerald-800 border-emerald-200', icon: BookOpen },
  machine: { label: 'Machines', badge: 'bg-slate-100 text-slate-800 border-slate-300', icon: Cpu },
  incident: { label: 'Incidents', badge: 'bg-rose-50 text-rose-800 border-rose-200', icon: AlertTriangle },
  work_order: { label: 'Work Orders', badge: 'bg-amber-50 text-amber-800 border-amber-200', icon: ClipboardList },
  maintenance: { label: 'Maintenance', badge: 'bg-blue-50 text-blue-800 border-blue-200', icon: Wrench },
  production: { label: 'Production', badge: 'bg-indigo-50 text-indigo-800 border-indigo-200', icon: TrendingUp },
  data_quality: { label: 'IoT Sensors', badge: 'bg-cyan-50 text-cyan-800 border-cyan-200', icon: Activity },
  document: { label: 'Docs', badge: 'bg-purple-50 text-purple-800 border-purple-200', icon: FileText },
};

const STATUS_BADGE: Record<RAGDocumentStatus, { label: string; className: string }> = {
  indexed: { label: 'Indexed', className: 'bg-emerald-50 text-emerald-800 border-emerald-200' },
  processing: { label: 'Processing', className: 'bg-blue-50 text-blue-800 border-blue-200' },
  pending: { label: 'Pending', className: 'bg-amber-50 text-amber-800 border-amber-200' },
  failed: { label: 'Failed', className: 'bg-rose-50 text-rose-800 border-rose-200' },
};

const ALL_SOURCE_TYPES: RAGSourceType[] = [
  'sop',
  'machine',
  'incident',
  'work_order',
  'maintenance',
  'production',
  'data_quality',
  'document',
];

function formatBytes(bytes?: number): string {
  if (!bytes || bytes <= 0) return '—';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function getStarterPrompts(role?: string, isGlobal?: boolean): string[] {
  if (isGlobal) {
    return [
      'Which factories currently have High or Critical open incidents?',
      'Compare thermal or hydraulic alerts across all plants.',
      'Summarize open high-priority work orders and assigned technicians.',
      'What safety precautions apply to forging or CNC maintenance SOPs?',
    ];
  }
  switch (role) {
    case 'TECHNICIAN':
    case 'OPERATOR':
      return [
        'What are the mandatory safety precautions for active SOPs?',
        'Which open work orders are highest priority right now?',
        'Are any machines showing warning status or high vibration?',
        'What is the escalation procedure for a Tier 2 machine fault?',
      ];
    case 'PRODUCTION_PLANNER':
    case 'ANALYST':
      return [
        'Summarize production attainment and defect rates by shift.',
        'Which machines have the highest scrap or lowest efficiency?',
        'Which active incidents or maintenance tasks could impact output?',
        'Compare target vs actual units across machines.',
      ];
    default:
      return [
        'Summarize all active incidents, severity levels, and open work orders.',
        'Which machines need immediate maintenance attention based on telemetry?',
        'What are the shift handover and escalation requirements?',
        'Highlight production performance and defect trends by shift.',
      ];
  }
}

// Safe inline renderer for bold, inline code, and clickable [S1] citation tags
function renderInlineText(
  text: string,
  citations: RAGCitation[] | undefined,
  onSelectCitation: (citation: RAGCitation) => void
): React.ReactNode[] {
  const tokenRegex = /(\[S\d+\]|\*\*[^*]+\*\*|`[^`]+`)/g;
  const parts = text.split(tokenRegex);

  return parts.map((part, i) => {
    if (/^\[S\d+\]$/.test(part)) {
      const ref = part.slice(1, -1);
      const match = citations?.find(c => c.ref === ref);
      if (match) {
        return (
          <button
            key={i}
            type="button"
            onClick={() => onSelectCitation(match)}
            title={`${match.documentName || match.title}${match.pageNumber ? ` (Page ${match.pageNumber})` : ''}`}
            className="inline-flex items-center px-1.5 py-0.2 mx-0.5 rounded text-[10px] font-mono font-bold bg-emerald-50 text-emerald-800 border border-emerald-200 hover:bg-emerald-600 hover:text-white hover:border-emerald-600 transition-colors align-baseline cursor-pointer"
          >
            {ref}
          </button>
        );
      }
      return (
        <span key={i} className="inline-flex px-1 py-0.2 mx-0.5 rounded text-[10px] font-mono bg-slate-100 text-slate-600">
          {ref}
        </span>
      );
    }

    if (part.startsWith('**') && part.endsWith('**')) {
      return (
        <strong key={i} className="font-semibold text-slate-900">
          {part.slice(2, -2)}
        </strong>
      );
    }

    if (part.startsWith('`') && part.endsWith('`')) {
      return (
        <code key={i} className="px-1 py-0.5 rounded bg-slate-100 text-slate-800 font-mono text-[11px] border border-slate-200">
          {part.slice(1, -1)}
        </code>
      );
    }

    return <React.Fragment key={i}>{part}</React.Fragment>;
  });
}

const SafeMarkdown: React.FC<{
  content: string;
  citations?: RAGCitation[];
  onSelectCitation: (citation: RAGCitation) => void;
}> = ({ content, citations, onSelectCitation }) => {
  const lines = content.split('\n');
  const elements: React.ReactNode[] = [];
  let listItems: { ordered: boolean; text: string }[] = [];

  const flushList = (keyPrefix: number) => {
    if (listItems.length === 0) return;
    const isOrdered = listItems[0].ordered;
    const items = listItems.map((item, idx) => (
      <li key={idx} className="leading-relaxed">
        {renderInlineText(item.text, citations, onSelectCitation)}
      </li>
    ));
    elements.push(
      isOrdered ? (
        <ol key={`list-${keyPrefix}`} className="list-decimal list-inside space-y-1 text-xs text-slate-700 pl-1">
          {items}
        </ol>
      ) : (
        <ul key={`list-${keyPrefix}`} className="list-disc list-inside space-y-1 text-xs text-slate-700 pl-1">
          {items}
        </ul>
      )
    );
    listItems = [];
  };

  lines.forEach((rawLine, idx) => {
    const line = rawLine.trim();
    if (!line) {
      flushList(idx);
      return;
    }

    const bulletMatch = line.match(/^[-*]\s+(.*)$/);
    const orderedMatch = line.match(/^\d+\.\s+(.*)$/);

    if (bulletMatch) {
      if (listItems.length > 0 && listItems[0].ordered) flushList(idx);
      listItems.push({ ordered: false, text: bulletMatch[1] });
      return;
    }

    if (orderedMatch) {
      if (listItems.length > 0 && !listItems[0].ordered) flushList(idx);
      listItems.push({ ordered: true, text: orderedMatch[1] });
      return;
    }

    flushList(idx);

    if (line.startsWith('### ')) {
      elements.push(
        <h4 key={idx} className="text-xs font-bold text-slate-900 pt-1.5">
          {renderInlineText(line.slice(4), citations, onSelectCitation)}
        </h4>
      );
    } else if (line.startsWith('## ')) {
      elements.push(
        <h3 key={idx} className="text-sm font-bold text-slate-900 pt-2 border-b border-slate-100 pb-1">
          {renderInlineText(line.slice(3), citations, onSelectCitation)}
        </h3>
      );
    } else if (line.startsWith('# ')) {
      elements.push(
        <h3 key={idx} className="text-sm font-bold text-slate-900 pt-2">
          {renderInlineText(line.slice(2), citations, onSelectCitation)}
        </h3>
      );
    } else {
      elements.push(
        <p key={idx} className="text-xs text-slate-700 leading-relaxed">
          {renderInlineText(line, citations, onSelectCitation)}
        </p>
      );
    }
  });

  flushList(lines.length);

  return <div className="space-y-2">{elements}</div>;
};

export const RAGAssistantPage: React.FC = () => {
  const { user, activeFactory, inspectingFactory } = useAuth();
  const isGlobalSuperAdmin = user?.role === 'SUPER_ADMIN' && !inspectingFactory;

  const [activeTab, setActiveTab] = useState<ActiveTab>('chat');
  const [selectedSources, setSelectedSources] = useState<RAGSourceType[]>([...ALL_SOURCE_TYPES]);
  const [selectedDocIds, setSelectedDocIds] = useState<string[]>([]);
  const [topK, setTopK] = useState<number>(5);
  const [showFilters, setShowFilters] = useState(false);

  // Index status & docs
  const [indexStatus, setIndexStatus] = useState<RAGIndexStatus | null>(null);
  const [documents, setDocuments] = useState<RAGCustomDocument[]>([]);
  const [isLoadingStatus, setIsLoadingStatus] = useState(false);
  const [isReindexing, setIsReindexing] = useState(false);
  const [reindexingDocId, setReindexingDocId] = useState<string | null>(null);
  const [statusFeedback, setStatusFeedback] = useState<{
    type: 'success' | 'error' | 'warning';
    text: string;
  } | null>(null);

  // Chat state (persisted server-side)
  const [messages, setMessages] = useState<RAGChatMessage[]>([]);
  const [isLoadingHistory, setIsLoadingHistory] = useState(false);
  const [question, setQuestion] = useState('');
  const [isQuerying, setIsQuerying] = useState(false);
  const [selectedCitation, setSelectedCitation] = useState<RAGCitation | null>(null);
  const chatEndRef = useRef<HTMLDivElement>(null);

  // Retrieval Inspector state
  const [searchQuery, setSearchQuery] = useState('');
  const [searchResult, setSearchResult] = useState<RAGSearchResponse | null>(null);
  const [isSearching, setIsSearching] = useState(false);
  const [searchError, setSearchError] = useState<string | null>(null);

  // Multi-file Upload state (PDF, DOCX, TXT, MD, CSV, JSON)
  const [pendingFiles, setPendingFiles] = useState<File[]>([]);
  const [uploadCategory, setUploadCategory] = useState('Technical Manual');
  const [chunkSize, setChunkSize] = useState<number>(1000);
  const [chunkOverlap, setChunkOverlap] = useState<number>(200);
  const [isDragging, setIsDragging] = useState(false);
  const [isUploadingFiles, setIsUploadingFiles] = useState(false);
  const multiFileInputRef = useRef<HTMLInputElement>(null);

  // Paste Text Form state
  const [showPasteForm, setShowPasteForm] = useState(false);
  const [docTitle, setDocTitle] = useState('');
  const [docCategory, setDocCategory] = useState('Troubleshooting Guide');
  const [docContent, setDocContent] = useState('');
  const [isSavingText, setIsSavingText] = useState(false);

  const starterPrompts = useMemo(
    () => getStarterPrompts(user?.role, isGlobalSuperAdmin),
    [user?.role, isGlobalSuperAdmin]
  );

  const loadStatusAndDocs = useCallback(async () => {
    setIsLoadingStatus(true);
    try {
      const [statusData, docsData] = await Promise.all([
        api.rag.getStatus(),
        api.rag.getDocuments(),
      ]);
      setIndexStatus(statusData);
      setDocuments(docsData);
    } catch (err: any) {
      setStatusFeedback({ type: 'error', text: err.message || 'Failed to load RAG index status.' });
    } finally {
      setIsLoadingStatus(false);
    }
  }, []);

  const loadChatHistory = useCallback(async () => {
    setIsLoadingHistory(true);
    try {
      const res = await api.rag.getHistory();
      setMessages(Array.isArray(res.messages) ? res.messages : []);
    } catch {
      // Keep local view empty on history load error
    } finally {
      setIsLoadingHistory(false);
    }
  }, []);

  useEffect(() => {
    setSelectedCitation(null);
    setSelectedDocIds([]);
    setSearchResult(null);
    setStatusFeedback(null);
    loadStatusAndDocs();
    loadChatHistory();
  }, [activeFactory?.id, isGlobalSuperAdmin, loadStatusAndDocs, loadChatHistory]);

  // Handle prefilled prompt from SOPsPage ("Ask AI about this SOP")
  useEffect(() => {
    const prefill = sessionStorage.getItem('factoryops_rag_prefill');
    if (prefill) {
      sessionStorage.removeItem('factoryops_rag_prefill');
      setQuestion(prefill);
      setActiveTab('chat');
    }
  }, []);

  useEffect(() => {
    if (activeTab === 'chat' && messages.length > 0) {
      chatEndRef.current?.scrollIntoView({ behavior: 'smooth' });
    }
  }, [messages, isQuerying, activeTab]);

  const toggleSource = (source: RAGSourceType) => {
    setSelectedSources(prev => {
      if (prev.includes(source)) {
        return prev.length === 1 ? prev : prev.filter(s => s !== source);
      }
      return [...prev, source];
    });
  };

  const toggleDocFilter = (docId: string) => {
    setSelectedDocIds(prev =>
      prev.includes(docId) ? prev.filter(id => id !== docId) : [...prev, docId]
    );
  };

  const handleClearChat = async () => {
    setMessages([]);
    setSelectedCitation(null);
    try {
      await api.rag.clearHistory();
    } catch {
      // ignore clear error silently
    }
  };

  const handleAsk = async (promptOverride?: string) => {
    const text = (promptOverride ?? question).trim();
    if (!text || isQuerying) return;

    const userMsg: RAGChatMessage = {
      id: `msg-u-${Date.now()}`,
      role: 'user',
      content: text,
      timestamp: new Date().toISOString(),
    };

    const historyPayload = messages
      .filter(m => !m.error)
      .slice(-4)
      .map(m => ({ role: m.role, content: m.content }));

    setMessages(prev => [...prev, userMsg]);
    if (!promptOverride) setQuestion('');
    setIsQuerying(true);
    setActiveTab('chat');

    try {
      const response = await api.rag.query({
        query: text,
        topK,
        sourceTypes: selectedSources,
        documentIds: selectedDocIds.length > 0 ? selectedDocIds : undefined,
        history: historyPayload,
      });

      const assistantMsg: RAGChatMessage = {
        id: `msg-a-${Date.now()}`,
        role: 'assistant',
        content: response.answer,
        timestamp: new Date().toISOString(),
        citations: response.citations,
        followUpQuestions: response.followUpQuestions,
        grounded: response.grounded,
        noRelevantContext: response.noRelevantContext,
        stats: response.stats,
      };

      setMessages(prev => [...prev, assistantMsg]);
      if (response.citations.length > 0) {
        setSelectedCitation(response.citations[0]);
      }
      api.rag.getStatus().then(setIndexStatus).catch(() => {});
    } catch (err: any) {
      const errorMsg: RAGChatMessage = {
        id: `msg-e-${Date.now()}`,
        role: 'assistant',
        content: '',
        timestamp: new Date().toISOString(),
        error: err.message || 'Failed to execute RAG query.',
      };
      setMessages(prev => [...prev, errorMsg]);
    } finally {
      setIsQuerying(false);
    }
  };

  const handleRetrievalSearch = async (e?: React.FormEvent) => {
    if (e) e.preventDefault();
    const q = searchQuery.trim();
    if (!q || isSearching) return;

    setIsSearching(true);
    setSearchError(null);
    try {
      const res = await api.rag.search({
        query: q,
        topK: 10,
        sourceTypes: selectedSources,
        documentIds: selectedDocIds.length > 0 ? selectedDocIds : undefined,
      });
      setSearchResult(res);
      if (res.results.length > 0) {
        setSelectedCitation(res.results[0]);
      }
      api.rag.getStatus().then(setIndexStatus).catch(() => {});
    } catch (err: any) {
      setSearchError(err.message || 'Retrieval search failed.');
    } finally {
      setIsSearching(false);
    }
  };

  const handleReindex = async (force = false) => {
    if (isReindexing) return;
    setIsReindexing(true);
    setStatusFeedback(null);
    try {
      const res = await api.rag.reindex(force);
      setIndexStatus(res);
      await loadStatusAndDocs();
      setStatusFeedback({
        type: 'success',
        text: `Vector database synchronized: ${res.embedded_chunks}/${res.total_chunks} chunks embedded (${res.newly_embedded} newly computed in ${(res.duration_ms / 1000).toFixed(2)}s).`,
      });
    } catch (err: any) {
      setStatusFeedback({ type: 'error', text: err.message || 'Failed to re-index embeddings.' });
    } finally {
      setIsReindexing(false);
    }
  };

  const handleReindexSingleDoc = async (doc: RAGCustomDocument) => {
    if (reindexingDocId) return;
    setReindexingDocId(doc.id);
    setStatusFeedback(null);
    try {
      const res = await api.rag.reindexDocument(doc.id, {
        chunkSize,
        chunkOverlap,
        force: true,
      });
      await loadStatusAndDocs();
      setStatusFeedback({
        type: 'success',
        text: `Re-indexed "${res.document.title}" (${res.document.chunk_count} chunk${res.document.chunk_count === 1 ? '' : 's'}, ${res.newly_embedded} embedded in ${(res.duration_ms / 1000).toFixed(2)}s).`,
      });
    } catch (err: any) {
      setStatusFeedback({ type: 'error', text: err.message || `Failed to re-index "${doc.title}".` });
      loadStatusAndDocs();
    } finally {
      setReindexingDocId(null);
    }
  };

  const queueFiles = (fileList: FileList | null) => {
    if (!fileList || fileList.length === 0) return;
    const incoming = Array.from(fileList).slice(0, 10);
    setPendingFiles(prev => {
      const existingNames = new Set(prev.map(f => `${f.name}:${f.size}`));
      const unique = incoming.filter(f => !existingNames.has(`${f.name}:${f.size}`));
      return [...prev, ...unique].slice(0, 10);
    });
  };

  const handleDrop = (e: React.DragEvent) => {
    e.preventDefault();
    setIsDragging(false);
    queueFiles(e.dataTransfer.files);
  };

  const handleUploadPendingFiles = async () => {
    if (pendingFiles.length === 0 || isUploadingFiles) return;
    setIsUploadingFiles(true);
    setStatusFeedback(null);

    try {
      const res = await api.rag.uploadFiles({
        files: pendingFiles,
        category: uploadCategory,
        chunkSize,
        chunkOverlap,
      });

      setPendingFiles([]);
      await loadStatusAndDocs();

      const warnings = res.uploaded
        .filter(u => !u.indexed && u.indexWarning)
        .map(u => `${u.document.title}: ${u.indexWarning}`);

      if (res.failed.length > 0) {
        const failDetail = res.failed.map(f => `${f.filename} (${f.error})`).join('; ');
        setStatusFeedback({
          type: res.uploaded.length > 0 ? 'warning' : 'error',
          text: `Processed ${res.summary.succeeded}/${res.summary.total} file(s). Failed: ${failDetail}`,
        });
      } else if (warnings.length > 0) {
        setStatusFeedback({
          type: 'warning',
          text: `Uploaded ${res.summary.succeeded} file(s), but indexing had warnings: ${warnings.join(' | ')}`,
        });
      } else {
        setStatusFeedback({
          type: 'success',
          text: `Successfully uploaded, extracted, chunked, and embedded ${res.summary.succeeded} file(s) into the persistent vector database.`,
        });
      }
    } catch (err: any) {
      setStatusFeedback({ type: 'error', text: err.message || 'Multi-file upload failed.' });
    } finally {
      setIsUploadingFiles(false);
    }
  };

  const handleAddTextDocument = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!docTitle.trim() || !docContent.trim() || isSavingText) return;

    setIsSavingText(true);
    setStatusFeedback(null);
    try {
      const res = await api.rag.addDocument({
        title: docTitle.trim(),
        category: docCategory,
        content: docContent.trim(),
        chunkSize,
        chunkOverlap,
      });

      setDocTitle('');
      setDocContent('');
      setShowPasteForm(false);
      await loadStatusAndDocs();

      if (res.indexed) {
        setStatusFeedback({
          type: 'success',
          text: `"${res.document.title}" saved (${res.document.chunk_count} chunk${res.document.chunk_count === 1 ? '' : 's'}) and embedded into persistent vector storage.`,
        });
      } else {
        setStatusFeedback({
          type: 'warning',
          text: res.indexWarning || `"${res.document.title}" saved as pending.`,
        });
      }
    } catch (err: any) {
      setStatusFeedback({ type: 'error', text: err.message || 'Failed to save document.' });
    } finally {
      setIsSavingText(false);
    }
  };

  const handleDeleteDocument = async (doc: RAGCustomDocument) => {
    try {
      await api.rag.deleteDocument(doc.id);
      setDocuments(prev => prev.filter(d => d.id !== doc.id));
      setSelectedDocIds(prev => prev.filter(id => id !== doc.id));
      setStatusFeedback({
        type: 'success',
        text: `Deleted "${doc.title}" and pruned its orphaned vectors from storage.`,
      });
      loadStatusAndDocs();
    } catch (err: any) {
      setStatusFeedback({ type: 'error', text: err.message || 'Failed to delete document.' });
    }
  };

  const scopeLabel = isGlobalSuperAdmin
    ? 'All Factories (Global Scope)'
    : activeFactory
    ? `${activeFactory.name} (${activeFactory.factory_code})`
    : 'Assigned Plant';

  return (
    <div className="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8 py-6 space-y-5">
      {/* Page Header */}
      <div className="flex flex-col md:flex-row md:items-end justify-between gap-4 border-b border-slate-200 pb-4">
        <div>
          <h1 className="text-2xl font-bold text-slate-900 tracking-tight flex items-center gap-2">
            <Sparkles className="w-5 h-5 text-emerald-600" />
            <span>FactoryOps RAG Knowledge Assistant</span>
          </h1>
          <p className="text-xs text-slate-500 mt-0.5">
            Persistent vector database + hybrid retrieval grounded in{' '}
            <strong className="text-slate-700">{scopeLabel}</strong> documents &amp; records
          </p>
        </div>

        {/* Mode Tabs */}
        <div className="flex items-center gap-1 bg-slate-100 p-1 rounded-lg border border-slate-200 self-start md:self-auto">
          <button
            onClick={() => setActiveTab('chat')}
            className={`flex items-center gap-1.5 px-3 py-1.5 rounded-md text-xs font-semibold transition-colors ${
              activeTab === 'chat'
                ? 'bg-white text-slate-900 shadow-2xs border border-slate-200'
                : 'text-slate-600 hover:text-slate-900'
            }`}
          >
            <Sparkles className="w-3.5 h-3.5 text-emerald-600" />
            <span>Ask Assistant</span>
          </button>
          <button
            onClick={() => setActiveTab('search')}
            className={`flex items-center gap-1.5 px-3 py-1.5 rounded-md text-xs font-semibold transition-colors ${
              activeTab === 'search'
                ? 'bg-white text-slate-900 shadow-2xs border border-slate-200'
                : 'text-slate-600 hover:text-slate-900'
            }`}
          >
            <Search className="w-3.5 h-3.5 text-emerald-600" />
            <span>Retrieval Inspector</span>
          </button>
          <button
            onClick={() => setActiveTab('knowledge')}
            className={`flex items-center gap-1.5 px-3 py-1.5 rounded-md text-xs font-semibold transition-colors ${
              activeTab === 'knowledge'
                ? 'bg-white text-slate-900 shadow-2xs border border-slate-200'
                : 'text-slate-600 hover:text-slate-900'
            }`}
          >
            <Database className="w-3.5 h-3.5 text-emerald-600" />
            <span>Knowledge Base</span>
            {documents.length > 0 && (
              <span className="font-mono text-[10px] bg-slate-200/80 text-slate-700 px-1.5 rounded">
                {documents.length}
              </span>
            )}
          </button>
        </div>
      </div>

      {/* API Key Missing Notice */}
      {indexStatus && !indexStatus.api_key_configured && (
        <div className="p-3.5 rounded-lg bg-amber-50 border border-amber-200 flex items-start gap-2.5 text-xs text-amber-900">
          <AlertCircle className="w-4 h-4 text-amber-600 shrink-0 mt-0.5" />
          <div>
            <p className="font-semibold">Gemini API key required for vector embeddings &amp; answers</p>
            <p className="text-amber-800 mt-0.5">
              Please configure <span className="font-mono font-semibold">GEMINI_API_KEY</span> in{' '}
              <strong>Settings &gt; Secrets</strong> to generate embeddings and run grounded Q&amp;A.
            </p>
          </div>
        </div>
      )}

      {/* Main Content Split Grid */}
      <div className="grid grid-cols-1 lg:grid-cols-3 gap-5 items-start">
        {/* Left / Main Area (2 cols) */}
        <div className="lg:col-span-2 space-y-4">
          {/* Source & Document Filter Bar (Chat & Retrieval Inspector) */}
          {(activeTab === 'chat' || activeTab === 'search') && (
            <div className="bg-white border border-slate-200 rounded-lg px-4 py-2.5 shadow-2xs space-y-2.5">
              <div className="flex items-center justify-between gap-2 flex-wrap">
                <div className="flex items-center gap-2 text-xs text-slate-600">
                  <button
                    type="button"
                    onClick={() => setShowFilters(v => !v)}
                    className="inline-flex items-center gap-1.5 font-semibold text-slate-800 hover:text-emerald-700"
                  >
                    <SlidersHorizontal className="w-3.5 h-3.5 text-emerald-600" />
                    <span>
                      {selectedDocIds.length > 0
                        ? `Filtered to ${selectedDocIds.length} doc${selectedDocIds.length === 1 ? '' : 's'}`
                        : `Sources (${selectedSources.length}/${ALL_SOURCE_TYPES.length})`}
                    </span>
                  </button>
                  <span className="text-slate-300">|</span>
                  <span className="text-[11px] text-slate-500">
                    {indexStatus
                      ? `${indexStatus.total_chunks} chunks (${indexStatus.coverage_pct}% embedded)`
                      : 'Loading index...'}
                  </span>
                </div>

                <div className="flex items-center gap-3">
                  {activeTab === 'chat' && (
                    <label className="flex items-center gap-1.5 text-[11px] text-slate-600">
                      <span>Top-K:</span>
                      <select
                        value={topK}
                        onChange={e => setTopK(Number(e.target.value))}
                        className="bg-slate-50 border border-slate-200 rounded px-1.5 py-0.5 text-[11px] font-semibold text-slate-800 focus:outline-hidden"
                      >
                        <option value={3}>3</option>
                        <option value={5}>5</option>
                        <option value={8}>8</option>
                        <option value={10}>10</option>
                      </select>
                    </label>
                  )}
                  {activeTab === 'chat' && messages.length > 0 && (
                    <button
                      type="button"
                      onClick={handleClearChat}
                      className="inline-flex items-center gap-1 text-[11px] text-slate-500 hover:text-rose-600 font-medium"
                    >
                      <RotateCcw className="w-3 h-3" />
                      <span>Clear History</span>
                    </button>
                  )}
                </div>
              </div>

              {showFilters && (
                <div className="space-y-3 pt-2.5 border-t border-slate-100">
                  <div>
                    <div className="flex items-center justify-between mb-1.5">
                      <span className="text-[10px] font-semibold uppercase tracking-wider text-slate-500">
                        Source Categories
                      </span>
                      <button
                        type="button"
                        onClick={() => {
                          setSelectedSources([...ALL_SOURCE_TYPES]);
                          setSelectedDocIds([]);
                        }}
                        className="text-[11px] text-emerald-700 hover:underline font-medium"
                      >
                        Reset all
                      </button>
                    </div>
                    <div className="flex flex-wrap gap-1.5">
                      {ALL_SOURCE_TYPES.map(src => {
                        const meta = SOURCE_META[src];
                        const Icon = meta.icon;
                        const active = selectedDocIds.length === 0 && selectedSources.includes(src);
                        const count = indexStatus?.source_counts?.[src] ?? 0;
                        return (
                          <button
                            key={src}
                            type="button"
                            onClick={() => {
                              setSelectedDocIds([]);
                              toggleSource(src);
                            }}
                            className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded text-[11px] font-medium border transition-colors ${
                              active
                                ? 'bg-emerald-50 border-emerald-300 text-emerald-900'
                                : 'bg-slate-50 border-slate-200 text-slate-400 hover:text-slate-700'
                            }`}
                          >
                            <Icon className="w-3 h-3" />
                            <span>{meta.label}</span>
                            <span className="font-mono text-[10px] opacity-70">{count}</span>
                          </button>
                        );
                      })}
                    </div>
                  </div>

                  {/* Document-specific retrieval filter */}
                  {documents.length > 0 && (
                    <div>
                      <div className="flex items-center gap-1.5 mb-1.5">
                        <Filter className="w-3 h-3 text-purple-600" />
                        <span className="text-[10px] font-semibold uppercase tracking-wider text-slate-500">
                          Document-Specific Retrieval (Optional)
                        </span>
                      </div>
                      <div className="flex flex-wrap gap-1.5">
                        {documents.map(doc => {
                          const active = selectedDocIds.includes(doc.id);
                          return (
                            <button
                              key={doc.id}
                              type="button"
                              onClick={() => toggleDocFilter(doc.id)}
                              className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded text-[11px] font-medium border transition-colors ${
                                active
                                  ? 'bg-purple-600 border-purple-600 text-white'
                                  : 'bg-white border-slate-200 text-slate-700 hover:border-purple-300 hover:bg-purple-50'
                              }`}
                            >
                              <FileText className="w-3 h-3 shrink-0" />
                              <span className="truncate max-w-[180px]">{doc.title}</span>
                              {doc.file_type && (
                                <span className={`font-mono text-[9px] ${active ? 'text-purple-100' : 'text-slate-400'}`}>
                                  {doc.file_type}
                                </span>
                              )}
                            </button>
                          );
                        })}
                      </div>
                    </div>
                  )}
                </div>
              )}
            </div>
          )}

          {/* TAB 1: ASK ASSISTANT */}
          {activeTab === 'chat' && (
            <div className="bg-white border border-slate-200 rounded-lg shadow-xs flex flex-col min-h-[540px] max-h-[72vh]">
              <div className="flex-1 overflow-y-auto p-5 space-y-5">
                {isLoadingHistory ? (
                  <div className="h-full flex items-center justify-center py-12 text-xs text-slate-500 gap-2">
                    <RefreshCw className="w-4 h-4 text-emerald-600 animate-spin" />
                    <span>Loading persisted conversation history...</span>
                  </div>
                ) : messages.length === 0 ? (
                  <div className="h-full flex flex-col justify-center py-6 px-2 space-y-6">
                    <div className="text-center max-w-md mx-auto space-y-2">
                      <div className="w-11 h-11 rounded-xl bg-slate-900 text-emerald-400 flex items-center justify-center mx-auto shadow-xs">
                        <Sparkles className="w-5 h-5" />
                      </div>
                      <h2 className="text-base font-bold text-slate-900">
                        Ask anything about your uploaded documents &amp; plant data
                      </h2>
                      <p className="text-xs text-slate-500 leading-relaxed">
                        Retrieves the top {topK} most relevant chunks from persistent vector storage with document name and page number citations.
                      </p>
                    </div>

                    {documents.length === 0 && (
                      <div className="max-w-lg mx-auto w-full p-3.5 rounded-lg bg-slate-50 border border-dashed border-slate-300 flex items-center justify-between gap-3">
                        <div className="flex items-center gap-2.5 text-xs text-slate-600">
                          <FileUp className="w-4 h-4 text-emerald-600 shrink-0" />
                          <span>No custom PDF, DOCX, or TXT files uploaded yet for this factory.</span>
                        </div>
                        <button
                          type="button"
                          onClick={() => setActiveTab('knowledge')}
                          className="px-2.5 py-1 rounded bg-slate-900 text-white text-[11px] font-semibold hover:bg-emerald-700 shrink-0"
                        >
                          Upload Docs
                        </button>
                      </div>
                    )}

                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5 max-w-2xl mx-auto w-full">
                      {starterPrompts.map((prompt, idx) => (
                        <button
                          key={idx}
                          type="button"
                          onClick={() => handleAsk(prompt)}
                          className="text-left p-3 rounded-lg border border-slate-200 bg-slate-50/70 hover:bg-emerald-50 hover:border-emerald-300 transition-colors group"
                        >
                          <div className="flex items-start justify-between gap-2">
                            <span className="text-xs text-slate-700 group-hover:text-emerald-950 leading-snug">
                              {prompt}
                            </span>
                            <ChevronRight className="w-3.5 h-3.5 text-slate-400 group-hover:text-emerald-600 shrink-0 mt-0.5" />
                          </div>
                        </button>
                      ))}
                    </div>
                  </div>
                ) : (
                  messages.map(msg => (
                    <div
                      key={msg.id}
                      className={`flex flex-col ${msg.role === 'user' ? 'items-end' : 'items-start'}`}
                    >
                      {msg.role === 'user' ? (
                        <div className="max-w-[85%] bg-slate-900 text-white rounded-lg rounded-tr-xs px-4 py-2.5 text-xs leading-relaxed shadow-2xs">
                          {msg.content}
                        </div>
                      ) : msg.error ? (
                        <div className="w-full p-3.5 rounded-lg bg-rose-50 border border-rose-200 flex items-start gap-2.5 text-xs text-rose-800">
                          <AlertCircle className="w-4 h-4 text-rose-600 shrink-0 mt-0.5" />
                          <div>
                            <p className="font-semibold">Unable to complete RAG query</p>
                            <p className="mt-0.5">{msg.error}</p>
                          </div>
                        </div>
                      ) : (
                        <div
                          className={`w-full rounded-lg p-4 space-y-3 border ${
                            msg.noRelevantContext
                              ? 'bg-amber-50/60 border-amber-200'
                              : 'bg-slate-50/80 border-slate-200'
                          }`}
                        >
                          <div className="flex items-center justify-between gap-2 border-b border-slate-200/70 pb-2">
                            <div className="flex items-center gap-1.5 text-[11px] font-semibold">
                              {msg.noRelevantContext ? (
                                <span className="inline-flex items-center gap-1 text-amber-800">
                                  <ShieldAlert className="w-3.5 h-3.5" />
                                  <span>No Relevant Information Found in Documents</span>
                                </span>
                              ) : msg.grounded !== false ? (
                                <span className="inline-flex items-center gap-1 text-emerald-700">
                                  <ShieldCheck className="w-3.5 h-3.5" />
                                  <span>Grounded Answer</span>
                                </span>
                              ) : (
                                <span className="inline-flex items-center gap-1 text-amber-700">
                                  <ShieldAlert className="w-3.5 h-3.5" />
                                  <span>Limited Context Match</span>
                                </span>
                              )}
                            </div>
                            {msg.stats && (
                              <span className="text-[10px] font-mono text-slate-500">
                                {msg.stats.total_chunks_searched} chunks • {(msg.stats.total_ms / 1000).toFixed(2)}s
                              </span>
                            )}
                          </div>

                          <SafeMarkdown
                            content={msg.content}
                            citations={msg.citations}
                            onSelectCitation={setSelectedCitation}
                          />

                          {/* Citation Chips with Document Name & Page Number */}
                          {msg.citations && msg.citations.length > 0 && (
                            <div className="pt-2 border-t border-slate-200/70 space-y-1.5">
                              <div className="text-[10px] font-semibold text-slate-500 uppercase tracking-wider">
                                Source References ({msg.citations.length})
                              </div>
                              <div className="flex flex-wrap gap-1.5">
                                {msg.citations.map(c => {
                                  const meta = SOURCE_META[c.sourceType];
                                  const isSelected = selectedCitation?.id === c.id;
                                  const label = c.documentName || c.sourceId;
                                  return (
                                    <button
                                      key={c.ref}
                                      type="button"
                                      onClick={() => setSelectedCitation(c)}
                                      className={`inline-flex items-center gap-1.5 px-2 py-1 rounded text-[11px] border transition-colors ${
                                        isSelected
                                          ? 'bg-emerald-600 text-white border-emerald-600'
                                          : 'bg-white text-slate-700 border-slate-200 hover:border-emerald-300 hover:bg-emerald-50/50'
                                      }`}
                                    >
                                      <span className="font-mono font-bold text-[10px]">{c.ref}</span>
                                      <span className="truncate max-w-[160px]">{label}</span>
                                      {c.pageNumber && (
                                        <span className={`font-mono text-[10px] ${isSelected ? 'text-emerald-100' : 'text-slate-500'}`}>
                                          p.{c.pageNumber}
                                        </span>
                                      )}
                                      <span className={`font-mono text-[10px] ${isSelected ? 'text-emerald-100' : 'text-slate-400'}`}>
                                        {Math.round(c.score * 100)}%
                                      </span>
                                      {!isSelected && (
                                        <span className={`hidden sm:inline text-[9px] px-1 rounded border ${meta.badge}`}>
                                          {meta.label}
                                        </span>
                                      )}
                                    </button>
                                  );
                                })}
                              </div>
                            </div>
                          )}

                          {/* Follow-up Prompts */}
                          {msg.followUpQuestions && msg.followUpQuestions.length > 0 && (
                            <div className="pt-2 flex flex-wrap gap-1.5">
                              {msg.followUpQuestions.map((fq, idx) => (
                                <button
                                  key={idx}
                                  type="button"
                                  onClick={() => handleAsk(fq)}
                                  className="text-[11px] px-2.5 py-1 rounded bg-white border border-slate-200 text-slate-600 hover:text-emerald-800 hover:border-emerald-300 transition-colors"
                                >
                                  {fq}
                                </button>
                              ))}
                            </div>
                          )}
                        </div>
                      )}
                    </div>
                  ))
                )}

                {isQuerying && (
                  <div className="bg-slate-50 border border-slate-200 rounded-lg p-4 flex items-center gap-2.5 text-xs text-slate-600">
                    <RefreshCw className="w-4 h-4 text-emerald-600 animate-spin" />
                    <span>
                      Embedding query, retrieving top {topK} chunks from vector store, and generating grounded answer...
                    </span>
                  </div>
                )}

                <div ref={chatEndRef} />
              </div>

              {/* Input Bar */}
              <form
                onSubmit={e => {
                  e.preventDefault();
                  handleAsk();
                }}
                className="border-t border-slate-200 p-3 bg-white rounded-b-lg flex items-center gap-2"
              >
                <input
                  type="text"
                  value={question}
                  onChange={e => setQuestion(e.target.value)}
                  placeholder={
                    selectedDocIds.length > 0
                      ? `Ask a question across ${selectedDocIds.length} selected document(s)...`
                      : `Ask about uploaded docs, SOPs, machines, or incidents...`
                  }
                  className="flex-1 bg-slate-50 border border-slate-200 rounded-md px-3.5 py-2.5 text-xs text-slate-900 placeholder:text-slate-400 focus:outline-hidden focus:border-emerald-600 focus:bg-white"
                  disabled={isQuerying}
                />
                <button
                  type="submit"
                  disabled={!question.trim() || isQuerying}
                  className="inline-flex items-center gap-1.5 px-4 py-2.5 rounded-md bg-slate-900 hover:bg-emerald-700 disabled:bg-slate-300 text-white text-xs font-semibold transition-colors cursor-pointer disabled:cursor-not-allowed"
                >
                  <Send className="w-3.5 h-3.5" />
                  <span>Ask</span>
                </button>
              </form>
            </div>
          )}

          {/* TAB 2: RETRIEVAL INSPECTOR */}
          {activeTab === 'search' && (
            <div className="space-y-4">
              <form
                onSubmit={handleRetrievalSearch}
                className="bg-white border border-slate-200 rounded-lg p-4 shadow-2xs flex gap-2"
              >
                <div className="relative flex-1">
                  <Search className="w-4 h-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2" />
                  <input
                    type="text"
                    value={searchQuery}
                    onChange={e => setSearchQuery(e.target.value)}
                    placeholder="Test semantic + lexical retrieval (e.g., 'hydraulic pressure alert', 'CNC LOTO')..."
                    className="w-full bg-slate-50 border border-slate-200 rounded-md pl-9 pr-3 py-2 text-xs text-slate-900 focus:outline-hidden focus:border-emerald-600 focus:bg-white"
                  />
                </div>
                <button
                  type="submit"
                  disabled={!searchQuery.trim() || isSearching}
                  className="inline-flex items-center gap-1.5 px-4 py-2 rounded-md bg-slate-900 hover:bg-emerald-700 disabled:bg-slate-300 text-white text-xs font-semibold transition-colors"
                >
                  {isSearching ? <RefreshCw className="w-3.5 h-3.5 animate-spin" /> : <Search className="w-3.5 h-3.5" />}
                  <span>Retrieve</span>
                </button>
              </form>

              {searchError && (
                <div className="p-3.5 rounded-lg bg-rose-50 border border-rose-200 flex items-center gap-2 text-xs text-rose-800">
                  <AlertCircle className="w-4 h-4 text-rose-600 shrink-0" />
                  <span>{searchError}</span>
                </div>
              )}

              {searchResult && (
                <div className="space-y-3">
                  <div className="flex items-center justify-between text-[11px] text-slate-500 px-1">
                    <span>
                      Ranked <strong className="text-slate-800">{searchResult.results.length}</strong> of{' '}
                      <strong className="text-slate-800">{searchResult.stats.total_chunks_searched}</strong> chunks
                      using <span className="font-mono">65% vector + 35% lexical</span>
                    </span>
                    <span className="font-mono">{searchResult.stats.retrieval_ms}ms</span>
                  </div>

                  {searchResult.results.map(item => {
                    const meta = SOURCE_META[item.sourceType];
                    const Icon = meta.icon;
                    const isSelected = selectedCitation?.id === item.id;
                    return (
                      <div
                        key={item.id}
                        onClick={() => setSelectedCitation(item)}
                        className={`p-4 rounded-lg border cursor-pointer transition-colors space-y-2.5 ${
                          isSelected
                            ? 'bg-emerald-50/70 border-emerald-400 shadow-2xs'
                            : 'bg-white border-slate-200 hover:bg-slate-50'
                        }`}
                      >
                        <div className="flex items-start justify-between gap-3">
                          <div className="min-w-0">
                            <div className="flex items-center gap-1.5 flex-wrap mb-1">
                              <span className="font-mono text-[10px] font-bold bg-slate-900 text-white px-1.5 py-0.5 rounded">
                                {item.ref}
                              </span>
                              <span className={`inline-flex items-center gap-1 text-[10px] font-semibold px-1.5 py-0.5 rounded border ${meta.badge}`}>
                                <Icon className="w-3 h-3" />
                                <span>{meta.label}</span>
                              </span>
                              <span className="font-mono text-[10px] text-slate-500">{item.sourceId}</span>
                              {item.pageNumber && (
                                <span className="font-mono text-[10px] text-emerald-700 bg-emerald-50 border border-emerald-200 px-1.5 py-0.5 rounded">
                                  Page {item.pageNumber}
                                </span>
                              )}
                            </div>
                            <h4 className="text-xs font-bold text-slate-900">{item.title}</h4>
                            <p className="text-[11px] text-slate-500">{item.section}</p>
                          </div>
                          <div className="text-right shrink-0">
                            <div className="text-sm font-bold font-mono text-emerald-700">
                              {Math.round(item.score * 100)}%
                            </div>
                            <div className="text-[10px] text-slate-400">hybrid</div>
                          </div>
                        </div>

                        <p className="text-xs text-slate-700 leading-relaxed">{item.excerpt}</p>

                        <div className="grid grid-cols-2 gap-3 pt-1">
                          <div>
                            <div className="flex justify-between text-[10px] text-slate-500 mb-1">
                              <span>Vector Similarity (65%)</span>
                              <span className="font-mono font-semibold">{Math.round(item.vectorScore * 100)}%</span>
                            </div>
                            <div className="h-1.5 bg-slate-100 rounded-full overflow-hidden">
                              <div
                                className="h-full bg-emerald-600 rounded-full"
                                style={{ width: `${Math.min(100, Math.round(item.vectorScore * 100))}%` }}
                              />
                            </div>
                          </div>
                          <div>
                            <div className="flex justify-between text-[10px] text-slate-500 mb-1">
                              <span>Lexical BM25 (35%)</span>
                              <span className="font-mono font-semibold">{Math.round(item.lexicalScore * 100)}%</span>
                            </div>
                            <div className="h-1.5 bg-slate-100 rounded-full overflow-hidden">
                              <div
                                className="h-full bg-slate-700 rounded-full"
                                style={{ width: `${Math.min(100, Math.round(item.lexicalScore * 100))}%` }}
                              />
                            </div>
                          </div>
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}

              {!searchResult && !isSearching && !searchError && (
                <div className="bg-white border border-slate-200 rounded-lg p-10 text-center text-xs text-slate-500">
                  Run a query above to inspect exact vector similarity, page numbers, and lexical keyword rankings before generation.
                </div>
              )}
            </div>
          )}

          {/* TAB 3: KNOWLEDGE BASE & MULTI-FILE DOCUMENT MANAGEMENT */}
          {activeTab === 'knowledge' && (
            <div className="space-y-4">
              {statusFeedback && (
                <div
                  className={`p-3 rounded-lg border flex items-start justify-between gap-2 text-xs ${
                    statusFeedback.type === 'success'
                      ? 'bg-emerald-50 border-emerald-200 text-emerald-900'
                      : statusFeedback.type === 'warning'
                      ? 'bg-amber-50 border-amber-200 text-amber-900'
                      : 'bg-rose-50 border-rose-200 text-rose-800'
                  }`}
                >
                  <div className="flex items-start gap-2">
                    {statusFeedback.type === 'success' ? (
                      <CheckCircle2 className="w-4 h-4 text-emerald-600 shrink-0 mt-0.5" />
                    ) : (
                      <AlertCircle className="w-4 h-4 shrink-0 mt-0.5" />
                    )}
                    <span>{statusFeedback.text}</span>
                  </div>
                  <button type="button" onClick={() => setStatusFeedback(null)} className="opacity-60 hover:opacity-100">
                    <X className="w-3.5 h-3.5" />
                  </button>
                </div>
              )}

              {/* Index Metrics Row */}
              <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
                <div className="bg-white border border-slate-200 rounded-lg p-3.5 shadow-2xs">
                  <div className="text-[11px] text-slate-500 font-medium">Indexed Docs</div>
                  <div className="text-xl font-bold font-mono text-slate-900 mt-1">
                    {indexStatus?.total_documents ?? '—'}
                  </div>
                </div>
                <div className="bg-white border border-slate-200 rounded-lg p-3.5 shadow-2xs">
                  <div className="text-[11px] text-slate-500 font-medium">Total Chunks</div>
                  <div className="text-xl font-bold font-mono text-slate-900 mt-1">
                    {indexStatus?.total_chunks ?? '—'}
                  </div>
                </div>
                <div className="bg-white border border-slate-200 rounded-lg p-3.5 shadow-2xs">
                  <div className="text-[11px] text-slate-500 font-medium">Persisted Vectors</div>
                  <div className="text-xl font-bold font-mono text-emerald-700 mt-1">
                    {indexStatus?.total_persistent_vectors ?? indexStatus?.embedded_chunks ?? '—'}
                  </div>
                </div>
                <div className="bg-white border border-slate-200 rounded-lg p-3.5 shadow-2xs">
                  <div className="text-[11px] text-slate-500 font-medium">Coverage</div>
                  <div className="text-xl font-bold font-mono text-slate-900 mt-1">
                    {indexStatus ? `${indexStatus.coverage_pct}%` : '—'}
                  </div>
                </div>
              </div>

              {/* Persistent Storage & Re-index Bar */}
              <div className="bg-white border border-slate-200 rounded-lg p-4 shadow-2xs flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                <div className="space-y-0.5">
                  <h3 className="text-xs font-bold text-slate-900 flex items-center gap-1.5">
                    <HardDrive className="w-3.5 h-3.5 text-emerald-600" />
                    <span>Persistent Vector Database</span>
                  </h3>
                  <p className="text-[11px] text-slate-500">
                    Models: <span className="font-mono text-slate-700">{indexStatus?.embedding_model || 'gemini-embedding-2'}</span> •{' '}
                    <span className="font-mono text-slate-700">{indexStatus?.generation_model || 'gemini-4-hydrogen'}</span>
                    {indexStatus?.last_indexed_at && (
                      <> • Synced {new Date(indexStatus.last_indexed_at).toLocaleTimeString()}</>
                    )}
                  </p>
                </div>
                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    onClick={() => handleReindex(false)}
                    disabled={isReindexing || isLoadingStatus}
                    className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-md bg-slate-900 hover:bg-emerald-700 disabled:bg-slate-300 text-white text-xs font-semibold transition-colors"
                  >
                    <RefreshCw className={`w-3.5 h-3.5 ${isReindexing ? 'animate-spin' : ''}`} />
                    <span>Sync Embeddings</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => handleReindex(true)}
                    disabled={isReindexing || isLoadingStatus}
                    className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-md bg-white border border-slate-300 hover:bg-slate-50 text-slate-700 text-xs font-semibold transition-colors"
                  >
                    <span>Force Rebuild</span>
                  </button>
                </div>
              </div>

              {/* Multi-File Upload Zone (PDF, DOCX, TXT, MD, CSV, JSON) */}
              <div className="bg-white border border-slate-200 rounded-lg p-5 shadow-2xs space-y-4">
                <div className="flex items-start justify-between gap-3 border-b border-slate-100 pb-3">
                  <div>
                    <h3 className="text-sm font-bold text-slate-900">Upload Documents (PDF, DOCX, TXT, MD, CSV)</h3>
                    <p className="text-[11px] text-slate-500">
                      Upload up to 10 files at once (10 MB max each). Pages are extracted, cleaned, chunked, and persisted with vector embeddings.
                    </p>
                  </div>
                  <button
                    type="button"
                    onClick={() => setShowPasteForm(v => !v)}
                    className="text-[11px] font-semibold text-emerald-700 hover:underline shrink-0"
                  >
                    {showPasteForm ? 'Hide paste box' : '+ Paste text'}
                  </button>
                </div>

                {/* Chunking Configuration Controls */}
                <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 bg-slate-50 border border-slate-200 rounded-md p-3">
                  <div>
                    <label className="block text-[10px] font-semibold uppercase tracking-wider text-slate-500 mb-1">
                      Category
                    </label>
                    <select
                      value={uploadCategory}
                      onChange={e => setUploadCategory(e.target.value)}
                      className="w-full bg-white border border-slate-200 rounded px-2.5 py-1.5 text-xs text-slate-900 focus:outline-hidden focus:border-emerald-600"
                    >
                      <option value="Technical Manual">Technical Manual</option>
                      <option value="SOP Document">SOP Document</option>
                      <option value="Troubleshooting Guide">Troubleshooting Guide</option>
                      <option value="Safety Bulletin">Safety Bulletin</option>
                      <option value="Quality Report">Quality Report</option>
                      <option value="Dataset / Log">Dataset / Log</option>
                    </select>
                  </div>
                  <div>
                    <label className="block text-[10px] font-semibold uppercase tracking-wider text-slate-500 mb-1">
                      Chunk Size (chars)
                    </label>
                    <input
                      type="number"
                      min={200}
                      max={4000}
                      step={100}
                      value={chunkSize}
                      onChange={e => setChunkSize(Number(e.target.value) || 1000)}
                      className="w-full bg-white border border-slate-200 rounded px-2.5 py-1.5 text-xs font-mono text-slate-900 focus:outline-hidden focus:border-emerald-600"
                    />
                  </div>
                  <div>
                    <label className="block text-[10px] font-semibold uppercase tracking-wider text-slate-500 mb-1">
                      Chunk Overlap (chars)
                    </label>
                    <input
                      type="number"
                      min={0}
                      max={Math.floor(chunkSize / 2)}
                      step={50}
                      value={chunkOverlap}
                      onChange={e => setChunkOverlap(Number(e.target.value) || 0)}
                      className="w-full bg-white border border-slate-200 rounded px-2.5 py-1.5 text-xs font-mono text-slate-900 focus:outline-hidden focus:border-emerald-600"
                    />
                  </div>
                </div>

                {/* Dropzone */}
                <div
                  onDragOver={e => {
                    e.preventDefault();
                    setIsDragging(true);
                  }}
                  onDragLeave={() => setIsDragging(false)}
                  onDrop={handleDrop}
                  onClick={() => multiFileInputRef.current?.click()}
                  className={`border-2 border-dashed rounded-lg p-6 text-center cursor-pointer transition-colors ${
                    isDragging
                      ? 'border-emerald-500 bg-emerald-50/70'
                      : 'border-slate-300 bg-slate-50/50 hover:border-emerald-400 hover:bg-emerald-50/30'
                  }`}
                >
                  <input
                    ref={multiFileInputRef}
                    type="file"
                    multiple
                    accept=".pdf,.docx,.txt,.md,.csv,.json"
                    onChange={e => {
                      queueFiles(e.target.files);
                      e.target.value = '';
                    }}
                    className="hidden"
                  />
                  <Upload className="w-6 h-6 text-emerald-600 mx-auto mb-2" />
                  <p className="text-xs font-semibold text-slate-800">
                    Drag &amp; drop files here, or click to browse
                  </p>
                  <p className="text-[11px] text-slate-500 mt-0.5">
                    Supports PDF (with page tracking), DOCX, TXT, Markdown, CSV, JSON
                  </p>
                </div>

                {/* Queued Files */}
                {pendingFiles.length > 0 && (
                  <div className="space-y-2">
                    <div className="space-y-1.5">
                      {pendingFiles.map((file, idx) => (
                        <div
                          key={`${file.name}-${idx}`}
                          className="flex items-center justify-between gap-2 px-3 py-2 bg-slate-50 border border-slate-200 rounded text-xs"
                        >
                          <div className="flex items-center gap-2 min-w-0">
                            <FileText className="w-3.5 h-3.5 text-emerald-600 shrink-0" />
                            <span className="font-medium text-slate-800 truncate">{file.name}</span>
                            <span className="font-mono text-[10px] text-slate-500 shrink-0">
                              {formatBytes(file.size)}
                            </span>
                          </div>
                          <button
                            type="button"
                            onClick={() => setPendingFiles(prev => prev.filter((_, i) => i !== idx))}
                            className="text-slate-400 hover:text-rose-600"
                          >
                            <X className="w-3.5 h-3.5" />
                          </button>
                        </div>
                      ))}
                    </div>

                    <div className="flex justify-end gap-2">
                      <button
                        type="button"
                        onClick={() => setPendingFiles([])}
                        className="px-3 py-1.5 text-xs font-semibold text-slate-600 hover:text-slate-900"
                      >
                        Clear Queue
                      </button>
                      <button
                        type="button"
                        onClick={handleUploadPendingFiles}
                        disabled={isUploadingFiles}
                        className="inline-flex items-center gap-1.5 px-4 py-1.5 rounded-md bg-emerald-700 hover:bg-emerald-800 disabled:bg-slate-300 text-white text-xs font-semibold transition-colors"
                      >
                        {isUploadingFiles ? (
                          <RefreshCw className="w-3.5 h-3.5 animate-spin" />
                        ) : (
                          <Database className="w-3.5 h-3.5" />
                        )}
                        <span>
                          Upload &amp; Index {pendingFiles.length} File{pendingFiles.length === 1 ? '' : 's'}
                        </span>
                      </button>
                    </div>
                  </div>
                )}

                {/* Optional Paste Text Form */}
                {showPasteForm && (
                  <form
                    onSubmit={handleAddTextDocument}
                    className="pt-4 border-t border-slate-200 space-y-3"
                  >
                    <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                      <div className="sm:col-span-2">
                        <label className="block text-[11px] font-semibold text-slate-700 mb-1">
                          Document Title
                        </label>
                        <input
                          type="text"
                          required
                          value={docTitle}
                          onChange={e => setDocTitle(e.target.value)}
                          placeholder="e.g., CNC Spindle Bearing Replacement Guide"
                          className="w-full bg-slate-50 border border-slate-200 rounded-md px-3 py-2 text-xs text-slate-900 focus:outline-hidden focus:border-emerald-600 focus:bg-white"
                        />
                      </div>
                      <div>
                        <label className="block text-[11px] font-semibold text-slate-700 mb-1">
                          Category
                        </label>
                        <select
                          value={docCategory}
                          onChange={e => setDocCategory(e.target.value)}
                          className="w-full bg-slate-50 border border-slate-200 rounded-md px-3 py-2 text-xs text-slate-900 focus:outline-hidden focus:border-emerald-600 focus:bg-white"
                        >
                          <option value="Troubleshooting Guide">Troubleshooting Guide</option>
                          <option value="Escalation Guide">Escalation Guide</option>
                          <option value="Equipment Manual">Equipment Manual</option>
                          <option value="Safety Bulletin">Safety Bulletin</option>
                          <option value="Shift Memo">Shift Memo</option>
                        </select>
                      </div>
                    </div>
                    <textarea
                      required
                      rows={4}
                      value={docContent}
                      onChange={e => setDocContent(e.target.value)}
                      placeholder="Paste plain text or Markdown content..."
                      className="w-full bg-slate-50 border border-slate-200 rounded-md px-3 py-2 text-xs text-slate-900 font-mono focus:outline-hidden focus:border-emerald-600 focus:bg-white"
                    />
                    <div className="flex justify-end">
                      <button
                        type="submit"
                        disabled={isSavingText || !docTitle.trim() || !docContent.trim()}
                        className="inline-flex items-center gap-1.5 px-4 py-1.5 rounded-md bg-slate-900 hover:bg-emerald-700 disabled:bg-slate-300 text-white text-xs font-semibold transition-colors"
                      >
                        {isSavingText ? <RefreshCw className="w-3.5 h-3.5 animate-spin" /> : <Database className="w-3.5 h-3.5" />}
                        <span>Save &amp; Index Text</span>
                      </button>
                    </div>
                  </form>
                )}
              </div>

              {/* Document Registry List */}
              <div className="bg-white border border-slate-200 rounded-lg shadow-2xs overflow-hidden">
                <div className="px-4 py-3 border-b border-slate-200 flex items-center justify-between">
                  <h3 className="text-xs font-bold text-slate-900">
                    Uploaded &amp; Managed Documents ({documents.length})
                  </h3>
                  <span className="text-[10px] text-slate-500">Persists across restarts</span>
                </div>
                {documents.length === 0 ? (
                  <div className="p-8 text-center text-xs text-slate-500">
                    No custom documents uploaded for this scope yet. Upload PDF, DOCX, TXT, or CSV files above to index them.
                  </div>
                ) : (
                  <div className="divide-y divide-slate-100">
                    {documents.map(doc => {
                      const statusMeta = STATUS_BADGE[doc.status] || STATUS_BADGE.pending;
                      const isThisReindexing = reindexingDocId === doc.id;
                      return (
                        <div key={doc.id} className="p-4 flex items-start justify-between gap-3 hover:bg-slate-50/60">
                          <div className="min-w-0 space-y-1.5 flex-1">
                            <div className="flex items-center gap-2 flex-wrap">
                              <span className="text-xs font-bold text-slate-900">{doc.title}</span>
                              <span className={`text-[10px] font-semibold px-1.5 py-0.5 rounded border ${statusMeta.className}`}>
                                {statusMeta.label}
                              </span>
                              <span className="text-[10px] font-mono px-1.5 py-0.5 rounded bg-slate-100 text-slate-700 border border-slate-200">
                                {doc.file_type || 'DOC'}
                              </span>
                              <span className="text-[10px] font-semibold px-1.5 py-0.5 rounded bg-purple-50 text-purple-800 border border-purple-200">
                                {doc.category}
                              </span>
                            </div>

                            <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[10px] text-slate-500 font-mono">
                              <span>ID: {doc.id}</span>
                              <span>{doc.chunk_count} chunk{doc.chunk_count === 1 ? '' : 's'}</span>
                              {doc.page_count ? <span>{doc.page_count} page{doc.page_count === 1 ? '' : 's'}</span> : null}
                              {doc.file_size_bytes ? <span>{formatBytes(doc.file_size_bytes)}</span> : null}
                              {doc.chunk_size ? (
                                <span>
                                  {doc.chunk_size}/{doc.chunk_overlap ?? 0} cfg
                                </span>
                              ) : null}
                            </div>

                            <div className="flex items-center gap-1.5 text-[10px] text-slate-400">
                              <Clock className="w-3 h-3" />
                              <span>Uploaded {new Date(doc.created_at).toLocaleString()}</span>
                              <span>•</span>
                              <span>{doc.uploaded_by}</span>
                              {doc.filename && (
                                <>
                                  <span>•</span>
                                  <span className="truncate max-w-[200px]">{doc.filename}</span>
                                </>
                              )}
                            </div>

                            {doc.error_message && (
                              <div className="text-[11px] text-rose-700 bg-rose-50 border border-rose-200 rounded px-2 py-1">
                                {doc.error_message}
                              </div>
                            )}
                          </div>

                          <div className="flex items-center gap-1 shrink-0">
                            <button
                              type="button"
                              onClick={() => handleReindexSingleDoc(doc)}
                              disabled={isThisReindexing}
                              title="Re-index document with current chunk settings"
                              className="p-1.5 text-slate-400 hover:text-emerald-700 hover:bg-emerald-50 rounded transition-colors"
                            >
                              <RefreshCw className={`w-4 h-4 ${isThisReindexing ? 'animate-spin text-emerald-600' : ''}`} />
                            </button>
                            <button
                              type="button"
                              onClick={() => handleDeleteDocument(doc)}
                              title="Delete document and remove vectors"
                              className="p-1.5 text-slate-400 hover:text-rose-600 hover:bg-rose-50 rounded transition-colors"
                            >
                              <Trash2 className="w-4 h-4" />
                            </button>
                          </div>
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>
            </div>
          )}
        </div>

        {/* Right Panel: Source Evidence Inspector & Breakdown */}
        <div className="space-y-4 lg:sticky lg:top-32">
          <div className="bg-white border border-slate-200 rounded-lg p-5 shadow-xs space-y-4">
            <div className="flex items-center justify-between border-b border-slate-100 pb-3">
              <h3 className="text-xs font-bold text-slate-900 uppercase tracking-wider">
                Source Evidence Inspector
              </h3>
              {selectedCitation && (
                <button
                  type="button"
                  onClick={() => setSelectedCitation(null)}
                  className="text-slate-400 hover:text-slate-700"
                >
                  <X className="w-3.5 h-3.5" />
                </button>
              )}
            </div>

            {selectedCitation ? (
              <div className="space-y-3">
                <div className="flex items-center gap-1.5 flex-wrap">
                  <span className="font-mono text-[11px] font-bold bg-emerald-600 text-white px-2 py-0.5 rounded">
                    {selectedCitation.ref}
                  </span>
                  <span className={`text-[10px] font-semibold px-2 py-0.5 rounded border ${SOURCE_META[selectedCitation.sourceType].badge}`}>
                    {SOURCE_META[selectedCitation.sourceType].label}
                  </span>
                  {selectedCitation.pageNumber && (
                    <span className="font-mono text-[10px] font-semibold px-2 py-0.5 rounded bg-slate-100 text-slate-800 border border-slate-200">
                      Page {selectedCitation.pageNumber}
                    </span>
                  )}
                </div>

                <div>
                  <h4 className="text-sm font-bold text-slate-900 leading-snug">
                    {selectedCitation.documentName || selectedCitation.title}
                  </h4>
                  <p className="text-[11px] text-slate-500 mt-0.5">{selectedCitation.section}</p>
                </div>

                <div className="grid grid-cols-3 gap-2 text-center bg-slate-50 border border-slate-200 rounded-md p-2.5">
                  <div>
                    <div className="text-[10px] text-slate-500">Hybrid</div>
                    <div className="text-xs font-bold font-mono text-emerald-700">
                      {Math.round(selectedCitation.score * 100)}%
                    </div>
                  </div>
                  <div className="border-x border-slate-200">
                    <div className="text-[10px] text-slate-500">Vector</div>
                    <div className="text-xs font-bold font-mono text-slate-800">
                      {Math.round(selectedCitation.vectorScore * 100)}%
                    </div>
                  </div>
                  <div>
                    <div className="text-[10px] text-slate-500">Lexical</div>
                    <div className="text-xs font-bold font-mono text-slate-800">
                      {Math.round(selectedCitation.lexicalScore * 100)}%
                    </div>
                  </div>
                </div>

                <div className="text-[11px] text-slate-500 space-y-1">
                  <div>
                    Source ID: <strong className="font-mono text-slate-800">{selectedCitation.sourceId}</strong>
                  </div>
                  <div>
                    Plant: <strong className="text-slate-800">{selectedCitation.factoryName}</strong> ({selectedCitation.factoryId})
                  </div>
                  {selectedCitation.machineId && (
                    <div>
                      Machine: <strong className="font-mono text-slate-800">{selectedCitation.machineId}</strong>
                    </div>
                  )}
                </div>

                <div className="bg-slate-50 border border-slate-200 rounded-md p-3 max-h-80 overflow-y-auto">
                  <pre className="whitespace-pre-wrap font-sans text-xs text-slate-700 leading-relaxed">
                    {selectedCitation.content}
                  </pre>
                </div>
              </div>
            ) : (
              <div className="text-center py-8 px-2 space-y-2">
                <BookOpen className="w-6 h-6 text-slate-300 mx-auto" />
                <p className="text-xs text-slate-500 leading-relaxed">
                  Click any inline <span className="font-mono font-semibold text-emerald-700">[S1]</span> citation badge or retrieval result to inspect the exact document chunk, page number, and relevance scores.
                </p>
              </div>
            )}
          </div>

          {/* Corpus Source Breakdown Card */}
          <div className="bg-white border border-slate-200 rounded-lg p-4 shadow-2xs space-y-3">
            <h3 className="text-xs font-bold text-slate-900 uppercase tracking-wider">
              Indexed Corpus Breakdown
            </h3>
            <div className="space-y-1.5">
              {ALL_SOURCE_TYPES.map(src => {
                const meta = SOURCE_META[src];
                const Icon = meta.icon;
                const count = indexStatus?.source_counts?.[src] ?? 0;
                return (
                  <div key={src} className="flex items-center justify-between text-xs py-1">
                    <div className="flex items-center gap-2 text-slate-700">
                      <Icon className="w-3.5 h-3.5 text-slate-400" />
                      <span>{meta.label}</span>
                    </div>
                    <span className="font-mono font-semibold text-slate-900">{count}</span>
                  </div>
                );
              })}
            </div>
          </div>
        </div>
      </div>
    </div>
  );
};
