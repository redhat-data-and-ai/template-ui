import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { BookOpen, ChevronLeft, ChevronRight, FileText, RotateCcw, X, ZoomIn, ZoomOut } from "lucide-react";
import { citationCards, lastTurnId, messagesForTurn, turnIdsWithCitations, type CitationCard } from "../lib/citation-mark";
import { DocumentOpenContext } from "./document-open-context";

function questionOf(messages: readonly unknown[]): string {
  const first = messages[0] as { type?: unknown; content?: unknown } | undefined;
  if (!first || String(first.type).toLowerCase() !== "human") return "";
  const text = typeof first.content === "string" ? first.content : "";
  const line = text.split("\n").map((part) => part.trim()).find(Boolean) ?? "";
  return line.length <= 80 ? line : `${line.slice(0, 77)}...`;
}

type PicturePage = { title: string; page: number | null; image: CitationCard["images"][number] };

function picturePages(cards: CitationCard[]): PicturePage[] {
  return cards.flatMap((card) => card.images.map((image) => ({ title: card.title, page: card.page, image })));
}

function ViewerToolbar({
  title,
  pageLabel,
  zoom,
  onZoomIn,
  onZoomOut,
  onReset,
  onPrev,
  onNext,
  canPrev,
  canNext,
  showNav,
  onClose,
}: {
  title: string;
  pageLabel: string;
  zoom: number;
  onZoomIn: () => void;
  onZoomOut: () => void;
  onReset: () => void;
  onPrev: () => void;
  onNext: () => void;
  canPrev: boolean;
  canNext: boolean;
  showNav: boolean;
  onClose: () => void;
}) {
  return (
    <div className="flex items-center justify-between gap-3 border-b border-border bg-card px-4 py-2">
      <div className="flex min-w-0 items-center gap-3">
        <FileText className="h-5 w-5 shrink-0 text-primary" aria-hidden="true" />
        <div className="min-w-0">
          <h2 className="truncate text-sm font-semibold text-foreground">{title}</h2>
          <p className="text-xs text-muted-foreground">{pageLabel}</p>
        </div>
      </div>
      <div className="flex items-center gap-1">
        {showNav ? (
          <>
            <button type="button" onClick={onPrev} disabled={!canPrev} className="rounded-md p-1.5 hover:bg-muted disabled:opacity-30" aria-label="Previous page">
              <ChevronLeft className="h-4 w-4" />
            </button>
            <button type="button" onClick={onNext} disabled={!canNext} className="rounded-md p-1.5 hover:bg-muted disabled:opacity-30" aria-label="Next page">
              <ChevronRight className="h-4 w-4" />
            </button>
            <div className="mx-2 h-5 w-px bg-border" />
          </>
        ) : null}
        <button type="button" onClick={onZoomOut} className="rounded-md p-1.5 hover:bg-muted" aria-label="Zoom out">
          <ZoomOut className="h-4 w-4" />
        </button>
        <span className="w-12 text-center text-xs text-muted-foreground">{Math.round(zoom * 100)}%</span>
        <button type="button" onClick={onZoomIn} className="rounded-md p-1.5 hover:bg-muted" aria-label="Zoom in">
          <ZoomIn className="h-4 w-4" />
        </button>
        <button type="button" onClick={onReset} className="rounded-md p-1.5 hover:bg-muted" aria-label="Reset zoom">
          <RotateCcw className="h-3.5 w-3.5" />
        </button>
        <div className="mx-2 h-5 w-px bg-border" />
        <button type="button" onClick={onClose} className="rounded-md p-1.5 hover:bg-muted" aria-label="Close document">
          <X className="h-4 w-4" />
        </button>
      </div>
    </div>
  );
}

function PictureView({
  pages,
  index,
  onIndex,
  onClose,
}: {
  pages: PicturePage[];
  index: number;
  onIndex: (next: number) => void;
  onClose: () => void;
}) {
  const [zoom, setZoom] = useState(1);
  const current = pages[index];
  const pageLabel = current?.page != null ? `Page ${current.page} · ${index + 1} of ${pages.length}` : `${index + 1} of ${pages.length}`;

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "ArrowRight") onIndex(Math.min(index + 1, pages.length - 1));
      if (event.key === "ArrowLeft") onIndex(Math.max(index - 1, 0));
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [index, onIndex, pages.length]);

  if (!current) return null;
  return createPortal(
    <div role="dialog" aria-modal="true" aria-label={current.title} className="fixed inset-0 z-[500] flex flex-col bg-background/95 backdrop-blur-sm outline-none">
      <ViewerToolbar
        title={current.title}
        pageLabel={pageLabel}
        zoom={zoom}
        onZoomIn={() => setZoom((value) => Math.min(value + 0.25, 3))}
        onZoomOut={() => setZoom((value) => Math.max(value - 0.25, 0.5))}
        onReset={() => setZoom(1)}
        onPrev={() => onIndex(Math.max(index - 1, 0))}
        onNext={() => onIndex(Math.min(index + 1, pages.length - 1))}
        canPrev={index > 0}
        canNext={index < pages.length - 1}
        showNav={pages.length > 1}
        onClose={onClose}
      />
      <div className="flex flex-1 justify-center overflow-auto bg-neutral-900/50 p-6">
        <div style={{ transform: `scale(${zoom})`, transformOrigin: "top center" }}>
          <img
            src={`data:${current.image.mimeType};base64,${current.image.data}`}
            alt={`${current.title} page`}
            className="bg-white shadow-2xl"
            style={{ width: "850px" }}
          />
        </div>
      </div>
    </div>,
    document.body,
  );
}

export function DocumentChrome({
  messages,
  children,
}: {
  messages: readonly unknown[];
  children: ReactNode;
}) {
  const citedIds = useMemo(() => turnIdsWithCitations(messages), [messages]);
  const latestId = useMemo(() => lastTurnId(messages), [messages]);
  const [openId, setOpenId] = useState<string | null>(null);
  const [expanded, setExpanded] = useState(true);
  const latestSeen = useRef<string | null>(null);
  const openTurnId = openId && citedIds.has(openId) ? openId : latestId;
  const turnMessages = useMemo(() => messagesForTurn(messages, openTurnId), [messages, openTurnId]);
  const cards = useMemo(() => citationCards(turnMessages), [turnMessages]);
  const pages = useMemo(() => picturePages(cards), [cards]);
  const [index, setIndex] = useState<number | null>(null);
  const question = questionOf(turnMessages);

  useEffect(() => {
    if (latestId === latestSeen.current) return;
    latestSeen.current = latestId;
    setOpenId(latestId);
    setIndex(null);
  }, [latestId]);

  const selectTurn = useCallback((turnId: string) => {
    setOpenId(turnId);
    setExpanded(true);
    setIndex(null);
  }, []);
  const actions = useMemo(() => ({ selectTurn }), [selectTurn]);

  return (
    <DocumentOpenContext.Provider value={actions}>
      <div className="flex h-full min-h-0 overflow-hidden">
        <div className="flex min-h-0 min-w-0 flex-1 flex-col">{children}</div>
        {cards.length > 0 && !expanded ? (
          <button
            type="button"
            aria-label="References"
            onClick={() => setExpanded(true)}
            className="flex h-full w-11 shrink-0 flex-col items-center justify-center gap-3 border-l border-border bg-card"
          >
            <BookOpen className="h-4 w-4 text-primary" aria-hidden="true" />
            <span className="text-xs font-semibold tracking-wide text-foreground" style={{ writingMode: "vertical-rl" }}>
              References
            </span>
            <span className="rounded-full bg-primary/15 px-1.5 text-[10px] font-bold text-primary">{cards.length}</span>
          </button>
        ) : null}
        {cards.length > 0 && expanded ? (
          <aside aria-label="References" className="flex h-full w-80 shrink-0 flex-col border-l border-border bg-background">
            <div className="flex items-center justify-between border-b border-border px-3 py-2.5">
              <div className="min-w-0">
                <div className="flex items-center gap-2">
                  <BookOpen className="h-4 w-4 shrink-0 text-primary" aria-hidden="true" />
                  <span className="text-sm font-semibold text-foreground">References</span>
                  <span className="rounded-full bg-muted px-1.5 py-0.5 text-[10px] text-muted-foreground">{cards.length}</span>
                </div>
                {question ? <p className="mt-0.5 truncate pl-6 text-xs text-muted-foreground">{question}</p> : null}
              </div>
              <button type="button" onClick={() => setExpanded(false)} aria-label="Hide references" className="rounded-md p-1 hover:bg-muted">
                <ChevronRight className="h-4 w-4 text-muted-foreground" />
              </button>
            </div>
            <div className="flex-1 space-y-2 overflow-auto p-2">
              {cards.map((card, cardIndex) => (
                <button
                  key={`${card.title}-${cardIndex}`}
                  type="button"
                  onClick={() => setIndex(cards.slice(0, cardIndex).reduce((count, item) => count + item.images.length, 0))}
                  className="w-full rounded-lg border border-border bg-card px-3 py-2 text-left hover:bg-muted/40"
                >
                  <span className="flex items-start gap-2">
                    <FileText className="mt-0.5 h-4 w-4 shrink-0 text-muted-foreground" aria-hidden="true" />
                    <span className="min-w-0">
                      <span className="block text-sm font-medium text-foreground">{card.title}</span>
                      {card.page != null ? <span className="mt-0.5 block text-xs text-muted-foreground">p. {card.page}</span> : null}
                    </span>
                  </span>
                </button>
              ))}
            </div>
          </aside>
        ) : null}
        {index != null && pages[index] ? (
          <PictureView pages={pages} index={index} onIndex={setIndex} onClose={() => setIndex(null)} />
        ) : null}
      </div>
    </DocumentOpenContext.Provider>
  );
}
