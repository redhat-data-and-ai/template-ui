import { useCallback, useEffect, useRef, useState } from 'react';
import {
  Alert,
  AlertActionCloseButton,
  Button,
  TextInput,
} from '@patternfly/react-core';
import { Bot, CheckCircle, Link2, XCircle } from 'lucide-react';
import {
  openMcpOAuthPopup,
  startMcpOAuthConnect,
  verifyMcpOAuthConnected,
} from '../services/mcp-oauth-api';
import type { InterruptInfo } from '../types/deep-agent';

interface InterruptBannerProps {
  readonly interrupt: InterruptInfo;
  readonly isSubmitting?: boolean;
  readonly onResume: (response: string) => void | boolean | Promise<void | boolean>;
  readonly onDismiss: () => void;
  /** Fill a subagent card instead of lining up under a main reply. */
  readonly embedded?: boolean;
}

function isToolApproval(value: string): boolean {
  const lower = value.toLowerCase();
  return lower.includes('approve') || lower.includes('confirm') || lower.includes('permission')
    || lower.includes('allow') || lower.includes('proceed');
}

function interruptValueAsString(value: string | object): string {
  if (typeof value === 'string') return value;
  return JSON.stringify(value, null, 2);
}

interface UserQuestion {
  question: string;
  options: string[];
}

function parseUserQuestion(interrupt: InterruptInfo): UserQuestion | null {
  const record = readQuestionRecord(interrupt.value);
  if (!record) return null;
  const question = typeof record.question === 'string' ? record.question.trim() : '';
  if (!question) return null;
  const options = Array.isArray(record.options)
    ? record.options
      .filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
      .map((item) => item.trim())
    : [];
  return { question, options };
}

function readQuestionRecord(raw: unknown): { question?: unknown; options?: unknown } | null {
  if (typeof raw === 'string') {
    try {
      return readQuestionRecord(JSON.parse(raw));
    } catch {
      return null;
    }
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  if ((raw as { type?: unknown }).type !== 'user_question') return null;
  return raw as { question?: unknown; options?: unknown };
}

function parseMcpAuthPayload(interrupt: InterruptInfo): InterruptInfo['payload'] | null {
  if (interrupt.payload?.type === 'mcp_auth_required') {
    return interrupt.payload;
  }
  const raw = interrupt.value;
  if (typeof raw === 'object' && raw !== null && (raw as { type?: string }).type === 'mcp_auth_required') {
    return raw as unknown as NonNullable<InterruptInfo['payload']>;
  }
  if (typeof raw !== 'string') return null;
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (
      parsed
      && typeof parsed === 'object'
      && (parsed as { type?: string }).type === 'mcp_auth_required'
    ) {
      return parsed as InterruptInfo['payload'];
    }
  } catch {
    // not JSON — fall through
  }
  return null;
}

function questionAnswer(selected: Set<string>, typed: string): string {
  const parts: string[] = [];
  if (selected.size > 0) parts.push(Array.from(selected).join(', '));
  const text = typed.trim();
  if (text) parts.push(text);
  return parts.join('; ');
}

export function InterruptBanner({ interrupt, onResume, onDismiss, isSubmitting = false, embedded = false }: InterruptBannerProps) {
  const [response, setResponse] = useState('');
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [oauthReady, setOauthReady] = useState(false);
  const [connecting, setConnecting] = useState(false);
  const [connectError, setConnectError] = useState<string | null>(null);
  const [oauthOrigin, setOauthOrigin] = useState<string | null>(null);
  const sent = useRef(false);

  const mcpAuth = parseMcpAuthPayload(interrupt);
  const userQuestion = parseUserQuestion(interrupt);

  const verifyAndSetReady = useCallback(async (mcpName: string) => {
    const connected = await verifyMcpOAuthConnected(mcpName);
    if (connected) {
      setOauthReady(true);
      setConnectError(null);
    }
  }, []);

  useEffect(() => {
    if (!mcpAuth) return undefined;

    const handler = (event: MessageEvent) => {
      const allowedOrigins = [window.location.origin, oauthOrigin].filter(Boolean);
      if (allowedOrigins.length > 0 && !allowedOrigins.includes(event.origin)) return;
      const data = event.data as { type?: string; mcp_name?: string } | null;
      if (data?.type === 'mcp_oauth_done' && data.mcp_name === mcpAuth.mcp_name) {
        void verifyAndSetReady(mcpAuth.mcp_name);
      }
    };

    const onFocus = () => {
      if (!oauthReady) {
        void verifyAndSetReady(mcpAuth.mcp_name);
      }
    };

    window.addEventListener('message', handler);
    window.addEventListener('focus', onFocus);
    return () => {
      window.removeEventListener('message', handler);
      window.removeEventListener('focus', onFocus);
    };
  }, [mcpAuth, oauthReady, oauthOrigin, verifyAndSetReady]);

  const handleConnect = useCallback(async () => {
    if (!mcpAuth) return;
    setOauthOrigin(null);
    setConnecting(true);
    setConnectError(null);
    try {
      const { authorize_url } = await startMcpOAuthConnect(mcpAuth.mcp_name);
      const { origin } = openMcpOAuthPopup(authorize_url);
      setOauthOrigin(origin);
    } catch (err) {
      setConnectError(err instanceof Error ? err.message : 'Connect failed');
    } finally {
      setConnecting(false);
    }
  }, [mcpAuth]);

  if (mcpAuth) {
    return (
      <div className="w-full space-y-0 animate-fadeInUpSmooth">
        <div className="flex items-start gap-3">
          <div className="w-8 h-8 rounded-full bg-muted flex items-center justify-center shrink-0 mt-0.5">
            <Bot className="w-4 h-4 text-muted-foreground" />
          </div>
          <div className="flex-1 min-w-0">
            <div className="prose prose-sm max-w-none text-foreground">
              <p>
                To access external tools, you need to authenticate first.
                Click the button below to securely connect your account.
              </p>
            </div>
            {connectError && (
              <p className="text-sm text-red-600 mt-2">{connectError}</p>
            )}
            <div className="mt-3">
              {!oauthReady ? (
                <Button
                  variant="primary"
                  size="sm"
                  icon={<Link2 className="w-3.5 h-3.5" />}
                  isLoading={connecting}
                  onClick={() => void handleConnect()}
                >
                  Authenticate
                </Button>
              ) : (
                <Button
                  variant="primary"
                  size="sm"
                  icon={<CheckCircle className="w-3.5 h-3.5" />}
                  isDisabled={isSubmitting}
                  onClick={() => onResume('continue')}
                >
                  Continue
                </Button>
              )}
            </div>
          </div>
        </div>
      </div>
    );
  }

  const send = (value: string) => {
    if (isSubmitting || sent.current || !value || interrupt.resumable === false) return;
    sent.current = true;
    Promise.resolve(onResume(value)).then(
      (ok) => { if (ok === false) sent.current = false; },
      () => { sent.current = false; },
    );
  };

  if (userQuestion) {
    const answer = questionAnswer(selected, response);
    const toggleOption = (option: string) => {
      setSelected((prev) => {
        const next = new Set(prev);
        if (next.has(option)) next.delete(option);
        else next.add(option);
        return next;
      });
    };
    const fields = (
      <>
          <p className="text-sm mb-3 whitespace-pre-wrap">{userQuestion.question}</p>
          {userQuestion.options.length > 0 && (
            <div className="flex flex-wrap gap-2 mb-3">
              {userQuestion.options.map((option, index) => {
                const isSelected = selected.has(option);
                return (
                  <button
                    key={`${index}-${option}`}
                    type="button"
                    aria-pressed={isSelected}
                    onClick={() => toggleOption(option)}
                    className={[
                      'px-3 py-1.5 rounded-lg text-sm border transition-all',
                      isSelected
                        ? 'bg-primary text-primary-foreground border-primary shadow-sm'
                        : 'bg-muted/50 text-foreground border-border hover:bg-muted hover:border-foreground/20',
                    ].join(' ')}
                  >
                    <span className="inline-flex items-center gap-1.5">
                      <span
                        aria-hidden="true"
                        className={[
                          'inline-flex items-center justify-center w-4 h-4 rounded border text-[10px] font-bold transition-colors',
                          isSelected
                            ? 'bg-primary-foreground text-primary border-primary-foreground'
                            : 'border-muted-foreground/40 text-transparent',
                        ].join(' ')}
                      >
                        {isSelected ? '✓' : ''}
                      </span>
                      {option}
                    </span>
                  </button>
                );
              })}
            </div>
          )}
          <div className="flex items-center gap-2">
            <TextInput
              value={response}
              onChange={(_e, val) => setResponse(val)}
              onKeyDown={(e) => {
                if (e.nativeEvent.isComposing || e.key !== 'Enter') return;
                send(answer);
              }}
              placeholder={userQuestion.options.length > 0 ? 'Or type your own answer...' : 'Type your answer...'}
              aria-label="Your answer"
              className="flex-1"
            />
            <Button
              variant="primary"
              size="sm"
              isDisabled={isSubmitting || interrupt.resumable === false || !answer}
              onClick={() => send(answer)}
            >
              Send{selected.size > 0 ? ` (${selected.size})` : ''}
            </Button>
            <Button
              variant="secondary"
              size="sm"
              isDisabled={isSubmitting || interrupt.resumable === false}
              onClick={() => send('The user skipped this question.')}
            >
              Skip
            </Button>
          </div>
          {selected.size > 0 && (
            <p className="text-xs text-muted-foreground mt-1.5">
              Selected: {Array.from(selected).join(', ')}
            </p>
          )}
      </>
    );
    if (embedded) {
      return (
        <div role="region" aria-label="Question from the agent">
          {fields}
        </div>
      );
    }
    return (
      <div className="mb-3 flex items-start gap-3" role="region" aria-label="Question from the agent">
        <div className="w-8 shrink-0" aria-hidden="true" />
        <div className="min-w-0 flex-1 max-w-[85%] sm:max-w-[80%]">
          {fields}
        </div>
      </div>
    );
  }

  const valueStr = interruptValueAsString(interrupt.value);
  const approval = isToolApproval(valueStr);

  if (approval) {
    return (
      <div className="mx-4 mb-3" role="alert">
        <Alert
          variant="warning"
          title="Action Required"
          isInline
          actionClose={<AlertActionCloseButton onClose={onDismiss} />}
        >
          <p className="text-sm mb-3 whitespace-pre-wrap">{valueStr}</p>
          <div className="flex items-center gap-2">
            <Button
              variant="primary"
              size="sm"
              icon={<CheckCircle className="w-3.5 h-3.5" />}
              isDisabled={isSubmitting}
              onClick={() => onResume('approved')}
            >
              Approve
            </Button>
            <Button
              variant="danger"
              size="sm"
              icon={<XCircle className="w-3.5 h-3.5" />}
              isDisabled={isSubmitting}
              onClick={() => onResume('rejected')}
            >
              Reject
            </Button>
          </div>
        </Alert>
      </div>
    );
  }

  return (
    <div className="mx-4 mb-3" role="alert">
      <Alert
        title="Input Required"
        isInline
        actionClose={<AlertActionCloseButton onClose={onDismiss} />}
      >
        <p className="text-sm mb-3 whitespace-pre-wrap">{valueStr}</p>
        <div className="flex items-center gap-2">
          <TextInput
            value={response}
            onChange={(_e, val) => setResponse(val)}
            onKeyDown={(e) => {
              if (!isSubmitting && e.key === 'Enter' && response.trim()) onResume(response.trim());
            }}
            placeholder="Type your response..."
            aria-label="Interrupt response"
            className="flex-1"
          />
          <Button
            variant="primary"
            size="sm"
            isDisabled={isSubmitting || !response.trim()}
            onClick={() => onResume(response.trim())}
          >
            Send
          </Button>
        </div>
      </Alert>
    </div>
  );
}
