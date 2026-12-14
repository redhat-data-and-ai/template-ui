import type { Message } from '@langchain/langgraph-sdk';

type TranscriptCall = { id?: string; transcript?: unknown; args?: unknown };

function toolCallsOf(message: Message): TranscriptCall[] {
  const calls = (message as Message & { tool_calls?: TranscriptCall[] }).tool_calls;
  return Array.isArray(calls) ? calls : [];
}

function argsAreEmpty(args: unknown): boolean {
  if (args == null) return true;
  if (typeof args === 'string') return args.trim().length === 0;
  if (typeof args === 'object') return Object.keys(args as object).length === 0;
  return false;
}

/** Keep a subagent stream that exists only on the messages already on screen. */
export function withLocalTranscripts(local: Message[], server: Message[]): Message[] {
  const transcripts = new Map<string, unknown>();
  const argsById = new Map<string, unknown>();
  for (const message of local) {
    for (const call of toolCallsOf(message)) {
      if (!call.id) continue;
      if (call.transcript) transcripts.set(call.id, call.transcript);
      if (!argsAreEmpty(call.args)) argsById.set(call.id, call.args);
    }
  }
  if (transcripts.size === 0 && argsById.size === 0) return server;
  return server.map((message) => {
    const calls = toolCallsOf(message);
    if (calls.length === 0) return message;
    let changed = false;
    const tool_calls = calls.map((call) => {
      if (!call.id) return call;
      const transcript = transcripts.get(call.id);
      const localArgs = argsById.get(call.id);
      const fillArgs = localArgs !== undefined && argsAreEmpty(call.args);
      if (transcript === undefined && !fillArgs) return call;
      changed = true;
      return {
        ...call,
        ...(transcript !== undefined ? { transcript } : {}),
        ...(fillArgs ? { args: localArgs } : {}),
      };
    });
    return changed ? { ...message, tool_calls } as Message : message;
  });
}
