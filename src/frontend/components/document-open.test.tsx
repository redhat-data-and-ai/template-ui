import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { Message } from "@langchain/langgraph-sdk";
import { clearCitedPageCache } from "../lib/processed-document";
import { callMcpAppTool, listMcpAppTools, McpAuthorizationRequired } from "../services/mcp-apps-api";
import { openMcpOAuthPopup, startMcpOAuthConnect, verifyMcpOAuthConnected } from "../services/mcp-oauth-api";
import { AIMessageRenderer } from "./ChatMessagesView";
import { DocumentChrome } from "./DocumentReferences";

vi.mock("../services/agent-structure", () => ({
  fetchAgentStructure: vi.fn(async () => ({
    name: "agent",
    orchestrator: { name: "agent" },
    subagents: {},
    mcp_servers: { docs: {} },
    skills: {},
  })),
}));

vi.mock("../services/mcp-oauth-api", () => ({
  startMcpOAuthConnect: vi.fn(),
  openMcpOAuthPopup: vi.fn(),
  verifyMcpOAuthConnected: vi.fn(async () => false),
}));

vi.mock("../services/mcp-apps-api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../services/mcp-apps-api")>();
  return {
    ...actual,
    callMcpAppTool: vi.fn(),
    listMcpAppTools: vi.fn(async () => ({
      tools: [{ name: "get_citation_image" }, { name: "get_processed_document" }],
    })),
  };
});

const doc = "https://docs.google.com/document/d/doc-1";

describe("document open", () => {
  it("opens the document in the page viewer", async () => {
    vi.mocked(callMcpAppTool).mockImplementation(async (_mcp, name) => {
      if (name === "get_processed_document") {
        return {
          content: [{
            type: "text",
            text: `Processed document:\n${JSON.stringify({ markdown_content: "## Principles\n\nStandardize on RHEL." })}`,
          }],
        };
      }
      return { content: [] };
    });
    const user = userEvent.setup();
    const message = {
      type: "ai",
      id: "m1",
      content: `See [CY26 RHEL](${doc}).`,
      tool_calls: [{
        name: "get_chunks_for_embeddings",
        mcp_server: "docs",
        content: `Found 1 chunks for query in pipeline "analyzeproductrhel":\n${JSON.stringify([{
          file_id: "doc-1",
          chunk_text: "## Principles\nStandardize on RHEL.",
        }])}\n`,
      }],
    } as Message;
    render(
      <DocumentChrome messages={[message]}>
        <AIMessageRenderer message={message} />
      </DocumentChrome>,
    );
    expect(screen.queryAllByRole("link")).toHaveLength(0);
    const rail = screen.getByRole("complementary", { name: "References" });
    await user.click(within(rail).getByRole("button", { name: /CY26 RHEL/ }));
    expect(document.querySelector("iframe")).toBeNull();
    expect(await screen.findByRole("dialog", { name: "CY26 RHEL" })).toBeInTheDocument();
    expect(await screen.findByRole("heading", { name: "Principles" })).toBeInTheDocument();
    expect(screen.getByText("Standardize on RHEL.")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Close document" }));
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("opens the viewer from a bare file id and does not follow a relative reference", async () => {
    const fileId = "1kay0XsAOelA-mJ1kIWvXC2KAAKonMurqxMNIZ0yL95s";
    const user = userEvent.setup();
    const message = {
      type: "ai",
      id: "m-bare",
      content: `See [CY26 RHEL](${fileId}). The [\`flag\` reference](./calculate_bookings_flag.md) stays here.`,
      tool_calls: [{
        name: "get_chunks_for_embeddings",
        mcp_server: "docs",
        content: `Found 1 chunks for query in pipeline "analyzeproductrhel":\n${JSON.stringify([{
          file_id: fileId,
          chunk_text: "Standardize on RHEL.",
        }])}\n`,
      }],
    } as Message;
    render(
      <DocumentChrome messages={[message]}>
        <AIMessageRenderer message={message} />
      </DocumentChrome>,
    );
    expect(screen.queryByRole("link", { name: /reference/ })).toBeNull();
    expect(screen.getByText(/reference/)).toBeInTheDocument();
    const citations = screen.getAllByRole("button", { name: "CY26 RHEL" });
    expect(citations[0]).toHaveClass("citation-link");
    await user.click(citations[0]);
    expect(await screen.findByRole("dialog", { name: "CY26 RHEL" })).toBeInTheDocument();
  });

  it("shows the passage until Show in document loads the page", async () => {
    clearCitedPageCache();
    vi.mocked(callMcpAppTool).mockClear();
    vi.mocked(callMcpAppTool).mockImplementation(async (_mcp, name) => {
      if (name === "get_citation_image") {
        return { content: [{ type: "image", data: "abc", mimeType: "image/png" }] };
      }
      return { content: [] };
    });
    const user = userEvent.setup();
    const message = {
      type: "ai",
      id: "m2",
      content: `See [CY26 RHEL](${doc}).`,
      tool_calls: [{
        name: "get_chunks_for_embeddings",
        mcp_server: "docs",
        content: `Found 1 chunks for query in pipeline "productstrategycy26":\n${JSON.stringify([{
          file_id: "doc-1",
          chunk_id: "pipelines/doc.pdf#1",
          chunk_text: "page text",
          regions: [{ pageNo: 1, bbox: [0, 0, 1, 1], image: "page.png" }],
        }])}\n`,
      }],
    } as Message;
    render(
      <DocumentChrome messages={[message]}>
        <div />
      </DocumentChrome>,
    );
    await user.click(within(screen.getByRole("complementary", { name: "References" })).getByRole("button", { name: /CY26 RHEL/ }));
    expect(screen.getAllByText("page text").length).toBeGreaterThan(0);
    expect(screen.queryByRole("img", { name: "CY26 RHEL page" })).toBeNull();
    expect(callMcpAppTool).not.toHaveBeenCalled();
    await user.click(screen.getByRole("button", { name: "Show in document" }));
    const image = await screen.findByRole("img", { name: "CY26 RHEL page" });
    expect(image).toHaveAttribute("src", "data:image/png;base64,abc");
    expect(callMcpAppTool).toHaveBeenCalledWith("docs", "get_citation_image", {
      pipeline_name: "productstrategycy26",
      chunk_id: "pipelines/doc.pdf#1",
      mode: "highlight",
    });
  });

  it("retries a source that had no page image", async () => {
    clearCitedPageCache();
    vi.mocked(callMcpAppTool).mockClear();
    let calls = 0;
    vi.mocked(callMcpAppTool).mockImplementation(async (_mcp, name) => {
      if (name !== "get_citation_image") return { content: [] };
      calls += 1;
      if (calls === 1) {
        return { content: [{ type: "text", text: "No page image is available for chunk." }] };
      }
      return { content: [{ type: "image", data: "abc", mimeType: "image/png" }] };
    });
    const user = userEvent.setup();
    const message = {
      type: "ai",
      id: "m-retry",
      content: `See [CY26 RHEL](${doc}).`,
      tool_calls: [{
        name: "get_chunks_for_embeddings",
        mcp_server: "docs",
        content: `Found 1 chunks for query in pipeline "productstrategycy26":\n${JSON.stringify([{
          file_id: "doc-1",
          chunk_id: "pipelines/doc.pdf#1",
          chunk_text: "page text",
          regions: [{ pageNo: 1, bbox: [0, 0, 1, 1], image: "page.png" }],
        }])}\n`,
      }],
    } as Message;
    render(
      <DocumentChrome messages={[message]}>
        <div />
      </DocumentChrome>,
    );
    await user.click(within(screen.getByRole("complementary", { name: "References" })).getByRole("button", { name: /CY26 RHEL/ }));
    await user.click(screen.getByRole("button", { name: "Show in document" }));
    expect(await screen.findByText("No page image for this source.")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Retry" }));
    const image = await screen.findByRole("img", { name: "CY26 RHEL page" });
    expect(image).toHaveAttribute("src", "data:image/png;base64,abc");
    expect(calls).toBe(2);
  });

  it("asks the user to sign in when the document server requires it", async () => {
    clearCitedPageCache();
    vi.mocked(callMcpAppTool).mockClear();
    vi.mocked(listMcpAppTools).mockRejectedValueOnce(new McpAuthorizationRequired("docs"));
    vi.mocked(callMcpAppTool).mockResolvedValue({ content: [{ type: "image", data: "abc", mimeType: "image/png" }] });
    vi.mocked(startMcpOAuthConnect).mockResolvedValue({ authorize_url: "https://idp.example/auth" });
    vi.mocked(openMcpOAuthPopup).mockReturnValue({ origin: "https://idp.example", popup: window });
    vi.mocked(verifyMcpOAuthConnected).mockResolvedValue(true);
    const user = userEvent.setup();
    const message = {
      type: "ai",
      id: "m-auth",
      content: `See [CY26 RHEL](${doc}).`,
      tool_calls: [{
        name: "get_chunks_for_embeddings",
        mcp_server: "docs",
        content: `Found 1 chunks for query in pipeline "productstrategycy26":\n${JSON.stringify([{
          file_id: "doc-1",
          chunk_id: "pipelines/doc.pdf#1",
          chunk_text: "page text",
          regions: [{ pageNo: 1, bbox: [0, 0, 1, 1], image: "page.png" }],
        }])}\n`,
      }],
    } as Message;
    render(
      <DocumentChrome messages={[message]}>
        <div />
      </DocumentChrome>,
    );
    await user.click(within(screen.getByRole("complementary", { name: "References" })).getByRole("button", { name: /CY26 RHEL/ }));
    await user.click(screen.getByRole("button", { name: "Show in document" }));
    expect(await screen.findByText("Sign in to view this page.")).toBeInTheDocument();
    expect(screen.queryByText("No page image for this source.")).toBeNull();
    await user.click(screen.getByRole("button", { name: "Authenticate" }));
    expect(startMcpOAuthConnect).toHaveBeenCalledWith("docs");
    window.dispatchEvent(new MessageEvent("message", {
      origin: "https://idp.example",
      data: { type: "mcp_oauth_done", mcp_name: "docs" },
    }));
    expect(await screen.findByRole("button", { name: "Show in document" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Authenticate" })).toBeNull();
    expect(callMcpAppTool).not.toHaveBeenCalled();
  });

  it("restores Show in document when the app is focused after sign-in", async () => {
    clearCitedPageCache();
    vi.mocked(callMcpAppTool).mockClear();
    vi.mocked(listMcpAppTools).mockRejectedValueOnce(new McpAuthorizationRequired("docs"));
    vi.mocked(verifyMcpOAuthConnected).mockResolvedValue(true);
    const user = userEvent.setup();
    const message = {
      type: "ai",
      id: "m-auth-focus",
      content: `See [CY26 RHEL](${doc}).`,
      tool_calls: [{
        name: "get_chunks_for_embeddings",
        mcp_server: "docs",
        content: `Found 1 chunks for query in pipeline "productstrategycy26":\n${JSON.stringify([{
          file_id: "doc-1",
          chunk_id: "pipelines/doc.pdf#1",
          chunk_text: "page text",
          regions: [{ pageNo: 1 }],
        }])}\n`,
      }],
    } as Message;
    render(
      <DocumentChrome messages={[message]}>
        <div />
      </DocumentChrome>,
    );
    await user.click(within(screen.getByRole("complementary", { name: "References" })).getByRole("button", { name: /CY26 RHEL/ }));
    await user.click(screen.getByRole("button", { name: "Show in document" }));
    expect(await screen.findByRole("button", { name: "Authenticate" })).toBeInTheDocument();
    window.dispatchEvent(new MessageEvent("message", {
      origin: "http://localhost:5002",
      data: { type: "mcp_oauth_done", mcp_name: "docs" },
    }));
    expect(screen.getByRole("button", { name: "Authenticate" })).toBeInTheDocument();
    window.dispatchEvent(new Event("focus"));
    expect(await screen.findByRole("button", { name: "Show in document" })).toBeInTheDocument();
    expect(callMcpAppTool).not.toHaveBeenCalled();
  });

  it("says when the chunk search did not name a document server", async () => {
    clearCitedPageCache();
    vi.mocked(listMcpAppTools).mockClear();
    const user = userEvent.setup();
    const message = {
      type: "ai",
      id: "m-no-server",
      content: `See [CY26 RHEL](${doc}).`,
      tool_calls: [{
        name: "get_chunks_for_embeddings",
        content: `Found 1 chunks for query in pipeline "productstrategycy26":\n${JSON.stringify([{
          file_id: "doc-1",
          chunk_id: "pipelines/doc.pdf#1",
          chunk_text: "page text",
          regions: [{ pageNo: 1 }],
        }])}\n`,
      }],
    } as Message;
    const view = render(
      <DocumentChrome messages={[message]}>
        <div />
      </DocumentChrome>,
    );
    await user.click(within(screen.getByRole("complementary", { name: "References" })).getByRole("button", { name: /CY26 RHEL/ }));
    expect(await screen.findByText("Couldn't find the document server for this citation.")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Show in document" })).toBeNull();
    expect(listMcpAppTools).not.toHaveBeenCalled();
    view.rerender(
      <DocumentChrome messages={[{
        ...message,
        tool_calls: [{ ...message.tool_calls[0], mcp_server: "docs" }],
      } as Message]}>
        <div />
      </DocumentChrome>,
    );
    expect(await screen.findByRole("button", { name: "Show in document" })).toBeInTheDocument();
    expect(screen.queryByText("Couldn't find the document server for this citation.")).toBeNull();
  });

  it("opens a citation from the question that contains it", async () => {
    const older = "1cNsyB6IoH4rpHM6lKeRdGkgO0Vzvy1f4-RvkRJ_6NmA";
    const newer = "17dPGPaiFp-eBYOZVtosqtDa03opeliamHhafZVrRVxU";
    const olderChunk = `pipelines/productstrategycy26/stages/crawl/${older}.pdf#1`;
    const newerChunk = `pipelines/productstrategycy26/stages/crawl/${newer}.pdf#1`;
    const answer = (id: string, fileId: string, chunkId: string, text: string, label: string) => ({
      type: "ai",
      id,
      content: `See [${label}](${chunkId}).`,
      tool_calls: [{
        name: "get_chunks_for_embeddings",
        mcp_server: "docs",
        content: `Found 1 chunks for query in pipeline "productstrategycy26":\n${JSON.stringify([{
          file_id: fileId,
          chunk_id: chunkId,
          chunk_text: text,
          regions: [{ pageNo: 1 }],
        }])}\n`,
      }],
    }) as Message;
    const user = userEvent.setup();
    const olderAnswer = answer("a1", older, olderChunk, "Older passage", "Older doc");
    const newerAnswer = answer("a2", newer, newerChunk, "Newer passage", "Newer doc");
    render(
      <DocumentChrome messages={[
        { type: "human", id: "q1", content: "First question" } as Message,
        olderAnswer,
        { type: "human", id: "q2", content: "Second question" } as Message,
        newerAnswer,
      ]}>
        <AIMessageRenderer message={olderAnswer} />
        <AIMessageRenderer message={newerAnswer} />
      </DocumentChrome>,
    );
    await user.click(screen.getByRole("button", { name: "Older doc" }));
    const dialog = await screen.findByRole("dialog", { name: "Older doc" });
    expect(dialog).toHaveFocus();
    expect(screen.getByText("Older passage")).toBeInTheDocument();
    expect(screen.queryByText("Newer passage")).toBeNull();
  });

  it("keeps a references card on the question already open", async () => {
    const fileId = "1cNsyB6IoH4rpHM6lKeRdGkgO0Vzvy1f4-RvkRJ_6NmA";
    const olderChunk = `pipelines/productstrategycy26/stages/crawl/${fileId}.pdf#1`;
    const newerChunk = `pipelines/productstrategycy26/stages/crawl/${fileId}.pdf#2`;
    const answer = (id: string, chunkId: string, text: string, label: string) => ({
      type: "ai",
      id,
      content: `See [${label}](${chunkId}).`,
      tool_calls: [{
        name: "get_chunks_for_embeddings",
        mcp_server: "docs",
        content: `Found 1 chunks for query in pipeline "productstrategycy26":\n${JSON.stringify([{
          file_id: fileId,
          chunk_id: chunkId,
          chunk_text: text,
          regions: [{ pageNo: 1 }],
        }])}\n`,
      }],
    }) as Message;
    const user = userEvent.setup();
    render(
      <DocumentChrome messages={[
        { type: "human", id: "q1", content: "First question" } as Message,
        answer("a1", olderChunk, "Older passage", "Older doc"),
        { type: "human", id: "q2", content: "Second question" } as Message,
        answer("a2", newerChunk, "Newer passage", "Newer doc"),
      ]}>
        <div />
      </DocumentChrome>,
    );
    const rail = screen.getByRole("complementary", { name: "References" });
    expect(within(rail).getByText("Second question")).toBeInTheDocument();
    await user.click(within(rail).getByRole("button", { name: /Newer doc/ }));
    expect(await screen.findByRole("dialog", { name: "Newer doc" })).toBeInTheDocument();
    expect(screen.getByText("Newer passage")).toBeInTheDocument();
    expect(within(screen.getByRole("complementary", { name: "References" })).getByText("Second question")).toBeInTheDocument();
  });

  it("stays on a page that has no chunk id", async () => {
    const fileId = "1cNsyB6IoH4rpHM6lKeRdGkgO0Vzvy1f4-RvkRJ_6NmA";
    const first = `pipelines/productstrategycy26/stages/crawl/${fileId}.pdf#1`;
    const user = userEvent.setup();
    const message = {
      type: "ai",
      id: "m-no-chunk",
      content: `See [Cited doc](${first}).`,
      tool_calls: [{
        name: "get_chunks_for_embeddings",
        mcp_server: "docs",
        content: `Found 2 chunks for query in pipeline "productstrategycy26":\n${JSON.stringify([
          { file_id: fileId, chunk_id: first, chunk_text: "Page with id", regions: [{ pageNo: 1 }] },
          { file_id: fileId, chunk_text: "Page without id", regions: [{ pageNo: 2 }] },
        ])}\n`,
      }],
    } as Message;
    render(
      <DocumentChrome messages={[message]}>
        <AIMessageRenderer message={message} />
      </DocumentChrome>,
    );
    await user.click(screen.getByRole("button", { name: "Cited doc" }));
    expect(await screen.findByText("Page with id")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Next page" }));
    expect(screen.getByText("Page without id")).toBeInTheDocument();
  });

  it("keeps the missing-server message when another question has a server", async () => {
    const older = "1cNsyB6IoH4rpHM6lKeRdGkgO0Vzvy1f4-RvkRJ_6NmA";
    const newer = "17dPGPaiFp-eBYOZVtosqtDa03opeliamHhafZVrRVxU";
    const olderChunk = `pipelines/productstrategycy26/stages/crawl/${older}.pdf#1`;
    const newerChunk = `pipelines/productstrategycy26/stages/crawl/${newer}.pdf#1`;
    const answer = (id: string, fileId: string, chunkId: string, text: string, label: string, server?: string) => ({
      type: "ai",
      id,
      content: `See [${label}](${chunkId}).`,
      tool_calls: [{
        name: "get_chunks_for_embeddings",
        ...(server ? { mcp_server: server } : {}),
        content: `Found 1 chunks for query in pipeline "productstrategycy26":\n${JSON.stringify([{
          file_id: fileId,
          chunk_id: chunkId,
          chunk_text: text,
          regions: [{ pageNo: 1 }],
        }])}\n`,
      }],
    }) as Message;
    const user = userEvent.setup();
    const olderAnswer = answer("a1", older, olderChunk, "Unstamped passage", "Older doc");
    const newerAnswer = answer("a2", newer, newerChunk, "Stamped passage", "Newer doc", "docs");
    render(
      <DocumentChrome messages={[
        { type: "human", id: "q1", content: "First question" } as Message,
        olderAnswer,
        { type: "human", id: "q2", content: "Second question" } as Message,
        newerAnswer,
      ]}>
        <AIMessageRenderer message={olderAnswer} />
        <AIMessageRenderer message={newerAnswer} />
      </DocumentChrome>,
    );
    await user.click(screen.getByRole("button", { name: "Older doc" }));
    expect(await screen.findByText("Couldn't find the document server for this citation.")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Show in document" })).toBeNull();
  });

  it("stays on a chunkless page when a passage is inserted before it", async () => {
    const fileId = "1cNsyB6IoH4rpHM6lKeRdGkgO0Vzvy1f4-RvkRJ_6NmA";
    const first = `pipelines/productstrategycy26/stages/crawl/${fileId}.pdf#1`;
    const inserted = `pipelines/productstrategycy26/stages/crawl/${fileId}.pdf#0`;
    const chunks = (items: Array<Record<string, unknown>>) => ({
      type: "ai",
      id: "m-shift",
      content: `See [Cited doc](${first}).`,
      tool_calls: [{
        name: "get_chunks_for_embeddings",
        mcp_server: "docs",
        content: `Found ${items.length} chunks for query in pipeline "productstrategycy26":\n${JSON.stringify(items)}\n`,
      }],
    }) as Message;
    const user = userEvent.setup();
    const initial = chunks([
      { file_id: fileId, chunk_id: first, chunk_text: "Page with id", regions: [{ pageNo: 1 }] },
      { file_id: fileId, chunk_text: "Page without id", regions: [{ pageNo: 2 }] },
    ]);
    const view = render(
      <DocumentChrome messages={[initial]}>
        <AIMessageRenderer message={initial} />
      </DocumentChrome>,
    );
    await user.click(screen.getByRole("button", { name: "Cited doc" }));
    await user.click(await screen.findByRole("button", { name: "Next page" }));
    expect(screen.getByText("Page without id")).toBeInTheDocument();
    const shifted = chunks([
      { file_id: fileId, chunk_id: inserted, chunk_text: "Inserted page", regions: [{ pageNo: 9 }] },
      { file_id: fileId, chunk_id: first, chunk_text: "Page with id", regions: [{ pageNo: 1 }] },
      { file_id: fileId, chunk_text: "Page without id", regions: [{ pageNo: 2 }] },
    ]);
    view.rerender(
      <DocumentChrome messages={[shifted]}>
        <AIMessageRenderer message={shifted} />
      </DocumentChrome>,
    );
    expect(screen.getByText("Page without id")).toBeInTheDocument();
    expect(screen.queryByText("Inserted page")).toBeNull();
  });

  it("keeps Shift+Tab inside the viewer", async () => {
    const user = userEvent.setup();
    const message = {
      type: "ai",
      id: "m-focus",
      content: `See [CY26 RHEL](${doc}).`,
      tool_calls: [{
        name: "get_chunks_for_embeddings",
        mcp_server: "docs",
        content: `Found 1 chunks for query in pipeline "productstrategycy26":\n${JSON.stringify([{
          file_id: "doc-1",
          chunk_id: "pipelines/doc.pdf#1",
          chunk_text: "page text",
          regions: [{ pageNo: 1 }],
        }])}\n`,
      }],
    } as Message;
    render(
      <DocumentChrome messages={[message]}>
        <div />
      </DocumentChrome>,
    );
    await user.click(within(screen.getByRole("complementary", { name: "References" })).getByRole("button", { name: /CY26 RHEL/ }));
    const dialog = await screen.findByRole("dialog", { name: "CY26 RHEL" });
    dialog.focus();
    dialog.dispatchEvent(new KeyboardEvent("keydown", { key: "Tab", shiftKey: true, bubbles: true }));
    expect(screen.getByRole("button", { name: "Show in document" })).toHaveFocus();
  });

  it("ignores a sign-in failure for a page that is no longer showing", async () => {
    clearCitedPageCache();
    const fileId = "1cNsyB6IoH4rpHM6lKeRdGkgO0Vzvy1f4-RvkRJ_6NmA";
    const first = `pipelines/productstrategycy26/stages/crawl/${fileId}.pdf#1`;
    const second = `pipelines/productstrategycy26/stages/crawl/${fileId}.pdf#2`;
    let rejectList: (error: unknown) => void = () => undefined;
    vi.mocked(listMcpAppTools).mockImplementationOnce(() => new Promise((_resolve, reject) => {
      rejectList = reject;
    }));
    const user = userEvent.setup();
    const message = {
      type: "ai",
      id: "m-late-auth",
      content: `See [Cited doc](${first}).`,
      tool_calls: [{
        name: "get_chunks_for_embeddings",
        mcp_server: "docs",
        content: `Found 2 chunks for query in pipeline "productstrategycy26":\n${JSON.stringify([
          { file_id: fileId, chunk_id: first, chunk_text: "First page", regions: [{ pageNo: 1 }] },
          { file_id: fileId, chunk_id: second, chunk_text: "Second page", regions: [{ pageNo: 2 }] },
        ])}\n`,
      }],
    } as Message;
    render(
      <DocumentChrome messages={[message]}>
        <AIMessageRenderer message={message} />
      </DocumentChrome>,
    );
    await user.click(screen.getByRole("button", { name: "Cited doc" }));
    await user.click(await screen.findByRole("button", { name: "Show in document" }));
    await user.click(screen.getByRole("button", { name: "Next page" }));
    rejectList(new McpAuthorizationRequired("docs"));
    expect(await screen.findByText("Second page")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Authenticate" })).toBeNull();
  });

  it("leaves an unretrieved document link inside the passage", async () => {
    const fileId = "1cNsyB6IoH4rpHM6lKeRdGkgO0Vzvy1f4-RvkRJ_6NmA";
    const chunkId = `pipelines/productstrategycy26/stages/crawl/${fileId}.pdf#1`;
    const user = userEvent.setup();
    const message = {
      type: "ai",
      id: "m-passage-link",
      content: `See [Cited doc](${chunkId}).`,
      tool_calls: [{
        name: "get_chunks_for_embeddings",
        mcp_server: "docs",
        content: `Found 1 chunks for query in pipeline "productstrategycy26":\n${JSON.stringify([{
          file_id: fileId,
          chunk_id: chunkId,
          chunk_text: "See [Outside](https://docs.google.com/document/d/not-retrieved) in the page.",
          regions: [{ pageNo: 1 }],
        }])}\n`,
      }],
    } as Message;
    render(
      <DocumentChrome messages={[message]}>
        <AIMessageRenderer message={message} />
      </DocumentChrome>,
    );
    await user.click(screen.getByRole("button", { name: "Cited doc" }));
    const link = await screen.findByRole("link", { name: "Outside" });
    expect(link).toHaveAttribute("href", "https://docs.google.com/document/d/not-retrieved");
  });

  it("leaves a document link outside the viewer when it was not retrieved", () => {
    const message = {
      type: "ai",
      id: "m-external",
      content: "See [Notes](https://docs.google.com/document/d/not-retrieved).",
      tool_calls: [{
        name: "get_chunks_for_embeddings",
        mcp_server: "docs",
        content: `Found 1 chunks for query in pipeline "productstrategycy26":\n${JSON.stringify([{
          file_id: "doc-1",
          chunk_id: "pipelines/doc.pdf#1",
          chunk_text: "page text",
          regions: [{ pageNo: 1 }],
        }])}\n`,
      }],
    } as Message;
    render(
      <DocumentChrome messages={[message]}>
        <AIMessageRenderer message={message} />
      </DocumentChrome>,
    );
    const link = screen.getByRole("link", { name: /Notes/ });
    expect(link).toHaveAttribute("href", "https://docs.google.com/document/d/not-retrieved");
    const click = new MouseEvent("click", { bubbles: true, cancelable: true });
    link.dispatchEvent(click);
    expect(click.defaultPrevented).toBe(false);
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("opens a pipeline citation and moves to the next referenced page", async () => {
    vi.mocked(callMcpAppTool).mockResolvedValue({ content: [] });
    const edge = "1cNsyB6IoH4rpHM6lKeRdGkgO0Vzvy1f4-RvkRJ_6NmA";
    const rhel = "17dPGPaiFp-eBYOZVtosqtDa03opeliamHhafZVrRVxU";
    const edgeChunk = `pipelines/productstrategycy26/stages/crawl/${edge}.pdf#13`;
    const rhelChunk = `pipelines/productstrategycy27/stages/crawl/${rhel}.pdf#28`;
    const user = userEvent.setup();
    const message = {
      type: "ai",
      id: "m-pages",
      content: `See [Edge Strategy, p.9](${edgeChunk}) and [RHEL Strategy, p.19](${rhelChunk}).`,
      tool_calls: [{
        name: "get_chunks_for_embeddings",
        mcp_server: "docs",
        content: `Found 2 chunks for query in pipeline "productstrategycy26":\n${JSON.stringify([
          { file_id: edge, chunk_id: edgeChunk, chunk_text: "Edge page nine", regions: [{ pageNo: 9 }] },
          { file_id: rhel, chunk_id: rhelChunk, chunk_text: "RHEL page nineteen", regions: [{ pageNo: 19 }] },
        ])}\n`,
      }],
    } as Message;
    render(
      <DocumentChrome messages={[message]}>
        <AIMessageRenderer message={message} />
      </DocumentChrome>,
    );
    await user.click(screen.getByRole("button", { name: "Edge Strategy, p.9" }));
    expect(await screen.findByRole("dialog", { name: "Edge Strategy, p.9" })).toBeInTheDocument();
    expect(screen.getByText("Edge page nine")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Next page" }));
    expect(screen.getByRole("dialog", { name: "RHEL Strategy, p.19" })).toBeInTheDocument();
    expect(screen.getByText("RHEL page nineteen")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Previous page" }));
    expect(screen.getByText("Edge page nine")).toBeInTheDocument();
  });

  it("shows only the latest question in the references list", () => {
    const chunk = (fileId: string, text: string) => ({
      type: "ai",
      tool_calls: [{
        name: "get_chunks_for_embeddings",
        content: `Found 1 chunks for query in pipeline "analyzeproductrhel":\n${JSON.stringify([{
          file_id: fileId,
          chunk_id: `pipelines/${fileId}.pdf#1`,
          chunk_text: text,
          regions: [{ pageNo: 1 }],
        }])}\n`,
      }],
    });
    const { rerender } = render(
      <DocumentChrome messages={[
        { type: "human", id: "q1", content: "What is the RHEL plan?" },
        chunk("doc-1", "First document"),
        { type: "human", id: "q2", content: "What about edge?" },
        chunk("doc-2", "Second document"),
      ]}>
        <div />
      </DocumentChrome>,
    );
    const rail = screen.getByRole("complementary", { name: "References" });
    expect(within(rail).getByText("What about edge?")).toBeInTheDocument();
    expect(within(rail).getByText("Second document")).toBeInTheDocument();
    expect(within(rail).queryByText("First document")).toBeNull();

    rerender(
      <DocumentChrome messages={[
        { type: "human", id: "q1", content: "What is the RHEL plan?" },
        chunk("doc-1", "First document"),
        { type: "human", id: "q2", content: "What about edge?" },
        chunk("doc-2", "Second document"),
        { type: "human", id: "q3", content: "A new question" },
      ]}>
        <div />
      </DocumentChrome>,
    );
    expect(screen.queryByRole("complementary", { name: "References" })).toBeNull();
  });
});
