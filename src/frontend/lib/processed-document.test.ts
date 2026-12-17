import { beforeEach, describe, expect, it, vi } from "vitest";
import { listMcpAppTools, McpAuthorizationRequired } from "../services/mcp-apps-api";
import type { DocumentReference } from "./document-references";
import { clearCitedPageCache, loadPageImages, peekPageImage, rememberChatServers, serversFromMessages } from "./processed-document";

vi.mock("../services/agent-structure", () => ({
  fetchAgentStructure: vi.fn(async () => ({
    name: "agent",
    orchestrator: { name: "agent" },
    subagents: {},
    mcp_servers: { charts: {}, "atlan-mcp": {}, docs: {} },
    skills: {},
  })),
}));

vi.mock("../services/mcp-apps-api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../services/mcp-apps-api")>();
  return {
    ...actual,
    listMcpAppTools: vi.fn(async (server: string) => {
      if (server !== "docs") return { tools: [{ name: "show_chart" }] };
      return { tools: [{ name: "get_processed_document" }, { name: "get_citation_image" }] };
    }),
  };
});

const reference: DocumentReference = {
  fileId: "doc-1",
  title: "CY26 RHEL",
  pipeline: "analyzeproductrhel",
  pages: [],
  passages: [{ page: null, text: "short passage", chunkId: "path#1" }],
  images: [],
};

describe("loadPageImages", () => {
  beforeEach(() => {
    clearCitedPageCache();
    rememberChatServers(["docs"]);
    vi.mocked(listMcpAppTools).mockClear();
  });

  it("requests the highlighted page from the named server", async () => {
    const callTool = vi.fn(async () => ({ content: [{ type: "image", data: "abc", mimeType: "image/png" }] }));
    await loadPageImages(reference.pipeline, "path#1", [], callTool);
    expect(callTool).toHaveBeenCalledWith("docs", "get_citation_image", {
      pipeline_name: "analyzeproductrhel",
      chunk_id: "path#1",
      mode: "highlight",
    });
    expect(listMcpAppTools).toHaveBeenCalledTimes(1);
    expect(listMcpAppTools).toHaveBeenCalledWith("docs");
  });

  it("asks only the server that produced the chunks", async () => {
    const servers = serversFromMessages([{
      tool_calls: [
        { name: "search_jira", mcp_server: "atlan-mcp" },
        { name: "get_chunks_for_embeddings", mcp_server: "docs" },
      ],
    }]);
    expect(servers).toEqual(["docs"]);
    rememberChatServers(servers);
    vi.mocked(listMcpAppTools).mockClear();
    const callTool = vi.fn(async () => ({ content: [{ type: "image", data: "abc", mimeType: "image/png" }] }));
    await loadPageImages(reference.pipeline, "path#1", [], callTool);
    expect(listMcpAppTools).toHaveBeenCalledTimes(1);
    expect(listMcpAppTools).toHaveBeenCalledWith("docs");
  });

  it("lists the chunk servers at the same time", async () => {
    let started = 0;
    let releaseFirst!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    vi.mocked(listMcpAppTools).mockImplementation(async (server: string) => {
      started += 1;
      if (server === "atlan-mcp") await gate;
      if (server === "docs") return { tools: [{ name: "get_citation_image" }] };
      return { tools: [{ name: "show_chart" }] };
    });
    try {
      rememberChatServers(["atlan-mcp", "docs"]);
      const pending = loadPageImages(reference.pipeline, "path#1", [], vi.fn(async () => ({ content: [] })));
      await vi.waitFor(() => expect(started).toBe(2));
      releaseFirst();
      await pending;
    } finally {
      vi.mocked(listMcpAppTools).mockImplementation(async (server: string) => {
        if (server !== "docs") return { tools: [{ name: "show_chart" }] };
        return { tools: [{ name: "get_processed_document" }, { name: "get_citation_image" }] };
      });
    }
  });

  it("does not ask every configured server when the chunk has no server name", async () => {
    rememberChatServers([]);
    vi.mocked(listMcpAppTools).mockClear();
    const callTool = vi.fn(async () => ({ content: [] }));
    await expect(loadPageImages(reference.pipeline, "path#1", [], callTool)).rejects.toThrow("No citation image tool");
    expect(peekPageImage(reference.pipeline, "path#1")).toBeUndefined();
    expect(listMcpAppTools).not.toHaveBeenCalled();
    expect(callTool).not.toHaveBeenCalled();
  });

  it("does not remember a document server that asked for sign-in", async () => {
    rememberChatServers(["docs"]);
    vi.mocked(listMcpAppTools).mockRejectedValueOnce(new McpAuthorizationRequired("docs"));
    const callTool = vi.fn(async () => ({ content: [] }));
    await expect(loadPageImages(reference.pipeline, "path#1", [], callTool)).rejects.toBeInstanceOf(McpAuthorizationRequired);
    expect(peekPageImage(reference.pipeline, "path#1")).toBeUndefined();
    expect(callTool).not.toHaveBeenCalled();
  });

  it("does not remember a picture tool that reported an error", async () => {
    const callTool = vi.fn(async () => ({ isError: true, content: [{ type: "text", text: "failed" }] }));
    await expect(loadPageImages("productstrategycy26", "chunk-error", [], callTool)).rejects.toThrow("Citation image failed");
    expect(peekPageImage("productstrategycy26", "chunk-error")).toBeUndefined();
  });

  it("remembers a picture tool that returned no image", async () => {
    const callTool = vi.fn(async () => ({ content: [{ type: "text", text: "No page image is available for chunk." }] }));
    await loadPageImages("productstrategycy26", "chunk-empty", [], callTool);
    expect(peekPageImage("productstrategycy26", "chunk-empty")).toBeNull();
  });

  it("tries again after a picture request fails", async () => {
    const callTool = vi.fn(async () => {
      throw new Error("down");
    });
    await expect(loadPageImages("productstrategycy26", "chunk-fail", [], callTool)).rejects.toThrow("down");
    expect(peekPageImage("productstrategycy26", "chunk-fail")).toBeUndefined();
    await expect(loadPageImages("productstrategycy26", "chunk-fail", [], callTool)).rejects.toThrow("down");
    expect(callTool).toHaveBeenCalledTimes(2);
  });

  it("reuses a page image that was already fetched", async () => {
    const callTool = vi.fn(async () => ({ content: [{ type: "image", data: "cached", mimeType: "image/png" }] }));
    await loadPageImages("productstrategycy26", "chunk-9", [], callTool);
    expect(peekPageImage("productstrategycy26", "chunk-9")?.data).toBe("cached");
    await loadPageImages("productstrategycy26", "chunk-9", [], callTool);
    expect(callTool).toHaveBeenCalledTimes(1);
  });
});
