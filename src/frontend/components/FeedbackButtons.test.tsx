import React from 'react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { act, render, renderHook, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { Provider } from 'react-redux';
import { createTestStore } from '../test-utils/createTestStore';
import { addChat } from '../redux/slices/chats';
import { useAppSelector } from '../redux/hooks';
import {
  FeedbackButtons,
  FeedbackCommentBox,
  useFeedback,
  type FeedbackButtonsProps,
  type FeedbackState,
} from './FeedbackButtons';

vi.mock('../services/feedback-api', () => ({
  submitFeedback: vi.fn(),
}));

import { submitFeedback } from '../services/feedback-api';

const submitMock = vi.mocked(submitFeedback);

type Store = ReturnType<typeof createTestStore>;

function makeStore(): Store {
  const store = createTestStore();
  store.dispatch(
    addChat({
      id: 'chat-1',
      title: 't',
      timestamp: '',
      preview: '',
      messages: [],
      historicalActivities: {},
      feedback: {},
    }),
  );
  return store;
}

/** Reads persisted feedback from the store like the real message view does. */
function Harness(props: Omit<FeedbackButtonsProps, 'existingFeedback'>) {
  const existing = useAppSelector(
    (s) => s.chats.chats.find((c) => c.id === props.chatId)?.feedback?.[props.messageId] ?? null,
  );
  const fb = useFeedback({ ...props, existingFeedback: existing });
  return (
    <div>
      <FeedbackButtons fb={fb} />
      <FeedbackCommentBox fb={fb} />
    </div>
  );
}

function renderHarness(props: Partial<FeedbackButtonsProps> = {}, store = makeStore()) {
  const merged = { messageId: 'msg-1', traceId: 'trace-1', chatId: 'chat-1', userId: 'u1', ...props };
  render(
    <Provider store={store}>
      <Harness {...merged} />
    </Provider>,
  );
  return store;
}

const upBtn = () => screen.getByRole('button', { name: 'Rate response as helpful' });
const downBtn = () => screen.getByRole('button', { name: 'Rate response as not helpful' });
const commentBox = () => screen.queryByPlaceholderText('What went wrong? (optional)');

function deferred() {
  let resolve!: () => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<void>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

beforeEach(() => {
  submitMock.mockReset();
  submitMock.mockResolvedValue(undefined);
});

describe('FeedbackButtons + useFeedback', () => {
  it('renders both buttons enabled and unpressed initially', () => {
    renderHarness();
    expect(upBtn()).toBeEnabled();
    expect(downBtn()).toBeEnabled();
    expect(upBtn()).toHaveAttribute('aria-pressed', 'false');
    expect(downBtn()).toHaveAttribute('aria-pressed', 'false');
    expect(commentBox()).not.toBeInTheDocument();
  });

  it('submits thumbs-up and locks the buttons', async () => {
    const user = userEvent.setup();
    const store = renderHarness();
    await user.click(upBtn());

    expect(submitMock).toHaveBeenCalledWith({
      traceId: 'trace-1',
      name: 'thumbs-up',
      value: 1.0,
      comment: undefined,
      threadId: 'chat-1',
      messageId: 'msg-1',
      userId: 'u1',
    });
    await waitFor(() => expect(upBtn()).toHaveAttribute('aria-pressed', 'true'));
    expect(upBtn()).toBeDisabled();
    expect(downBtn()).toBeDisabled();
    expect(upBtn()).toHaveClass('text-primary');
    expect(store.getState().chats.chats[0].feedback).toEqual({ 'msg-1': 'up' });
    // no toast for positive feedback
    expect(store.getState().toasts.toasts).toHaveLength(0);
  });

  it('disables buttons while submitting', async () => {
    const user = userEvent.setup();
    const d = deferred();
    submitMock.mockReturnValue(d.promise);
    renderHarness();
    await user.click(upBtn());
    expect(upBtn()).toBeDisabled();
    expect(downBtn()).toBeDisabled();
    await act(async () => d.resolve());
  });

  it('opens the comment box on thumbs-down and cancels it', async () => {
    const user = userEvent.setup();
    renderHarness();
    await user.click(downBtn());
    expect(commentBox()).toBeInTheDocument();
    expect(submitMock).not.toHaveBeenCalled();

    await user.type(commentBox()!, 'meh');
    expect(commentBox()).toHaveValue('meh');
    await user.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(commentBox()).not.toBeInTheDocument();

    // reopening starts with a cleared comment
    await user.click(downBtn());
    expect(commentBox()).toHaveValue('');
  });

  it('cancels the comment box with Escape', async () => {
    const user = userEvent.setup();
    renderHarness();
    await user.click(downBtn());
    await user.type(commentBox()!, 'abc{Escape}');
    expect(commentBox()).not.toBeInTheDocument();
  });

  it('sends thumbs-down with trimmed comment via Send and shows a thank-you toast', async () => {
    const user = userEvent.setup();
    const d = deferred();
    submitMock.mockReturnValue(d.promise);
    const store = renderHarness({ userId: undefined });
    await user.click(downBtn());
    await user.type(commentBox()!, '  wrong answer  ');
    await user.click(screen.getByRole('button', { name: 'Send' }));

    expect(screen.getByRole('button', { name: 'Sending...' })).toBeDisabled();
    expect(submitMock).toHaveBeenCalledWith(
      expect.objectContaining({
        name: 'thumbs-down',
        value: 0.0,
        comment: 'wrong answer',
        userId: 'anonymous',
      }),
    );

    await act(async () => d.resolve());
    await waitFor(() => expect(commentBox()).not.toBeInTheDocument());
    expect(downBtn()).toHaveAttribute('aria-pressed', 'true');
    expect(store.getState().chats.chats[0].feedback).toEqual({ 'msg-1': 'down' });
    expect(store.getState().toasts.toasts).toEqual([
      expect.objectContaining({ title: 'Thank you for your feedback', variant: 'info' }),
    ]);
  });

  it('submits on Enter (not Shift+Enter) and ignores duplicate submits while in flight', async () => {
    const user = userEvent.setup();
    const d = deferred();
    submitMock.mockReturnValue(d.promise);
    renderHarness();
    await user.click(downBtn());
    const box = commentBox()!;
    await user.type(box, 'line{Shift>}{Enter}{/Shift}');
    expect(submitMock).not.toHaveBeenCalled();
    expect(box).toHaveValue('line\n');

    await user.type(box, '{Enter}');
    await user.type(box, '{Enter}');
    expect(submitMock).toHaveBeenCalledTimes(1);
    expect(submitMock.mock.calls[0][0].comment).toBe('line');
    await act(async () => d.resolve());
  });

  it('sends an empty comment as undefined', async () => {
    const user = userEvent.setup();
    renderHarness();
    await user.click(downBtn());
    await user.type(commentBox()!, '   {Enter}');
    expect(submitMock.mock.calls[0][0].comment).toBeUndefined();
  });

  it('falls back to chatId as trace id', async () => {
    const user = userEvent.setup();
    renderHarness({ traceId: null });
    await user.click(upBtn());
    expect(submitMock.mock.calls[0][0].traceId).toBe('chat-1');
  });

  it('shows an error toast with the error message on failure and re-enables buttons', async () => {
    const user = userEvent.setup();
    submitMock.mockRejectedValue(new Error('Feedback failed: 500'));
    const store = renderHarness();
    await user.click(upBtn());
    await waitFor(() => expect(store.getState().toasts.toasts).toHaveLength(1));
    expect(store.getState().toasts.toasts[0]).toMatchObject({
      title: 'Feedback failed',
      message: 'Feedback failed: 500',
      variant: 'danger',
    });
    expect(upBtn()).toBeEnabled();
    expect(upBtn()).toHaveAttribute('aria-pressed', 'false');
  });

  it('uses a generic message when a non-Error is thrown', async () => {
    const user = userEvent.setup();
    submitMock.mockRejectedValue('nope');
    const store = renderHarness();
    await user.click(downBtn());
    await user.click(screen.getByRole('button', { name: 'Send' }));
    await waitFor(() => expect(store.getState().toasts.toasts).toHaveLength(1));
    expect(store.getState().toasts.toasts[0].message).toBe('Please try again.');
    // comment box stays open after failure
    expect(commentBox()).toBeInTheDocument();
  });
});

describe('useFeedback guards', () => {
  function hook(props: Partial<FeedbackButtonsProps>) {
    const store = makeStore();
    const wrapper = ({ children }: { children: React.ReactNode }) => (
      <Provider store={store}>{children}</Provider>
    );
    return renderHook(
      () => useFeedback({ messageId: 'm', traceId: 't', chatId: 'chat-1', ...props }),
      { wrapper },
    );
  }

  it('is disabled and ignores actions when feedback already exists', async () => {
    const { result } = hook({ existingFeedback: 'down' });
    expect(result.current.disabled).toBe(true);
    await act(async () => {
      result.current.handleThumbsUp();
      result.current.handleThumbsDown();
      result.current.handleCommentSubmit();
    });
    expect(result.current.showCommentInput).toBe(false);
    expect(submitMock).not.toHaveBeenCalled();
  });

  it('is disabled and does not submit without any trace id', async () => {
    const { result } = hook({ traceId: null, chatId: '' });
    expect(result.current.disabled).toBe(true);
    await act(async () => {
      result.current.handleThumbsUp();
      result.current.handleCommentSubmit();
    });
    expect(submitMock).not.toHaveBeenCalled();
  });

  it('ignores thumbs actions while a submission is in flight', async () => {
    const d = deferred();
    submitMock.mockReturnValue(d.promise);
    const { result } = hook({});
    act(() => result.current.handleThumbsUp());
    expect(result.current.isSubmitting).toBe(true);
    act(() => {
      result.current.handleThumbsUp();
      result.current.handleThumbsDown();
    });
    expect(result.current.showCommentInput).toBe(false);
    expect(submitMock).toHaveBeenCalledTimes(1);
    await act(async () => d.resolve());
    expect(result.current.isSubmitting).toBe(false);
  });
});

describe('FeedbackCommentBox', () => {
  const baseFb: FeedbackState = {
    existingFeedback: null,
    isSubmitting: false,
    showCommentInput: true,
    comment: '',
    disabled: false,
    handleThumbsUp: vi.fn(),
    handleThumbsDown: vi.fn(),
    handleCommentSubmit: vi.fn(),
    setComment: vi.fn(),
    cancelComment: vi.fn(),
  };

  it('renders nothing when feedback already exists even if input was open', () => {
    const { container } = render(<FeedbackCommentBox fb={{ ...baseFb, existingFeedback: 'up' }} />);
    expect(container).toBeEmptyDOMElement();
  });

  it('forwards typing to setComment', async () => {
    const user = userEvent.setup();
    const setComment = vi.fn();
    render(<FeedbackCommentBox fb={{ ...baseFb, setComment }} />);
    await user.type(screen.getByRole('textbox'), 'x');
    expect(setComment).toHaveBeenCalledWith('x');
  });

  it('ignores unrelated keys', async () => {
    const user = userEvent.setup();
    const handleCommentSubmit = vi.fn();
    const cancelComment = vi.fn();
    render(<FeedbackCommentBox fb={{ ...baseFb, handleCommentSubmit, cancelComment }} />);
    await user.type(screen.getByRole('textbox'), 'a{Tab}');
    expect(handleCommentSubmit).not.toHaveBeenCalled();
    expect(cancelComment).not.toHaveBeenCalled();
  });
});
