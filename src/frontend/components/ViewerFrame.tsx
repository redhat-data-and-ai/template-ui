import { useCallback, useRef, useState, type ReactNode } from 'react';
import { Maximize2, Minimize2, Network } from 'lucide-react';

export type DisplayMode = 'inline' | 'fullscreen';
export type ViewerDisplay = {
  mode: DisplayMode;
  changeMode: (requested: unknown) => DisplayMode;
};

/** Move the same dialog into the browser's top layer without moving or
 * recreating the iframe, losing the viewport, or escaping a chat scroll box. */
export function ViewerFrame({ title, lineage, children }: {
  title: string;
  lineage?: boolean;
  children: (display: ViewerDisplay) => ReactNode;
}) {
  const frame = useRef<HTMLDialogElement>(null);
  const control = useRef<HTMLButtonElement>(null);
  const [mode, setMode] = useState<DisplayMode>('inline');
  const maximized = mode === 'fullscreen';
  const changeMode = useCallback((requested: unknown): DisplayMode => {
    const dialog = frame.current;
    if (!dialog || (requested !== 'fullscreen' && requested !== 'inline')) return mode;
    if (mode === requested) return mode;
    dialog.close();
    if (requested === 'fullscreen') {
      dialog.showModal();
    } else {
      dialog.open = true;
    }
    setMode(requested);
    control.current?.focus({preventScroll: true});
    return requested;
  }, [mode]);
  return (
    <dialog ref={frame} open aria-label={title} role={maximized ? 'dialog' : 'region'}
      data-testid={lineage ? 'lineage-viewer' : 'interactive-viewer'}
      onKeyDown={event => {
        if (!maximized || event.key !== 'Escape' || event.defaultPrevented) return;
        event.stopPropagation();
        event.preventDefault();
        changeMode('inline');
      }}
      onCancel={event => {event.preventDefault(); changeMode('inline');}}
      className={'flex min-w-0 flex-col overflow-hidden bg-card text-card-foreground p-0 border-0 ' +
        (maximized ? 'fixed inset-0 m-auto h-[100dvh] w-screen max-w-none max-h-none backdrop:bg-black/60'
                   : 'relative inset-auto m-0 w-full max-w-full')}>
      <div className="flex shrink-0 items-center gap-2 px-3 py-2 border-b border-border/60">
        {lineage && <Network size={16} aria-hidden="true" className="text-primary" />}
        <span className="text-sm font-semibold truncate">{title}</span>
        <button ref={control} type="button" aria-label={maximized ? 'Exit fullscreen' : 'Expand viewer'}
          title={maximized ? 'Exit fullscreen (Esc)' : 'Expand viewer'}
          className="rounded-md p-2 text-muted-foreground hover:bg-muted hover:text-card-foreground focus-visible:ring-2"
          style={{marginInlineStart:'auto'}}
          onClick={() => changeMode(maximized ? 'inline' : 'fullscreen')}>
          {maximized ? <Minimize2 size={16} /> : <Maximize2 size={16} />}
        </button>
      </div>
      <div className={maximized ? 'min-h-0 flex-1' : 'w-full'}>
        {children({mode, changeMode})}
      </div>
    </dialog>
  );
}
