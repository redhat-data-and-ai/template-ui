import { useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import rehypeSanitize from "rehype-sanitize";
import { ChevronLeft, ChevronRight, FileText, RotateCcw, X, ZoomIn, ZoomOut } from "lucide-react";
import { markdownSanitizeSchema } from "../lib/markdown-sanitize";
import { fileIdFromCitationHref, fileIdFromDocumentUrl, isInAppHref, viewerPages, viewerStartIndex, type DocumentReference } from "../lib/document-references";
import { forgetPageImage, loadPageImages, peekPageImage } from "../lib/processed-document";
import { DocumentOpenContext } from "./document-open-context";
import { callMcpAppTool, McpAuthorizationRequired } from "../services/mcp-apps-api";
import { openMcpOAuthPopup, startMcpOAuthConnect, verifyMcpOAuthConnected } from "../services/mcp-oauth-api";
import type { CitationImage } from "../../server/citation-images";

function excerpt(text: string): string {
  const plain = text.replace(/^#+\s*/gm, "").replace(/\s+/g, " ").trim();
  if (plain.length <= 140) return plain;
  return `${plain.slice(0, 137)}...`;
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

function PageImage({ title, image }: { title: string; image: CitationImage }) {
  return (
    <img
      src={`data:${image.mimeType};base64,${image.data}`}
      alt={`${title} page`}
      className="bg-white shadow-2xl"
      style={{ width: "850px" }}
    />
  );
}

function DocumentPaper({
  title,
  markdown,
  image,
  loading,
  onOpenDocument,
}: {
  title: string;
  markdown: string;
  image: CitationImage | null;
  loading: boolean;
  onOpenDocument?: (fileId: string, href?: string) => void;
}) {
  if (image) return <PageImage title={title} image={image} />;
  if (markdown) {
    return <DocumentArticle markdown={markdown} onOpenDocument={onOpenDocument} />;
  }
  if (loading) {
    return <p className="mt-20 text-sm text-neutral-200">Loading the page...</p>;
  }
  return <p className="mt-20 text-sm text-muted-foreground">This document was not in the retrieved passages.</p>;
}

function PassageLink({
  href,
  children,
  onOpenDocument,
}: {
  href?: string;
  children?: ReactNode;
  onOpenDocument?: (fileId: string, href?: string) => void;
}) {
  const documents = useContext(DocumentOpenContext);
  const link = typeof href === "string" ? href : "";
  const fileId = fileIdFromCitationHref(link);
  const linkedDocument = fileIdFromDocumentUrl(link);
  const opens = Boolean(fileId) && !(linkedDocument && !documents?.hasReference(fileId));
  if (fileId && opens && onOpenDocument) {
    return (
      <button type="button" className="citation-link" onClick={() => onOpenDocument(fileId, link)}>
        {children}
      </button>
    );
  }
  if (isInAppHref(link, globalThis.location?.origin ?? "")) return <span>{children}</span>;
  return <a href={link} target="_blank" rel="noopener noreferrer">{children}</a>;
}

function DocumentArticle({
  markdown,
  onOpenDocument,
}: {
  markdown: string;
  onOpenDocument?: (fileId: string, href?: string) => void;
}) {
  return (
    <article
      className="prose prose-neutral max-w-none bg-white px-10 py-8 text-neutral-900 shadow-2xl"
      style={{ width: "850px" }}
    >
      {markdown ? (
        <ReactMarkdown
          remarkPlugins={[remarkGfm]}
          rehypePlugins={[[rehypeSanitize, markdownSanitizeSchema]]}
          components={{
            a: ({ href, children }) => (
              <PassageLink href={typeof href === "string" ? href : undefined} onOpenDocument={onOpenDocument}>{children}</PassageLink>
            ),
          }}
        >
          {markdown}
        </ReactMarkdown>
      ) : null}
    </article>
  );
}

function pageCaption(page: number | null, index: number, count: number): string {
  const where = count > 1 ? `${index + 1} of ${count}` : "";
  const label = page != null ? `Page ${page}` : "Document";
  return [label, where].filter(Boolean).join(" · ");
}

function startingChunkId(pages: ReturnType<typeof viewerPages>, fileId: string, href: string): string | null {
  return pages[viewerStartIndex(pages, fileId, href)]?.chunkId ?? null;
}

export function SourceDocumentViewer({
  fileId,
  href = "",
  references,
  serverKnown,
  onClose,
  onActiveFile,
  onOpenDocument,
}: {
  fileId: string;
  href?: string;
  references: readonly DocumentReference[];
  serverKnown: boolean;
  onClose: () => void;
  onActiveFile?: (fileId: string) => void;
  onOpenDocument?: (fileId: string, href?: string) => void;
}) {
  const pages = useMemo(() => viewerPages(references), [references]);
  const pagesRef = useRef(pages);
  const dialogRef = useRef<HTMLDivElement>(null);
  const authServerRef = useRef<string | null>(null);
  const oauthOriginRef = useRef<string | null>(null);
  const indexRef = useRef(0);
  pagesRef.current = pages;
  const [selectedChunkId, setSelectedChunkId] = useState<string | null>(() => startingChunkId(pages, fileId, href));
  const [selectedIndex, setSelectedIndex] = useState(() => viewerStartIndex(pages, fileId, href));
  const [selectedPlace, setSelectedPlace] = useState<{ fileId: string; page: number | null } | null>(() => {
    const start = viewerStartIndex(pages, fileId, href);
    const page = pages[start];
    return page ? { fileId: page.fileId, page: page.page } : null;
  });
  const [zoom, setZoom] = useState(1);
  const [loadingChunk, setLoadingChunk] = useState<string | null>(null);
  const [holdMissing, setHoldMissing] = useState(false);
  const [authServer, setAuthServer] = useState<string | null>(null);
  const [connecting, setConnecting] = useState(false);
  authServerRef.current = authServer;
  const index = useMemo(() => {
    if (selectedChunkId) {
      const found = pages.findIndex((page) => page.chunkId === selectedChunkId);
      if (found >= 0) return found;
    }
    if (selectedPlace) {
      const found = pages.findIndex((page) => !page.chunkId && page.fileId === selectedPlace.fileId && page.page === selectedPlace.page);
      if (found >= 0) return found;
    }
    if (pages.length === 0) return 0;
    return Math.min(selectedIndex, pages.length - 1);
  }, [pages, selectedChunkId, selectedIndex, selectedPlace]);
  indexRef.current = index;
  const current = pages[index] ?? pages[0];
  const title = current?.title ?? "Document";
  const markdown = current?.text ?? "";
  const storedImage = current?.pipeline && current.chunkId
    ? peekPageImage(current.pipeline, current.chunkId)
    : undefined;
  const noPageImage = storedImage === null;
  const image = storedImage == null ? null : storedImage;
  const loading = loadingChunk != null && loadingChunk === current?.chunkId;
  const showMissing = noPageImage || holdMissing;
  const canShowDocument = Boolean(current?.pipeline && current.chunkId && storedImage === undefined && !holdMissing && !authServer && serverKnown);
  const needsAuth = Boolean(authServer) && storedImage == null && serverKnown;
  const missingServer = Boolean(current?.pipeline && current.chunkId && !serverKnown);

  function requestPage(page: { pipeline: string; chunkId: string | null } | undefined): void {
    if (!page?.pipeline || !page.chunkId || loadingChunk === page.chunkId) return;
    const chunkId = page.chunkId;
    setLoadingChunk(chunkId);
    loadPageImages(page.pipeline, chunkId, [], callMcpAppTool).then(() => {
      if (pagesRef.current[indexRef.current]?.chunkId === chunkId) setAuthServer(null);
    }).catch((error: unknown) => {
      if (pagesRef.current[indexRef.current]?.chunkId !== chunkId) return;
      setAuthServer(error instanceof McpAuthorizationRequired ? error.mcpName : null);
    }).finally(() => {
      setHoldMissing(false);
      setLoadingChunk((currentId) => currentId === chunkId ? null : currentId);
    });
  }

  function showPage(next: number): void {
    const bounded = Math.max(0, Math.min(next, Math.max(pages.length - 1, 0)));
    setSelectedIndex(bounded);
    setSelectedChunkId(pages[bounded]?.chunkId ?? "");
    setSelectedPlace(pages[bounded] ? { fileId: pages[bounded].fileId, page: pages[bounded].page } : null);
  }

  function showInDocument(): void {
    requestPage(pages[index]);
  }

  async function authenticate(): Promise<void> {
    const server = authServer;
    if (!server || connecting) return;
    setConnecting(true);
    try {
      const { authorize_url: authorizeUrl } = await startMcpOAuthConnect(server);
      oauthOriginRef.current = openMcpOAuthPopup(authorizeUrl).origin;
    } catch {
      oauthOriginRef.current = null;
    } finally {
      setConnecting(false);
    }
  }

  function retryPage(): void {
    const page = pages[index];
    if (!page?.pipeline || !page.chunkId || loadingChunk === page.chunkId) return;
    forgetPageImage(page.pipeline, page.chunkId);
    setHoldMissing(true);
    showInDocument();
  }

  useEffect(() => {
    const start = viewerStartIndex(pagesRef.current, fileId, href);
    const page = pagesRef.current[start];
    setSelectedIndex(start);
    setSelectedChunkId(page?.chunkId ?? "");
    setSelectedPlace(page ? { fileId: page.fileId, page: page.page } : null);
    setAuthServer(null);
  }, [fileId, href]);

  useEffect(() => {
    const previouslyFocused = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const dialog = dialogRef.current;
    dialog?.focus();
    const onTab = (event: KeyboardEvent) => {
      if (event.key !== "Tab" || !dialog) return;
      const items = [...dialog.querySelectorAll<HTMLElement>("button, a[href], input, select, textarea")]
        .filter((item) => !item.hasAttribute("disabled"));
      if (items.length === 0) return;
      const first = items[0];
      const last = items[items.length - 1];
      if (event.shiftKey && (document.activeElement === dialog || document.activeElement === first)) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && document.activeElement === last) {
        event.preventDefault();
        first.focus();
      }
    };
    dialog?.addEventListener("keydown", onTab);
    return () => {
      dialog?.removeEventListener("keydown", onTab);
      previouslyFocused?.focus();
    };
  }, []);

  useEffect(() => {
    const finishSignIn = (server: string) => {
      void verifyMcpOAuthConnected(server).then((connected) => {
        if (!connected || authServerRef.current !== server) return;
        setAuthServer(null);
      });
    };
    const onMessage = (event: MessageEvent) => {
      const server = authServerRef.current;
      if (!server) return;
      const allowed = [window.location.origin, oauthOriginRef.current].filter((origin): origin is string => Boolean(origin));
      if (!allowed.includes(event.origin)) return;
      const data = event.data as { type?: string; mcp_name?: string } | null;
      if (data?.type !== "mcp_oauth_done" || data.mcp_name !== server) return;
      finishSignIn(server);
    };
    const onFocus = () => {
      const server = authServerRef.current;
      if (server) finishSignIn(server);
    };
    window.addEventListener("message", onMessage);
    window.addEventListener("focus", onFocus);
    return () => {
      window.removeEventListener("message", onMessage);
      window.removeEventListener("focus", onFocus);
    };
  }, []);

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") onClose();
      if (event.key === "ArrowRight" || event.key === "ArrowLeft") {
        const next = event.key === "ArrowRight"
          ? Math.min(indexRef.current + 1, Math.max(pagesRef.current.length - 1, 0))
          : Math.max(indexRef.current - 1, 0);
        setSelectedIndex(next);
        setSelectedChunkId(pagesRef.current[next]?.chunkId ?? "");
        setSelectedPlace(pagesRef.current[next] ? { fileId: pagesRef.current[next].fileId, page: pagesRef.current[next].page } : null);
      }
      if (event.key === "+" || event.key === "=") setZoom((value) => Math.min(value + 0.25, 3));
      if (event.key === "-") setZoom((value) => Math.max(value - 0.25, 0.5));
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  useEffect(() => {
    const page = pages[index];
    if (!page) return;
    onActiveFile?.(page.fileId);
  }, [index, pages, onActiveFile]);

  const cited = current?.text ? excerpt(current.text) : "";
  const pageLabel = pageCaption(current?.page ?? null, index, pages.length);

  return createPortal(
    <div ref={dialogRef} tabIndex={-1} className="fixed inset-0 z-[500] flex flex-col bg-background/95 backdrop-blur-sm outline-none" role="dialog" aria-modal="true" aria-label={title}>
      <ViewerToolbar
        title={title}
        pageLabel={pageLabel}
        zoom={zoom}
        onZoomIn={() => setZoom((value) => Math.min(value + 0.25, 3))}
        onZoomOut={() => setZoom((value) => Math.max(value - 0.25, 0.5))}
        onReset={() => setZoom(1)}
        onPrev={() => showPage(Math.max(index - 1, 0))}
        onNext={() => showPage(Math.min(index + 1, Math.max(pages.length - 1, 0)))}
        canPrev={index > 0}
        canNext={index < pages.length - 1}
        showNav={pages.length > 1}
        onClose={onClose}
      />
      <div className="flex flex-1 justify-center overflow-auto bg-neutral-900/50 p-6">
        <div style={{ transform: `scale(${zoom})`, transformOrigin: "top center" }}>
          <DocumentPaper title={title} markdown={markdown} image={image} loading={loading && markdown.length === 0} onOpenDocument={onOpenDocument} />
        </div>
      </div>
      {cited || canShowDocument || showMissing || needsAuth || missingServer ? (
        <div className="flex items-center gap-3 border-t border-border bg-yellow-500/5 px-4 py-3">
          {cited ? (
            <>
              <div className="h-3 w-3 rounded-sm border border-yellow-400 bg-yellow-400/30" />
              <p className="min-w-0 flex-1 text-xs text-muted-foreground">
                <span className="font-medium text-foreground">Cited passage</span>
                {": "}
                {cited}
              </p>
            </>
          ) : <span className="flex-1" />}
          {missingServer ? (
            <p className="shrink-0 text-sm text-muted-foreground">Couldn't find the document server for this citation.</p>
          ) : needsAuth ? (
            <>
              <p className="shrink-0 text-sm text-muted-foreground">Sign in to view this page.</p>
              <button
                type="button"
                onClick={() => void authenticate()}
                disabled={connecting || loading}
                className="shrink-0 rounded-md bg-primary px-4 py-2 text-sm font-semibold text-primary-foreground shadow-sm hover:bg-primary/90 disabled:opacity-60"
              >
                Authenticate
              </button>
            </>
          ) : canShowDocument ? (
            <button
              type="button"
              onClick={showInDocument}
              disabled={loading}
              className="shrink-0 rounded-md bg-primary px-4 py-2 text-sm font-semibold text-primary-foreground shadow-sm hover:bg-primary/90 disabled:opacity-60"
            >
              {loading ? "Loading the page..." : "Show in document"}
            </button>
          ) : showMissing ? (
            <>
              <p className="shrink-0 text-sm text-muted-foreground">No page image for this source.</p>
              <button
                type="button"
                onClick={retryPage}
                disabled={loading}
                className="shrink-0 rounded-md bg-primary px-4 py-2 text-sm font-semibold text-primary-foreground shadow-sm hover:bg-primary/90 disabled:opacity-60"
              >
                {loading ? "Loading the page..." : "Retry"}
              </button>
            </>
          ) : null}
        </div>
      ) : null}
    </div>,
    document.body,
  );
}
