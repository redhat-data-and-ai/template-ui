import { useImperativeHandle, useLayoutEffect, useRef, type ComponentPropsWithRef } from 'react';

function resizeToFit(textarea: HTMLTextAreaElement) {
  const scrollTop = textarea.scrollTop;
  textarea.style.height = 'auto';
  textarea.style.height = `${textarea.scrollHeight}px`;
  textarea.scrollTop = scrollTop;
}

export function AutosizingTextarea({ ref, value, className, ...props }: ComponentPropsWithRef<'textarea'>) {
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  useImperativeHandle(ref, () => textareaRef.current!, []);

  useLayoutEffect(() => {
    resizeToFit(textareaRef.current!);
  }, [value]);

  useLayoutEffect(() => {
    const textarea = textareaRef.current!;
    if (typeof ResizeObserver === 'undefined') return;

    // Only remeasure when the available width changes and text can rewrap.
    let width = textarea.getBoundingClientRect().width;
    const observer = new ResizeObserver(() => {
      const nextWidth = textarea.getBoundingClientRect().width;
      if (nextWidth === width) return;
      width = nextWidth;
      resizeToFit(textarea);
    });
    observer.observe(textarea, { box: 'border-box' });
    return () => observer.disconnect();
  }, []);

  return (
    <textarea
      {...props}
      ref={textareaRef}
      value={value}
      className={`chat-composer-input ${className ?? ''}`}
      rows={1}
    />
  );
}
