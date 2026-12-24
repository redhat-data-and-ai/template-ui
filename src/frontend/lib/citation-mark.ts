import { citationImagesFromContent, type CitationImage } from "../../server/citation-images";

/** A metadata key that ends with "/type" and whose value is the word "citation". */
export function isCitationMeta(meta: unknown): boolean {
  if (!meta || typeof meta !== "object" || Array.isArray(meta)) return false;
  return Object.entries(meta as Record<string, unknown>).some(
    ([key, value]) => key.endsWith("/type") && value === "citation",
  );
}

type TurnSlice = { id: string; start: number; end: number };

function turnSlices(messages: readonly unknown[]): TurnSlice[] {
  const starts: number[] = [];
  messages.forEach((message, index) => {
    const human = Boolean(message) && typeof message === "object" && String((message as { type?: unknown }).type).toLowerCase() === "human";
    if (human) starts.push(index);
  });
  if (starts.length > 0) {
    return starts.map((start, index) => {
      const human = messages[start] as { id?: unknown };
      const id = typeof human?.id === "string" && human.id.length > 0 ? human.id : `turn-${start}`;
      return { id, start, end: starts[index + 1] ?? messages.length };
    });
  }
  return messages.length > 0 ? [{ id: "turn-0", start: 0, end: messages.length }] : [];
}

/** The newest question, whether or not it has a citation picture. */
export function lastTurnId(messages: readonly unknown[]): string | null {
  const slices = turnSlices(messages);
  return slices[slices.length - 1]?.id ?? null;
}

export function messagesForTurn(messages: readonly unknown[], turnId: string | null): readonly unknown[] {
  const slices = turnSlices(messages);
  const open = slices.find((slice) => slice.id === turnId) ?? slices[slices.length - 1];
  return open ? messages.slice(open.start, open.end) : [];
}

function payloadsIn(message: unknown): unknown[] {
  if (!message || typeof message !== "object") return [];
  const record = message as {
    citation?: unknown;
    additional_kwargs?: { citation?: unknown };
    artifact?: { citation?: unknown };
    tool_calls?: unknown;
  };
  const calls = Array.isArray(record.tool_calls) ? record.tool_calls : [];
  return [
    record.citation,
    record.additional_kwargs?.citation,
    record.artifact?.citation,
    ...calls.map((call) => {
      if (!call || typeof call !== "object") return undefined;
      const toolCall = call as { citation?: unknown; artifact?: { citation?: unknown } };
      return toolCall.citation ?? toolCall.artifact?.citation;
    }),
  ];
}

export type CitationCard = {
  title: string;
  page: number | null;
  images: CitationImage[];
};

function textOf(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.map((block) => {
    if (!block || typeof block !== "object") return "";
    const text = (block as { text?: unknown }).text;
    return typeof text === "string" ? text : "";
  }).join("\n");
}

function toolContents(messages: readonly unknown[]): string[] {
  const texts: string[] = [];
  for (const message of messages) {
    if (!message || typeof message !== "object") continue;
    const calls = (message as { tool_calls?: unknown }).tool_calls;
    if (!Array.isArray(calls)) continue;
    for (const call of calls) {
      if (!call || typeof call !== "object") continue;
      const text = textOf((call as { content?: unknown }).content);
      if (text) texts.push(text);
    }
  }
  return texts;
}

function jsonArray(text: string): unknown[] {
  const start = text.indexOf("[");
  const end = text.lastIndexOf("]");
  if (start < 0 || end <= start) return [];
  try {
    const value: unknown = JSON.parse(text.slice(start, end + 1));
    return Array.isArray(value) ? value : [];
  } catch {
    return [];
  }
}

function titleFromText(text: string): string {
  const line = text.split("\n").map((part) => part.trim()).find(Boolean) ?? "Cited page";
  return line.length <= 90 ? line : `${line.slice(0, 87)}...`;
}

type Passage = { chunkId: string; title: string; page: number | null };

function passagesIn(messages: readonly unknown[]): Passage[] {
  const passages: Passage[] = [];
  for (const text of toolContents(messages)) {
    for (const item of jsonArray(text)) {
      if (!item || typeof item !== "object") continue;
      const record = item as { chunk_id?: unknown; chunk_text?: unknown; regions?: unknown };
      const chunkId = typeof record.chunk_id === "string" ? record.chunk_id : "";
      const body = typeof record.chunk_text === "string" ? record.chunk_text.trim() : "";
      if (!chunkId || !body) continue;
      const regions = Array.isArray(record.regions) ? record.regions : [];
      const pageNo = regions[0] && typeof regions[0] === "object" ? (regions[0] as { pageNo?: unknown }).pageNo : null;
      passages.push({
        chunkId,
        title: titleFromText(body),
        page: typeof pageNo === "number" ? pageNo : null,
      });
    }
  }
  return passages;
}

function answerText(messages: readonly unknown[]): string {
  return messages.map((message) => {
    if (!message || typeof message !== "object") return "";
    const content = (message as { content?: unknown }).content;
    return typeof content === "string" ? content : "";
  }).join("\n");
}

/** The label of a markdown link whose address contains this chunk id. */
function linkLabel(text: string, chunkId: string): string | null {
  let index = 0;
  while (index < text.length) {
    const open = text.indexOf("[", index);
    if (open < 0) return null;
    const closeLabel = text.indexOf("]", open + 1);
    const label = closeLabel > open ? text.slice(open + 1, closeLabel).trim() : "";
    const closeHref = closeLabel >= 0 && text[closeLabel + 1] === "(" ? text.indexOf(")", closeLabel + 2) : -1;
    const href = closeHref > closeLabel ? text.slice(closeLabel + 2, closeHref) : "";
    if (label && href.includes(chunkId)) return label;
    index = open + 1;
  }
  return null;
}

/** One sidebar row per citation picture, titled from the search that found it. */
export function citationCards(messages: readonly unknown[]): CitationCard[] {
  const passages = passagesIn(messages);
  const answers = answerText(messages);
  const cards: CitationCard[] = [];
  for (const message of messages) {
    for (const payload of payloadsIn(message)) {
      if (!payload || typeof payload !== "object") continue;
      const record = payload as { _meta?: unknown; content?: unknown };
      if (!isCitationMeta(record._meta)) continue;
      const images = citationImagesFromContent(record.content);
      if (images.length === 0) continue;
      const pictureText = textOf(record.content);
      const passage = passages.find((item) => item.chunkId.length > 0 && pictureText.includes(item.chunkId));
      cards.push({
        title: (passage && linkLabel(answers, passage.chunkId)) || passage?.title || "Cited page",
        page: passage?.page ?? null,
        images,
      });
    }
  }
  return cards;
}

/** Questions whose tool results include a citation picture. */
export function turnIdsWithCitations(messages: readonly unknown[]): Set<string> {
  const ids = new Set<string>();
  for (const slice of turnSlices(messages)) {
    if (citationCards(messages.slice(slice.start, slice.end)).length > 0) ids.add(slice.id);
  }
  return ids;
}
