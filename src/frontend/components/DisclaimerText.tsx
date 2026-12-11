import ReactMarkdown, { type Components } from 'react-markdown';
import remarkGfm from 'remark-gfm';
import rehypeSanitize from 'rehype-sanitize';

/**
 * Operator-supplied notice text (for example settings.yaml `service_account.disclaimer`).
 * Supports a small Markdown subset: paragraphs, `- ` bullet lists, bold/italic/code,
 * and links. Raw HTML, images, headings, and tables are not rendered.
 */
const ALLOWED_ELEMENTS = ['p', 'ul', 'ol', 'li', 'a', 'strong', 'em', 'code', 'br'];

/** Only absolute http(s) links stay clickable; anything else renders as plain text. */
function disclaimerUrl(url: string): string {
  return /^https?:\/\//.test(url.trim()) ? url : '';
}

// `!` because the global PatternFly reset otherwise wins over Tailwind list utilities
// (same approach as ServiceAccountsPage).
const components: Components = {
  p: ({ node: _node, ...props }) => <p className="whitespace-pre-line" {...props} />,
  ul: ({ node: _node, ...props }) => <ul className="list-disc! space-y-1.5! pl-5!" {...props} />,
  ol: ({ node: _node, ...props }) => <ol className="list-decimal! space-y-1.5! pl-5!" {...props} />,
  a: ({ node: _node, href, children, ...props }) =>
    href ? (
      <a
        {...props}
        href={href}
        target="_blank"
        rel="noopener noreferrer"
        className="break-all text-primary underline underline-offset-2 hover:opacity-80"
      >
        {children}
      </a>
    ) : (
      <>{children}</>
    ),
  code: ({ node: _node, ...props }) => <code className="rounded bg-muted px-1 py-0.5 text-xs" {...props} />,
};

export function DisclaimerText({ text, testId }: Readonly<{ text: string; testId?: string }>) {
  return (
    <div data-testid={testId} className="grid gap-2 break-words text-sm leading-6 text-muted-foreground">
      <ReactMarkdown
        remarkPlugins={[remarkGfm]}
        rehypePlugins={[rehypeSanitize]}
        allowedElements={ALLOWED_ELEMENTS}
        unwrapDisallowed
        skipHtml
        urlTransform={disclaimerUrl}
        components={components}
      >
        {text}
      </ReactMarkdown>
    </div>
  );
}
