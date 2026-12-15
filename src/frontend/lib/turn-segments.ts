import type { Message } from "@langchain/langgraph-sdk";
import { splitMessageParts } from "../../server/message-parts";

/** A clarify tool call counts only once the user has actually answered it. */
export function answeredClarify(toolCall: { name?: string; args?: unknown; content?: unknown }): { question: string; answer: string } | null {
  if (toolCall.name !== 'clarify') return null;
  const args = toolCall.args;
  const question = args && typeof args === 'object' && !Array.isArray(args)
    && typeof (args as { question?: unknown }).question === 'string'
    ? (args as { question: string }).question.trim()
    : '';
  const answer = typeof toolCall.content === 'string' ? toolCall.content.trim() : '';
  if (!answer || answer === 'No preference. Continue with the most reasonable choice.') return null;
  return { question, answer };
}

export interface TurnToolCall {
  id?: string;
  name: string;
  args?: Record<string, unknown>;
  content?: unknown;
  status?: string;
  mcpApp?: unknown;
}

export type TurnThoughtItem =
  | { kind: 'thinking'; text: string }
  | { kind: 'tools'; tools: TurnToolCall[] };

export type TurnSegment =
  | { type: 'thought'; items: TurnThoughtItem[] }
  | { type: 'stream'; text: string };

function messagePieces(message: Message): Array<
  | { kind: 'thinking'; text: string }
  | { kind: 'text'; text: string }
  | { kind: 'tools'; tools: TurnToolCall[] }
> {
  const stored = (message as { thinking?: unknown }).thinking;
  const parts = splitMessageParts(message);
  const thinking = typeof stored === 'string' && stored.length > 0 ? stored : parts.thinking;
  const pieces: Array<
    | { kind: 'thinking'; text: string }
    | { kind: 'text'; text: string }
    | { kind: 'tools'; tools: TurnToolCall[] }
  > = [];
  if (thinking.trim()) pieces.push({ kind: 'thinking', text: thinking });
  if (parts.answer.trim()) pieces.push({ kind: 'text', text: parts.answer });
  const calls = (message as { tool_calls?: TurnToolCall[] }).tool_calls;
  const tools = Array.isArray(calls)
    ? calls.filter((tc) => tc && tc.name !== 'write_todos' && !(tc.name === 'clarify' && !answeredClarify(tc)))
    : [];
  if (tools.length > 0) pieces.push({ kind: 'tools', tools });
  return pieces;
}

/** Sentence stays outside. Later thoughts and tool calls stay in one block, in arrival order. */
export function buildTurnSegments(messages: Message[]): TurnSegment[] {
  const pieces: Array<
    | { kind: 'thinking'; text: string }
    | { kind: 'text'; text: string }
    | { kind: 'tools'; tools: TurnToolCall[] }
  > = [];
  const toolListById = new Map<string, TurnToolCall[]>();
  const toolIndexById = new Map<string, number>();
  for (const message of messages) {
    if (message.type !== 'ai') continue;
    for (const piece of messagePieces(message)) {
      if (piece.kind !== 'tools') {
        pieces.push(piece);
        continue;
      }
      const tools: TurnToolCall[] = [];
      for (const tool of piece.tools) {
        if (!tool.id) {
          tools.push(tool);
          continue;
        }
        const previous = toolListById.get(tool.id);
        if (previous) {
          previous[toolIndexById.get(tool.id) ?? 0] = tool;
          continue;
        }
        toolListById.set(tool.id, tools);
        toolIndexById.set(tool.id, tools.length);
        tools.push(tool);
      }
      if (tools.length > 0) pieces.push({ kind: 'tools', tools });
    }
  }
  const segments: TurnSegment[] = [];
  let pending: TurnThoughtItem[] | null = null;
  const flush = () => {
    if (pending && pending.length > 0) segments.push({ type: 'thought', items: pending });
    pending = null;
  };
  for (const piece of pieces) {
    if (piece.kind === 'text') {
      flush();
      segments.push({ type: 'stream', text: piece.text });
      continue;
    }
    if (!pending) pending = [];
    if (piece.kind === 'thinking') pending.push({ kind: 'thinking', text: piece.text });
    else pending.push({ kind: 'tools', tools: piece.tools });
  }
  flush();
  return segments;
}
