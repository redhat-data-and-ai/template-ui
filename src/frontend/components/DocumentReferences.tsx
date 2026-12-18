import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { BookOpen, ChevronRight, FileText } from "lucide-react";
import { citationTurns, type DocumentReference } from "../lib/document-references";
import { rememberChatServers, serversFromMessages } from "../lib/processed-document";
import { DocumentOpenContext } from "./document-open-context";
import { SourceDocumentViewer } from "./SourceDocumentViewer";

function messagesForTurn(messages: readonly unknown[], turnId: string | null): readonly unknown[] {
  const starts: number[] = [];
  messages.forEach((message, index) => {
    const human = Boolean(message) && typeof message === "object" && String((message as { type?: unknown }).type).toLowerCase() === "human";
    if (human) starts.push(index);
  });
  const slices = starts.length > 0
    ? starts.map((start, index) => {
      const human = messages[start] as { id?: unknown };
      const id = typeof human?.id === "string" && human.id.length > 0 ? human.id : `turn-${start}`;
      return { id, start, end: starts[index + 1] ?? messages.length };
    })
    : (messages.length > 0 ? [{ id: "turn-0", start: 0, end: messages.length }] : []);
  const open = slices.find((slice) => slice.id === turnId) ?? slices[slices.length - 1];
  return open ? messages.slice(open.start, open.end) : [];
}

function pageLabel(pages: number[]): string {
  if (pages.length === 0) return "";
  return `p. ${pages.join(", ")}`;
}

export function ReferencesRail({
  references,
  question,
  activeFileId,
  expanded,
  onExpandedChange,
  onOpen,
}: {
  references: DocumentReference[];
  question?: string;
  activeFileId: string | null;
  expanded: boolean;
  onExpandedChange: (expanded: boolean) => void;
  onOpen: (fileId: string) => void;
}) {
  if (references.length === 0) return null;
  if (!expanded) {
    return (
      <button
        type="button"
        aria-label="References"
        onClick={() => onExpandedChange(true)}
        className="flex h-full w-11 shrink-0 flex-col items-center justify-center gap-3 border-l border-border bg-card"
      >
        <BookOpen className="h-4 w-4 text-primary" aria-hidden="true" />
        <span className="text-xs font-semibold tracking-wide text-foreground" style={{ writingMode: "vertical-rl" }}>
          References
        </span>
        <span className="rounded-full bg-primary/15 px-1.5 text-[10px] font-bold text-primary">{references.length}</span>
      </button>
    );
  }
  return (
    <aside aria-label="References" className="flex h-full w-80 shrink-0 flex-col border-l border-border bg-background">
      <div className="flex items-center justify-between border-b border-border px-3 py-2.5">
        <div className="min-w-0">
          <div className="flex items-center gap-2">
            <BookOpen className="h-4 w-4 shrink-0 text-primary" aria-hidden="true" />
            <span className="text-sm font-semibold text-foreground">References</span>
            <span className="rounded-full bg-muted px-1.5 py-0.5 text-[10px] text-muted-foreground">{references.length}</span>
          </div>
          {question ? <p className="mt-0.5 truncate pl-6 text-xs text-muted-foreground">{question}</p> : null}
        </div>
        <button type="button" onClick={() => onExpandedChange(false)} aria-label="Hide references" className="rounded-md p-1 hover:bg-muted">
          <ChevronRight className="h-4 w-4 text-muted-foreground" />
        </button>
      </div>
      <div className="flex-1 space-y-2 overflow-auto p-2">
        {references.map((reference) => (
          <button
            key={reference.fileId}
            type="button"
            onClick={() => onOpen(reference.fileId)}
            className={`w-full rounded-lg border px-3 py-2 text-left hover:bg-muted/40 ${reference.fileId === activeFileId ? "border-primary bg-primary/5" : "border-border bg-card"}`}
          >
            <span className="flex items-start gap-2">
              <FileText className="mt-0.5 h-4 w-4 shrink-0 text-muted-foreground" aria-hidden="true" />
              <span className="min-w-0">
                <span className="block text-sm font-medium text-foreground">{reference.title}</span>
                <span className="mt-0.5 block text-xs text-muted-foreground">
                  {[reference.pipeline, pageLabel(reference.pages)].filter(Boolean).join(", ")}
                </span>
              </span>
            </span>
          </button>
        ))}
      </div>
    </aside>
  );
}

export function DocumentChrome({
  messages,
  children,
}: {
  messages: readonly unknown[];
  children: ReactNode;
}) {
  const turns = useMemo(() => citationTurns(messages), [messages]);
  const latestId = turns[turns.length - 1]?.id ?? null;
  const [openId, setOpenId] = useState<string | null>(null);
  const [openDoc, setOpenDoc] = useState<{ fileId: string; href?: string } | null>(null);
  const [activeFileId, setActiveFileId] = useState<string | null>(null);
  const [railExpanded, setRailExpanded] = useState(true);
  const [recordedServers, setRecordedServers] = useState<string[]>([]);
  const latestSeen = useRef<string | null>(null);
  const openTurn = turns.find((turn) => turn.id === openId) ?? turns[turns.length - 1];
  const references = openTurn?.references ?? [];
  const turnMessages = useMemo(() => messagesForTurn(messages, openTurn?.id ?? null), [messages, openTurn?.id]);
  useEffect(() => {
    const servers = serversFromMessages(turnMessages);
    rememberChatServers(servers);
    setRecordedServers(servers);
  }, [turnMessages]);
  useEffect(() => {
    if (latestId === latestSeen.current) return;
    latestSeen.current = latestId;
    setOpenId(latestId);
    setOpenDoc(null);
    setActiveFileId(null);
  }, [latestId]);
  const openDocument = useCallback((fileId: string, href?: string) => {
    const chunkId = href?.trim() ?? "";
    const exact = chunkId
      ? turns.find((turn) => turn.references.some((reference) => reference.passages.some((passage) => passage.chunkId === chunkId)))
      : undefined;
    const byFile = turns.find((turn) => turn.references.some((reference) => reference.fileId === fileId));
    const inOpenTurn = turns.find((turn) => turn.id === openId && turn.references.some((reference) => reference.fileId === fileId));
    const turn = exact ?? inOpenTurn ?? byFile;
    if (turn) setOpenId(turn.id);
    setRailExpanded(true);
    setOpenDoc({ fileId, href });
    setActiveFileId(fileId);
  }, [turns, openId]);
  const selectTurn = useCallback((turnId: string) => {
    setOpenId(turnId);
    setRailExpanded(true);
    setOpenDoc(null);
    setActiveFileId(null);
  }, []);
  const hasReference = useCallback((fileId: string) => (
    turns.some((turn) => turn.references.some((reference) => (
      reference.fileId === fileId && reference.passages.some((passage) => passage.chunkId || passage.text)
    )))
  ), [turns]);
  const showFile = useCallback((fileId: string) => setActiveFileId(fileId), []);
  const documentActions = useMemo(() => ({ openDocument, selectTurn, hasReference }), [openDocument, selectTurn, hasReference]);
  return (
    <DocumentOpenContext.Provider value={documentActions}>
      <div className="flex h-full min-h-0 overflow-hidden">
        <div className="flex min-h-0 min-w-0 flex-1 flex-col">{children}</div>
        {references.length > 0 ? (
          <ReferencesRail
            references={references}
            question={openTurn?.question}
            activeFileId={activeFileId}
            expanded={railExpanded}
            onExpandedChange={setRailExpanded}
            onOpen={openDocument}
          />
        ) : null}
      </div>
      {openDoc && references.length > 0 ? (
        <SourceDocumentViewer
          fileId={openDoc.fileId}
          href={openDoc.href}
          references={references}
          serverKnown={recordedServers.length > 0}
          onClose={() => {
            setOpenDoc(null);
            setActiveFileId(null);
          }}
          onActiveFile={showFile}
          onOpenDocument={openDocument}
        />
      ) : null}
    </DocumentOpenContext.Provider>
  );
}
