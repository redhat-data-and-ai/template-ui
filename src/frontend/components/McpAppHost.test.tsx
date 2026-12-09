import React from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, render, screen, waitFor } from "@testing-library/react";
import { Provider } from "react-redux";
import { configureStore } from "@reduxjs/toolkit";
import configReducer from "../redux/slices/config";
import userSettingsReducer from "../redux/slices/userSettings";
import { ChatActionsProvider } from "../contexts/ChatActionsContext";
import { ErrorCode, McpError } from "@modelcontextprotocol/sdk/types.js";

const appRendererSpy = vi.fn();
const teardownResourceSpy = vi.fn().mockResolvedValue({});

vi.mock("@mcp-ui/client", () => ({
  AppRenderer: React.forwardRef((props: Record<string, unknown>, ref) => {
    appRendererSpy(props);
    React.useImperativeHandle(ref, () => ({
      teardownResource: teardownResourceSpy,
      sendToolListChanged: vi.fn(),
      sendResourceListChanged: vi.fn(),
      sendPromptListChanged: vi.fn(),
    }));
    return (
      <div data-testid="mock-app-renderer">
        <iframe title="mcp-app-sandbox" />
      </div>
    );
  }),
}));

vi.mock("../services/mcp-apps-api", () => ({
  readMcpAppResource: vi.fn(),
  listMcpAppResources: vi.fn(),
  listMcpAppResourceTemplates: vi.fn(),
  listMcpAppTools: vi.fn(),
  callMcpAppTool: vi.fn(),
}));

import {
  callMcpAppTool,
  listMcpAppResources,
  listMcpAppResourceTemplates,
  listMcpAppTools,
  readMcpAppResource,
} from "../services/mcp-apps-api";
import { McpAppHost, McpAppHostFromToolCall } from "./McpAppHost";

const readMcpAppResourceMock = vi.mocked(readMcpAppResource);
const listMcpAppResourcesMock = vi.mocked(listMcpAppResources);
const listMcpAppResourceTemplatesMock = vi.mocked(listMcpAppResourceTemplates);
const listMcpAppToolsMock = vi.mocked(listMcpAppTools);
const callMcpAppToolMock = vi.mocked(callMcpAppTool);

function renderWithStore(
  ui: React.ReactElement,
  options?: {
    features?: { mcp_apps_enabled?: boolean } | null;
    chatActions?: {
      sendUserMessage: (text: string) => Promise<void>;
      setMcpModelContext: (update: unknown) => void;
    };
  },
) {
  const features = options?.features === undefined
    ? { mcp_apps_enabled: true }
    : options.features;
  const store = configureStore({
    reducer: {
      config: configReducer,
      userSettings: userSettingsReducer,
    },
    preloadedState: {
      config: {
        branding: null,
        features: features
          ? {
              debug_mode_default: false,
              auth_enabled: false,
              ...features,
            }
          : null,
        loading: false,
        error: null,
      },
    },
  });

  const tree = options?.chatActions ? (
    <ChatActionsProvider value={options.chatActions as never}>{ui}</ChatActionsProvider>
  ) : (
    ui
  );

  return render(<Provider store={store}>{tree}</Provider>);
}

const sampleApp = {
  server: "charts",
  resourceUri: "ui://charts/app.html",
  toolName: "show_chart",
  arguments: { topic: "sales" },
  result: { content: [{ type: "text", text: "ok" }], isError: false },
};

describe("McpAppHost", () => {
  beforeEach(() => {
    appRendererSpy.mockClear();
    teardownResourceSpy.mockClear();
    teardownResourceSpy.mockResolvedValue({});
    readMcpAppResourceMock.mockReset();
    listMcpAppResourcesMock.mockReset();
    listMcpAppResourcesMock.mockResolvedValue({ resources: [] });
    listMcpAppResourceTemplatesMock.mockReset();
    listMcpAppResourceTemplatesMock.mockResolvedValue({ resourceTemplates: [] });
    listMcpAppToolsMock.mockReset();
    listMcpAppToolsMock.mockResolvedValue({
      tools: [
        {
          name: "show_chart",
          inputSchema: {
            type: "object",
            properties: { topic: { type: "string" } },
          },
        },
      ],
    });
    callMcpAppToolMock.mockReset();
    readMcpAppResourceMock.mockResolvedValue({
      contents: [
        {
          uri: "ui://charts/app.html",
          mimeType: "text/html;profile=mcp-app",
          text: "<!DOCTYPE html><html></html>",
          _meta: {
            ui: {
              csp: {
                resourceDomains: ["https://unpkg.com"],
                frameDomains: ["https://example.com"],
              },
              permissions: {
                clipboardWrite: {},
              },
            },
          },
        },
      ],
    });
  });

  it("renders AppRenderer with sandbox CSP, permissions, and hostCapabilities.sandbox", async () => {
    renderWithStore(<McpAppHost toolName="show_chart" mcpApp={sampleApp} />);

    expect(screen.getByTestId("mcp-app-host")).toBeInTheDocument();
    await waitFor(() => expect(appRendererSpy).toHaveBeenCalled());
    const props = appRendererSpy.mock.calls[0][0] as {
      toolName: string;
      toolResourceUri: string;
      sandbox: { url: URL; csp?: { frameDomains?: string[]; resourceDomains?: string[] } };
      hostInfo: { name: string; version: string };
      hostCapabilities: Record<string, unknown>;
      hostContext: {
        platform?: string;
        displayMode?: string;
        availableDisplayModes?: string[];
        containerDimensions?: { width?: number; maxWidth?: number; maxHeight?: number };
        toolInfo?: { tool?: { name?: string } };
        userAgent?: string;
      };
      onMessage: unknown;
      onLoggingMessage: unknown;
      onListResources: unknown;
      onFallbackRequest: unknown;
    };
    expect(props.toolName).toBe("show_chart");
    expect(props.toolResourceUri).toBe("ui://charts/app.html");
    expect(props.hostInfo).toEqual({ name: "Template UI", version: "0.1.0" });
    expect(props.sandbox.csp).toEqual({
      resourceDomains: ["https://unpkg.com"],
      frameDomains: ["https://example.com"],
      connectDomains: undefined,
      baseUriDomains: undefined,
    });
    expect(JSON.parse(props.sandbox.url.searchParams.get("permissions") || "")).toEqual({
      clipboardWrite: {},
    });
    expect(props.hostCapabilities).toMatchObject({
      downloadFile: {},
      serverResources: {},
      logging: {},
      message: { text: {} },
      updateModelContext: { text: {}, structuredContent: {} },
      sandbox: {
        csp: {
          resourceDomains: ["https://unpkg.com"],
          frameDomains: ["https://example.com"],
        },
        permissions: {
          clipboardWrite: {},
        },
      },
    });
    expect(typeof props.onMessage).toBe("function");
    expect(typeof props.onLoggingMessage).toBe("function");
    expect(typeof props.onListResources).toBe("function");
    expect(typeof props.onFallbackRequest).toBe("function");
    expect(props.hostContext).toMatchObject({
      platform: "web",
      displayMode: "inline",
      availableDisplayModes: ["inline"],
      toolInfo: { tool: { name: "show_chart" } },
      userAgent: "Template UI/0.1.0",
    });
    expect(props.hostContext.containerDimensions).toEqual({
      maxWidth: 4096,
      maxHeight: 1200,
    });
  });

  it("applies size-changed height and keeps host/iframe width fluid", async () => {
    renderWithStore(<McpAppHost toolName="show_chart" mcpApp={sampleApp} />);
    await waitFor(() => expect(appRendererSpy).toHaveBeenCalled());
    const props = appRendererSpy.mock.calls[0][0] as {
      onSizeChanged: (params: { height?: number; width?: number }) => void;
    };
    const frame = screen.getByTestId("mock-app-renderer").parentElement;
    const iframe = screen.getByTitle("mcp-app-sandbox");
    expect(frame).toBeTruthy();

    props.onSizeChanged({ width: 640, height: 500 });
    // AppFrame sets iframe px width after invoking onSizeChanged (same turn).
    iframe.style.width = "640px";
    await waitFor(() => {
      expect(frame).toHaveStyle({ width: "100%", height: "500px" });
      expect(iframe).toHaveStyle({ width: "100%" });
    });

    props.onSizeChanged({ width: 99999, height: 99999 });
    iframe.style.width = "99999px";
    await waitFor(() => {
      expect(frame).toHaveStyle({ width: "100%", height: "1200px" });
      expect(iframe).toHaveStyle({ width: "100%" });
    });
  });

  it("fails closed when resources/read MIME is not mcp-app HTML", async () => {
    readMcpAppResourceMock.mockResolvedValue({
      contents: [
        {
          uri: "ui://charts/app.html",
          mimeType: "text/html",
          text: "<html></html>",
        },
      ],
    });
    renderWithStore(<McpAppHost toolName="show_chart" mcpApp={sampleApp} />);
    await waitFor(() =>
      expect(screen.getByRole("alert")).toHaveTextContent(/MIME type/i),
    );
    expect(screen.queryByTestId("mock-app-renderer")).not.toBeInTheDocument();
  });

  it("fails closed when resource prefetch throws", async () => {
    readMcpAppResourceMock.mockRejectedValue(new Error("network down"));
    renderWithStore(<McpAppHost toolName="show_chart" mcpApp={sampleApp} />);
    await waitFor(() =>
      expect(screen.getByRole("alert")).toHaveTextContent(/network down/i),
    );
    expect(screen.queryByTestId("mock-app-renderer")).not.toBeInTheDocument();
  });

  it("onReadResource rejects invalid ui:// HTML", async () => {
    renderWithStore(<McpAppHost toolName="show_chart" mcpApp={sampleApp} />);
    await waitFor(() => expect(appRendererSpy).toHaveBeenCalled());
    const props = appRendererSpy.mock.calls[0][0] as {
      onReadResource: (params: { uri: string }) => Promise<unknown>;
    };

    readMcpAppResourceMock.mockResolvedValue({
      contents: [
        {
          uri: "ui://charts/app.html",
          mimeType: "text/html;profile=mcp-app",
          text: "<html><body>no doctype</body></html>",
        },
      ],
    });

    await expect(
      props.onReadResource({ uri: "ui://charts/app.html" }),
    ).rejects.toMatchObject({
      code: ErrorCode.InvalidParams,
      message: expect.stringMatching(/HTML5/i),
    });
  });

  it("onLoggingMessage writes View logs to the console", async () => {
    const info = vi.spyOn(console, "info").mockImplementation(() => {});
    renderWithStore(<McpAppHost toolName="show_chart" mcpApp={sampleApp} />);
    await waitFor(() => expect(appRendererSpy).toHaveBeenCalled());
    const props = appRendererSpy.mock.calls[0][0] as {
      onLoggingMessage: (params: {
        level?: string;
        logger?: string;
        data?: unknown;
      }) => void;
    };
    props.onLoggingMessage({ level: "info", logger: "demo", data: "hello" });
    expect(info).toHaveBeenCalledWith("[MCP App:charts:demo]", "hello");
    info.mockRestore();
  });

  it("sends host teardown on unmount before the iframe is destroyed", async () => {
    const { unmount } = renderWithStore(
      <McpAppHost toolName="show_chart" mcpApp={sampleApp} />,
    );
    await waitFor(() => expect(screen.getByTestId("mock-app-renderer")).toBeInTheDocument());
    unmount();
    expect(teardownResourceSpy).toHaveBeenCalled();
  });

  it("uses a singleton hostInfo across mounts (AppBridge must not see new identity)", async () => {
    renderWithStore(<McpAppHost toolName="show_chart" mcpApp={sampleApp} />);
    await waitFor(() => expect(appRendererSpy).toHaveBeenCalled());
    const firstHostInfo = (
      appRendererSpy.mock.calls[0][0] as { hostInfo: object }
    ).hostInfo;

    renderWithStore(
      <McpAppHost
        toolName="show_chart"
        mcpApp={{ ...sampleApp, arguments: { topic: "sales" } }}
      />,
    );
    await waitFor(() => expect(appRendererSpy.mock.calls.length).toBeGreaterThan(1));
    const secondHostInfo = (
      appRendererSpy.mock.calls[appRendererSpy.mock.calls.length - 1][0] as {
        hostInfo: object;
      }
    ).hostInfo;
    expect(secondHostInfo).toBe(firstHostInfo);
  });

  it("onMessage sends extracted text via ChatActions", async () => {
    const sendUserMessage = vi.fn().mockResolvedValue(undefined);
    const setMcpModelContext = vi.fn();
    renderWithStore(<McpAppHost toolName="show_chart" mcpApp={sampleApp} />, {
      chatActions: { sendUserMessage, setMcpModelContext },
    });

    await waitFor(() => expect(appRendererSpy).toHaveBeenCalled());
    const props = appRendererSpy.mock.calls[0][0] as {
      onMessage: (params: { role: string; content: unknown[] }) => Promise<{ isError?: boolean }>;
    };
    const result = await props.onMessage({
      role: "user",
      content: [{ type: "text", text: "Apply filter" }],
    });

    expect(result).toEqual({});
    expect(sendUserMessage).toHaveBeenCalledWith("Apply filter");
  });

  it("onMessage returns isError when ChatActions are missing", async () => {
    renderWithStore(<McpAppHost toolName="show_chart" mcpApp={sampleApp} />);
    await waitFor(() => expect(appRendererSpy).toHaveBeenCalled());
    const props = appRendererSpy.mock.calls[0][0] as {
      onMessage: (params: { role: string; content: unknown[] }) => Promise<{ isError?: boolean }>;
    };
    await expect(
      props.onMessage({ role: "user", content: [{ type: "text", text: "Hi" }] }),
    ).resolves.toEqual({ isError: true });
  });

  it("onFallbackRequest stores ui/update-model-context", async () => {
    const sendUserMessage = vi.fn();
    const setMcpModelContext = vi.fn();
    renderWithStore(<McpAppHost toolName="show_chart" mcpApp={sampleApp} />, {
      chatActions: { sendUserMessage, setMcpModelContext },
    });

    await waitFor(() => expect(appRendererSpy).toHaveBeenCalled());
    const props = appRendererSpy.mock.calls[0][0] as {
      onFallbackRequest: (request: {
        jsonrpc: "2.0";
        method: string;
        params?: Record<string, unknown>;
      }) => Promise<Record<string, unknown>>;
    };

    await expect(
      props.onFallbackRequest({
        jsonrpc: "2.0",
        method: "ui/update-model-context",
        params: {
          content: [{ type: "text", text: "Row 3 selected" }],
          structuredContent: { row: 3 },
        },
      }),
    ).resolves.toEqual({});

    expect(setMcpModelContext).toHaveBeenCalledWith({
      content: [{ type: "text", text: "Row 3 selected" }],
      structuredContent: { row: 3 },
    });
  });

  it("onListResources proxies via listMcpAppResources", async () => {
    listMcpAppResourcesMock.mockResolvedValue({
      resources: [{ uri: "showcase://sample.json", name: "sample" }],
      nextCursor: "c2",
    });
    renderWithStore(<McpAppHost toolName="show_chart" mcpApp={sampleApp} />);
    await waitFor(() => expect(appRendererSpy).toHaveBeenCalled());
    const props = appRendererSpy.mock.calls[0][0] as {
      onListResources: (params?: { cursor?: string }) => Promise<{
        resources: unknown[];
        nextCursor?: string;
      }>;
    };
    await expect(props.onListResources(undefined)).resolves.toEqual({
      resources: [{ uri: "showcase://sample.json", name: "sample" }],
      nextCursor: "c2",
    });
    expect(listMcpAppResourcesMock).toHaveBeenCalledWith("charts", undefined);

    await expect(props.onListResources({ cursor: "c1" })).resolves.toEqual({
      resources: [{ uri: "showcase://sample.json", name: "sample" }],
      nextCursor: "c2",
    });
    expect(listMcpAppResourcesMock).toHaveBeenCalledWith("charts", "c1");
  });

  it("onListResourceTemplates proxies via listMcpAppResourceTemplates", async () => {
    listMcpAppResourceTemplatesMock.mockResolvedValue({
      resourceTemplates: [{ uriTemplate: "showcase://{id}", name: "sample" }],
      nextCursor: "t2",
    });
    renderWithStore(<McpAppHost toolName="show_chart" mcpApp={sampleApp} />);
    await waitFor(() => expect(appRendererSpy).toHaveBeenCalled());
    const props = appRendererSpy.mock.calls[0][0] as {
      onListResourceTemplates: (params?: { cursor?: string }) => Promise<{
        resourceTemplates: unknown[];
        nextCursor?: string;
      }>;
    };
    await expect(props.onListResourceTemplates(undefined)).resolves.toEqual({
      resourceTemplates: [{ uriTemplate: "showcase://{id}", name: "sample" }],
      nextCursor: "t2",
    });
    expect(listMcpAppResourceTemplatesMock).toHaveBeenCalledWith("charts", undefined);
  });

  it("onOpenLink opens https URLs after user confirmation", async () => {
    const confirm = vi.spyOn(window, "confirm").mockReturnValue(true);
    const open = vi.spyOn(window, "open").mockReturnValue(null);

    renderWithStore(<McpAppHost toolName="show_chart" mcpApp={sampleApp} />);
    await waitFor(() => expect(appRendererSpy).toHaveBeenCalled());
    const props = appRendererSpy.mock.calls[0][0] as {
      onOpenLink: (params: { url: string }) => Promise<{ isError?: boolean }>;
    };

    await expect(props.onOpenLink({ url: "https://example.com/path" })).resolves.toEqual({});
    expect(confirm).toHaveBeenCalled();
    expect(open).toHaveBeenCalledWith(
      "https://example.com/path",
      "_blank",
      "noopener,noreferrer",
    );

    confirm.mockRestore();
    open.mockRestore();
  });

  it("onOpenLink returns isError when user denies confirmation", async () => {
    const confirm = vi.spyOn(window, "confirm").mockReturnValue(false);
    const open = vi.spyOn(window, "open").mockReturnValue(null);

    renderWithStore(<McpAppHost toolName="show_chart" mcpApp={sampleApp} />);
    await waitFor(() => expect(appRendererSpy).toHaveBeenCalled());
    const props = appRendererSpy.mock.calls[0][0] as {
      onOpenLink: (params: { url: string }) => Promise<{ isError?: boolean }>;
    };

    await expect(props.onOpenLink({ url: "https://example.com" })).resolves.toEqual({
      isError: true,
    });
    expect(open).not.toHaveBeenCalled();

    confirm.mockRestore();
    open.mockRestore();
  });

  it("onOpenLink rejects malformed absolute URLs without using the page as base", async () => {
    const confirm = vi.spyOn(window, "confirm").mockReturnValue(true);
    const open = vi.spyOn(window, "open").mockReturnValue(null);

    renderWithStore(<McpAppHost toolName="show_chart" mcpApp={sampleApp} />);
    await waitFor(() => expect(appRendererSpy).toHaveBeenCalled());
    const props = appRendererSpy.mock.calls[0][0] as {
      onOpenLink: (params: { url: string }) => Promise<{ isError?: boolean }>;
    };

    await expect(
      props.onOpenLink({ url: "not a valid url ://???" }),
    ).resolves.toEqual({ isError: true });
    expect(confirm).not.toHaveBeenCalled();
    expect(open).not.toHaveBeenCalled();

    confirm.mockRestore();
    open.mockRestore();
  });

  it("omits toolResult and sets toolCancelled when result is missing and cancelled", async () => {
    const { result: _omit, ...withoutResult } = sampleApp;
    renderWithStore(
      <McpAppHost
        toolName="show_chart"
        mcpApp={withoutResult as typeof sampleApp}
        toolCancelled
      />,
    );
    await waitFor(() => expect(appRendererSpy).toHaveBeenCalled());
    const props = appRendererSpy.mock.calls[0][0] as {
      toolResult?: unknown;
      toolCancelled?: boolean;
      html?: string;
    };
    expect(props.toolResult).toBeUndefined();
    expect(props.toolCancelled).toBe(true);
    expect(props.html).toBe("<!DOCTYPE html><html></html>");
  });

  it("loads inputSchema from tools/list into hostContext.toolInfo", async () => {
    renderWithStore(<McpAppHost toolName="show_chart" mcpApp={sampleApp} />);
    await waitFor(() => expect(appRendererSpy).toHaveBeenCalled());
    await waitFor(() => {
      const props = appRendererSpy.mock.calls.at(-1)?.[0] as {
        hostContext: { toolInfo?: { tool?: { inputSchema?: Record<string, unknown> } } };
      };
      expect(props.hostContext.toolInfo?.tool?.inputSchema).toEqual({
        type: "object",
        properties: { topic: { type: "string" } },
      });
    });
  });

  it("onCallTool omits null structuredContent", async () => {
    callMcpAppToolMock.mockResolvedValue({
      content: [{ type: "text", text: "ok" }],
      structuredContent: null as unknown as Record<string, unknown>,
      isError: false,
    });
    renderWithStore(<McpAppHost toolName="show_chart" mcpApp={sampleApp} />);
    await waitFor(() => expect(appRendererSpy).toHaveBeenCalled());
    const props = appRendererSpy.mock.calls[0][0] as {
      onCallTool: (params: {
        name: string;
        arguments?: Record<string, unknown>;
      }) => Promise<Record<string, unknown>>;
    };
    const result = await props.onCallTool({ name: "refresh", arguments: {} });
    expect(result).toEqual({
      content: [{ type: "text", text: "ok" }],
      isError: false,
    });
    expect("structuredContent" in result).toBe(false);
  });

  it("omits null structuredContent so CallToolResultSchema accepts toolResult", async () => {
    renderWithStore(
      <McpAppHost
        toolName="show_chart"
        mcpApp={{
          ...sampleApp,
          result: {
            content: [{ type: "text", text: "ok" }],
            structuredContent: null as unknown as Record<string, unknown>,
            isError: false,
          },
        }}
      />,
    );
    await waitFor(() => expect(appRendererSpy).toHaveBeenCalled());
    const props = appRendererSpy.mock.calls[0][0] as {
      toolResult: Record<string, unknown>;
    };
    expect(props.toolResult).toEqual({
      content: [{ type: "text", text: "ok" }],
      isError: false,
    });
    expect("structuredContent" in props.toolResult).toBe(false);
  });

  it("onFallbackRequest handles ui/download-file for embedded text", async () => {
    const confirm = vi.spyOn(window, "confirm").mockReturnValue(true);
    const createObjectURL = vi
      .spyOn(URL, "createObjectURL")
      .mockReturnValue("blob:mock");
    const revokeObjectURL = vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
    const click = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});

    renderWithStore(<McpAppHost toolName="show_chart" mcpApp={sampleApp} />);
    await waitFor(() => expect(appRendererSpy).toHaveBeenCalled());
    const props = appRendererSpy.mock.calls[0][0] as {
      onFallbackRequest: (request: {
        jsonrpc: "2.0";
        method: string;
        params?: Record<string, unknown>;
      }) => Promise<Record<string, unknown>>;
    };

    await expect(
      props.onFallbackRequest({
        jsonrpc: "2.0",
        method: "ui/download-file",
        params: {
          contents: [
            {
              type: "resource",
              resource: {
                uri: "showcase://sample.json",
                mimeType: "application/json",
                text: '{"ok":true}',
              },
            },
          ],
        },
      }),
    ).resolves.toEqual({});

    expect(confirm).toHaveBeenCalled();
    expect(createObjectURL).toHaveBeenCalled();
    expect(click).toHaveBeenCalled();
    await Promise.resolve();
    expect(revokeObjectURL).toHaveBeenCalled();
    confirm.mockRestore();
    createObjectURL.mockRestore();
    revokeObjectURL.mockRestore();
    click.mockRestore();
  });

  it("onFallbackRequest denies ui/download-file when user cancels", async () => {
    const confirm = vi.spyOn(window, "confirm").mockReturnValue(false);
    const createObjectURL = vi.spyOn(URL, "createObjectURL");

    renderWithStore(<McpAppHost toolName="show_chart" mcpApp={sampleApp} />);
    await waitFor(() => expect(appRendererSpy).toHaveBeenCalled());
    const props = appRendererSpy.mock.calls[0][0] as {
      onFallbackRequest: (request: {
        jsonrpc: "2.0";
        method: string;
        params?: Record<string, unknown>;
      }) => Promise<Record<string, unknown>>;
    };

    const result = await props.onFallbackRequest({
      jsonrpc: "2.0",
      method: "ui/download-file",
      params: {
        contents: [
          {
            type: "resource",
            resource: {
              uri: "showcase://sample.json",
              mimeType: "application/json",
              text: '{"ok":true}',
            },
          },
        ],
      },
    });
    expect(result).toEqual({ isError: true });
    expect(createObjectURL).not.toHaveBeenCalled();

    confirm.mockRestore();
    createObjectURL.mockRestore();
  });

  it("onFallbackRequest downloads resource_link via resources/read", async () => {
    const confirm = vi.spyOn(window, "confirm").mockReturnValue(true);
    const createObjectURL = vi
      .spyOn(URL, "createObjectURL")
      .mockReturnValue("blob:mock");
    const revokeObjectURL = vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
    const click = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});

    renderWithStore(<McpAppHost toolName="show_chart" mcpApp={sampleApp} />);
    await waitFor(() => expect(appRendererSpy).toHaveBeenCalled());
    const props = appRendererSpy.mock.calls[0][0] as {
      onFallbackRequest: (request: {
        jsonrpc: "2.0";
        method: string;
        params?: Record<string, unknown>;
      }) => Promise<Record<string, unknown>>;
    };

    readMcpAppResourceMock.mockResolvedValueOnce({
      contents: [
        {
          uri: "showcase://linked.json",
          mimeType: "application/json",
          text: '{"from":"link"}',
        },
      ],
    });

    await expect(
      props.onFallbackRequest({
        jsonrpc: "2.0",
        method: "ui/download-file",
        params: {
          contents: [
            { type: "resource_link", uri: "showcase://linked.json", name: "linked.json" },
          ],
        },
      }),
    ).resolves.toEqual({});

    expect(readMcpAppResourceMock).toHaveBeenCalledWith("charts", "showcase://linked.json");
    expect(createObjectURL).toHaveBeenCalled();
    expect(click).toHaveBeenCalled();

    confirm.mockRestore();
    createObjectURL.mockRestore();
    revokeObjectURL.mockRestore();
    click.mockRestore();
  });

  it("onFallbackRequest echoes inline for ui/request-display-mode", async () => {
    renderWithStore(<McpAppHost toolName="show_chart" mcpApp={sampleApp} />);

    await waitFor(() => expect(appRendererSpy).toHaveBeenCalled());
    const props = appRendererSpy.mock.calls[0][0] as {
      onFallbackRequest: (request: {
        jsonrpc: "2.0";
        method: string;
        params?: { mode?: string };
      }) => Promise<unknown>;
    };

    await expect(
      props.onFallbackRequest({
        jsonrpc: "2.0",
        method: "ui/request-display-mode",
        params: { mode: "fullscreen" },
      }),
    ).resolves.toEqual({ mode: "inline" });
  });

  it("onFallbackRequest proxies tools/list to the agent", async () => {
    listMcpAppToolsMock.mockResolvedValue({
      tools: [{ name: "lab_refresh", inputSchema: { type: "object" } }],
      nextCursor: "page-2",
    });
    renderWithStore(<McpAppHost toolName="show_chart" mcpApp={sampleApp} />);
    await waitFor(() => expect(appRendererSpy).toHaveBeenCalled());
    const props = appRendererSpy.mock.calls[0][0] as {
      onFallbackRequest: (request: {
        jsonrpc: "2.0";
        method: string;
        params?: { cursor?: string };
      }) => Promise<Record<string, unknown>>;
    };

    await expect(
      props.onFallbackRequest({
        jsonrpc: "2.0",
        method: "tools/list",
        params: { cursor: "page-1" },
      }),
    ).resolves.toEqual({
      tools: [{ name: "lab_refresh", inputSchema: { type: "object" } }],
      nextCursor: "page-2",
    });
    expect(listMcpAppToolsMock).toHaveBeenCalledWith("charts", "page-1");
  });

  it("falls back to resources/list for CSP when read omits _meta.ui", async () => {
    readMcpAppResourceMock.mockResolvedValue({
      contents: [
        {
          uri: "ui://charts/app.html",
          mimeType: "text/html;profile=mcp-app",
          text: "<!DOCTYPE html><html></html>",
        },
      ],
    });
    listMcpAppResourcesMock.mockResolvedValue({
      resources: [
        {
          uri: "ui://charts/app.html",
          _meta: {
            ui: {
              csp: {
                resourceDomains: ["https://cdn.example"],
                frameDomains: ["https://player.example"],
              },
              permissions: { camera: {} },
            },
          },
        },
      ],
    });

    renderWithStore(<McpAppHost toolName="show_chart" mcpApp={sampleApp} />);
    await waitFor(() => expect(appRendererSpy).toHaveBeenCalled());
    const props = appRendererSpy.mock.calls.at(-1)?.[0] as {
      sandbox: { csp?: { resourceDomains?: string[]; frameDomains?: string[] }; url: URL };
      hostCapabilities: { sandbox?: { permissions?: Record<string, unknown> } };
    };
    expect(listMcpAppResourcesMock).toHaveBeenCalled();
    expect(props.sandbox.csp).toEqual({
      resourceDomains: ["https://cdn.example"],
      frameDomains: ["https://player.example"],
      connectDomains: undefined,
      baseUriDomains: undefined,
    });
    expect(JSON.parse(props.sandbox.url.searchParams.get("permissions") || "")).toEqual({
      camera: {},
    });
  });

  it("paginates resources/list for CSP until the matching uri is found", async () => {
    readMcpAppResourceMock.mockResolvedValue({
      contents: [
        {
          uri: "ui://charts/app.html",
          mimeType: "text/html;profile=mcp-app",
          text: "<!DOCTYPE html><html></html>",
        },
      ],
    });
    listMcpAppResourcesMock
      .mockResolvedValueOnce({
        resources: [{ uri: "ui://other/app.html" }],
        nextCursor: "page-2",
      })
      .mockResolvedValueOnce({
        resources: [
          {
            uri: "ui://charts/app.html",
            _meta: {
              ui: {
                csp: { resourceDomains: ["https://page2.cdn"] },
                permissions: { microphone: {} },
              },
            },
          },
        ],
      });

    renderWithStore(<McpAppHost toolName="show_chart" mcpApp={sampleApp} />);
    await waitFor(() => expect(appRendererSpy).toHaveBeenCalled());
    const props = appRendererSpy.mock.calls.at(-1)?.[0] as {
      sandbox: { csp?: { resourceDomains?: string[] }; url: URL };
    };
    expect(listMcpAppResourcesMock).toHaveBeenNthCalledWith(1, "charts", undefined);
    expect(listMcpAppResourcesMock).toHaveBeenNthCalledWith(2, "charts", "page-2");
    expect(props.sandbox.csp?.resourceDomains).toEqual(["https://page2.cdn"]);
    expect(JSON.parse(props.sandbox.url.searchParams.get("permissions") || "")).toEqual({
      microphone: {},
    });
  });

  it("onFallbackRequest throws MethodNotFound for unknown methods", async () => {
    const sendUserMessage = vi.fn();
    const setMcpModelContext = vi.fn();
    renderWithStore(<McpAppHost toolName="show_chart" mcpApp={sampleApp} />, {
      chatActions: { sendUserMessage, setMcpModelContext },
    });

    await waitFor(() => expect(appRendererSpy).toHaveBeenCalled());
    const props = appRendererSpy.mock.calls[0][0] as {
      onFallbackRequest: (request: { jsonrpc: "2.0"; method: string }) => Promise<unknown>;
    };

    try {
      await props.onFallbackRequest({ jsonrpc: "2.0", method: "x/unknown" });
      expect.unreachable("expected MethodNotFound");
    } catch (err) {
      expect(err).toBeInstanceOf(McpError);
      expect((err as McpError).code).toBe(ErrorCode.MethodNotFound);
    }
  });

  it("McpAppHostFromToolCall returns null when mcp_apps disabled", () => {
    const { container } = renderWithStore(
      <McpAppHostFromToolCall
        toolName="show_chart"
        mcpAppRaw={{
          server: "charts",
          resourceUri: "ui://charts/app.html",
        }}
      />,
      { features: { mcp_apps_enabled: false } },
    );
    expect(container).toBeEmptyDOMElement();
    expect(appRendererSpy).not.toHaveBeenCalled();
  });

  it("McpAppHostFromToolCall fails closed when features are unavailable", () => {
    const { container } = renderWithStore(
      <McpAppHostFromToolCall
        toolName="show_chart"
        mcpAppRaw={{
          server: "charts",
          resourceUri: "ui://charts/app.html",
        }}
      />,
      { features: null },
    );
    expect(container).toBeEmptyDOMElement();
    expect(appRendererSpy).not.toHaveBeenCalled();
  });

  it("McpAppHostFromToolCall returns null for invalid mcpApp", async () => {
    const { container } = renderWithStore(
      <McpAppHostFromToolCall toolName="show_chart" mcpAppRaw={{ server: "charts" }} />,
    );
    expect(container).toBeEmptyDOMElement();
    await waitFor(() => expect(appRendererSpy).not.toHaveBeenCalled());
  });
});

type FallbackRequest = {
  jsonrpc: "2.0";
  id?: number;
  method: string;
  params?: Record<string, unknown>;
};

interface HostProps {
  toolName: string;
  toolCancelled: boolean;
  toolResult?: Record<string, unknown>;
  html?: string;
  hostContext: {
    theme: string;
    containerDimensions: { maxWidth: number; maxHeight: number };
    toolInfo: { tool: { name: string; inputSchema: Record<string, unknown> } };
  };
  hostCapabilities: Record<string, unknown>;
  sandbox: { url: URL; csp?: unknown };
  onReadResource: (params: { uri: string }) => Promise<{ contents: unknown[] }>;
  onListResources: (params?: { cursor?: string }) => Promise<Record<string, unknown>>;
  onListResourceTemplates: (params?: { cursor?: string }) => Promise<Record<string, unknown>>;
  onCallTool: (params: {
    name: string;
    arguments?: Record<string, unknown>;
  }) => Promise<Record<string, unknown>>;
  onOpenLink: (params: { url: string }) => Promise<Record<string, unknown>>;
  onMessage: (params: { role: string; content: unknown[] }) => Promise<Record<string, unknown>>;
  onLoggingMessage: (params: { level?: string; logger?: string; data?: unknown }) => void;
  onFallbackRequest: (request: FallbackRequest) => Promise<Record<string, unknown>>;
  onSizeChanged: (params: { height?: number; width?: number }) => void;
  onError: (err: Error) => void;
}

function lastProps(): HostProps {
  const calls = appRendererSpy.mock.calls;
  return calls[calls.length - 1][0] as HostProps;
}

const VALID_HTML = "<!DOCTYPE html><html></html>";

function validRead(uri = "ui://charts/app.html", extra: Record<string, unknown> = {}) {
  return {
    contents: [
      { uri, mimeType: "text/html;profile=mcp-app", text: VALID_HTML, ...extra },
    ],
  };
}

describe("McpAppHost additional behaviour", () => {
  beforeEach(() => {
    appRendererSpy.mockClear();
    teardownResourceSpy.mockReset();
    teardownResourceSpy.mockResolvedValue({});
    readMcpAppResourceMock.mockReset();
    readMcpAppResourceMock.mockResolvedValue(validRead());
    listMcpAppResourcesMock.mockReset();
    listMcpAppResourcesMock.mockResolvedValue({ resources: [] });
    listMcpAppResourceTemplatesMock.mockReset();
    listMcpAppToolsMock.mockReset();
    listMcpAppToolsMock.mockResolvedValue({ tools: [] });
    callMcpAppToolMock.mockReset();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  async function mount(
    app: Record<string, unknown> = sampleApp,
    options?: Parameters<typeof renderWithStore>[1],
    extra: { toolCancelled?: boolean; toolName?: string } = {},
  ) {
    const utils = renderWithStore(
      <McpAppHost
        toolName={extra.toolName ?? "show_chart"}
        toolCancelled={extra.toolCancelled}
        mcpApp={app as typeof sampleApp}
      />,
      options,
    );
    await waitFor(() => expect(appRendererSpy).toHaveBeenCalled());
    return utils;
  }

  it("McpAppHostFromToolCall renders the host when enabled and descriptor is valid", async () => {
    renderWithStore(
      <McpAppHostFromToolCall
        toolName="fallback_tool"
        className="my-host"
        mcpAppRaw={{ server: "charts", resourceUri: "ui://charts/app.html" }}
      />,
    );
    const host = screen.getByTestId("mcp-app-host");
    expect(host).toHaveClass("my-host");
    expect(host).toHaveAttribute("data-mcp-server", "charts");
    expect(screen.getByText("Loading interactive UI…")).toBeInTheDocument();
    await waitFor(() => expect(appRendererSpy).toHaveBeenCalled());
    expect(lastProps().toolName).toBe("fallback_tool");
  });

  it("uses light theme and no sandbox capabilities when resource has no CSP/permissions", async () => {
    const store = configureStore({
      reducer: { config: configReducer, userSettings: userSettingsReducer },
      preloadedState: {
        userSettings: {
          theme: "light" as const,
          debugMode: false,
          developerMode: false,
          alwaysAllowedTools: [],
          autoApproveAllTools: false,
          _userOverrides: {},
        },
      },
    });
    render(
      <Provider store={store}>
        <McpAppHost toolName="show_chart" mcpApp={sampleApp} />
      </Provider>,
    );
    await waitFor(() => expect(appRendererSpy).toHaveBeenCalled());
    const props = lastProps();
    expect(props.hostContext.theme).toBe("light");
    expect(props.hostCapabilities).not.toHaveProperty("sandbox");
    expect(props.sandbox.csp).toBeUndefined();
    expect(props.sandbox.url.searchParams.get("permissions")).toBeNull();
    expect(props.html).toBe(VALID_HTML);
  });

  it("normalizes tools/list inputSchema across pages (properties, required)", async () => {
    listMcpAppToolsMock
      .mockResolvedValueOnce({
        tools: [{ name: "show_chart", inputSchema: { type: "string" } }],
        nextCursor: "p2",
      })
      .mockResolvedValueOnce({
        tools: [
          {
            name: "show_chart",
            inputSchema: { type: "object", properties: ["bad"], required: ["a", 1], extra: true },
          },
        ],
      });
    await mount();
    await waitFor(() =>
      expect(lastProps().hostContext.toolInfo.tool.inputSchema).toEqual({
        type: "object",
        properties: ["bad"],
        required: ["a"],
        extra: true,
      }),
    );
    expect(listMcpAppToolsMock).toHaveBeenNthCalledWith(2, "charts", "p2");
  });

  it("keeps default inputSchema when tool not found, list is malformed, or tools/list fails", async () => {
    listMcpAppToolsMock.mockResolvedValueOnce({ tools: "nope" } as never);
    await mount();
    await waitFor(() => expect(listMcpAppToolsMock).toHaveBeenCalled());
    expect(lastProps().hostContext.toolInfo.tool.inputSchema).toEqual({ type: "object" });

    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    appRendererSpy.mockClear();
    listMcpAppToolsMock.mockRejectedValueOnce(new Error("boom"));
    await mount();
    await waitFor(() =>
      expect(warn).toHaveBeenCalledWith(
        "[McpAppHost] tools/list for inputSchema failed:",
        expect.any(Error),
      ),
    );
    expect(lastProps().hostContext.toolInfo.tool.inputSchema).toEqual({ type: "object" });
  });

  it("falls back to toolName prop and passes structuredContent/_meta in toolResult", async () => {
    await mount({
      server: "charts",
      resourceUri: "ui://charts/app.html",
      result: { content: "not-array", structuredContent: { v: 1 }, _meta: { m: 1 }, isError: 1 },
    }, undefined, { toolName: "prop_tool", toolCancelled: true });
    const props = lastProps();
    expect(props.toolName).toBe("prop_tool");
    expect(props.toolResult).toEqual({
      content: [],
      isError: true,
      structuredContent: { v: 1 },
      _meta: { m: 1 },
    });
    // A result is present so the tool is not reported cancelled.
    expect(props.toolCancelled).toBe(false);
  });

  it("uses read-only CSP when resources/list fallback throws", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    listMcpAppResourcesMock.mockRejectedValue(new Error("list down"));
    readMcpAppResourceMock.mockResolvedValue(
      validRead("ui://charts/app.html", {
        _meta: { ui: { csp: { connectDomains: ["https://api"] } } },
      }),
    );
    await mount();
    expect(warn).toHaveBeenCalledWith(
      "[McpAppHost] resources/list CSP fallback failed:",
      expect.any(Error),
    );
    expect(lastProps().sandbox.csp).toMatchObject({ connectDomains: ["https://api"] });
    expect(lastProps().hostCapabilities).toMatchObject({
      sandbox: { csp: { connectDomains: ["https://api"] } },
    });
  });

  it("shows a generic error when prefetch rejects with a non-Error", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    readMcpAppResourceMock.mockRejectedValue("weird");
    renderWithStore(<McpAppHost toolName="show_chart" mcpApp={sampleApp} />);
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "MCP App failed to load: Failed to load MCP App resource",
    );
  });

  it("tears down the previous View and reloads when the resource changes", async () => {
    const { rerender } = await mount();
    readMcpAppResourceMock.mockResolvedValue(validRead("ui://charts/other.html"));
    const store = configureStore({
      reducer: { config: configReducer, userSettings: userSettingsReducer },
    });
    // Rerender with the same Provider tree shape used by renderWithStore.
    rerender(
      <Provider store={store}>
        <McpAppHost
          toolName="show_chart"
          mcpApp={{ ...sampleApp, resourceUri: "ui://charts/other.html" }}
        />
      </Provider>,
    );
    await waitFor(() => expect(teardownResourceSpy).toHaveBeenCalled());
    await waitFor(() =>
      expect(readMcpAppResourceMock).toHaveBeenLastCalledWith("charts", "ui://charts/other.html"),
    );
    await waitFor(() =>
      expect(screen.getByTestId("mcp-app-host")).toHaveAttribute(
        "data-mcp-resource",
        "ui://charts/other.html",
      ),
    );
    expect(await screen.findByTestId("mock-app-renderer")).toBeInTheDocument();
  });

  it("ignores stale resource reads after unmount", async () => {
    let resolveRead: (v: unknown) => void = () => {};
    readMcpAppResourceMock.mockReturnValue(
      new Promise((r) => {
        resolveRead = r;
      }) as never,
    );
    const { unmount } = renderWithStore(<McpAppHost toolName="show_chart" mcpApp={sampleApp} />);
    unmount();
    resolveRead(validRead());
    await new Promise((r) => setTimeout(r, 0));
    expect(appRendererSpy).not.toHaveBeenCalled();
    expect(listMcpAppResourcesMock).not.toHaveBeenCalled();
  });

  it("ignores stale CSP list results after unmount", async () => {
    let resolveList: (v: unknown) => void = () => {};
    listMcpAppResourcesMock.mockReturnValue(
      new Promise((r) => {
        resolveList = r;
      }) as never,
    );
    const { unmount } = renderWithStore(<McpAppHost toolName="show_chart" mcpApp={sampleApp} />);
    await waitFor(() => expect(listMcpAppResourcesMock).toHaveBeenCalled());
    unmount();
    resolveList({ resources: [] });
    await new Promise((r) => setTimeout(r, 0));
    expect(appRendererSpy).not.toHaveBeenCalled();
  });

  it("warns when host teardown fails on unmount", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    teardownResourceSpy.mockImplementation(() => {
      throw new Error("bridge closed");
    });
    const { unmount } = await mount();
    unmount();
    await waitFor(() =>
      expect(warn).toHaveBeenCalledWith(
        "[McpAppHost] teardownResource failed:",
        expect.any(Error),
      ),
    );
  });

  it("closes the UI on request-teardown from its own iframe only", async () => {
    const { unmount } = await mount();
    const iframe = screen.getByTitle("mcp-app-sandbox") as HTMLIFrameElement;

    // Wrong method and foreign source are ignored.
    window.dispatchEvent(new MessageEvent("message", { data: { method: "other" } }));
    window.dispatchEvent(
      new MessageEvent("message", {
        data: { method: "ui/notifications/request-teardown" },
        source: window,
      }),
    );
    window.dispatchEvent(new MessageEvent("message", { data: null }));
    expect(teardownResourceSpy).not.toHaveBeenCalled();

    const fromFrame = () =>
      window.dispatchEvent(
        new MessageEvent("message", {
          data: { method: "ui/notifications/request-teardown" },
          source: iframe.contentWindow,
        }),
      );
    fromFrame();
    expect(await screen.findByText("Interactive UI closed.")).toBeInTheDocument();
    expect(teardownResourceSpy).toHaveBeenCalledTimes(1);

    // Already torn down: a second request and the unmount don't teardown again.
    fromFrame();
    unmount();
    expect(teardownResourceSpy).toHaveBeenCalledTimes(1);
  });

  it("reports container width from ResizeObserver, ignoring zero widths", async () => {
    const callbacks: Array<(entries: Array<{ contentRect: { width: number } }>) => void> = [];
    const disconnect = vi.fn();
    class FakeResizeObserver {
      constructor(cb: (entries: Array<{ contentRect: { width: number } }>) => void) {
        callbacks.push(cb);
      }
      observe() {}
      disconnect = disconnect;
    }
    vi.stubGlobal("ResizeObserver", FakeResizeObserver);
    const { unmount } = await mount();
    const cb = callbacks[callbacks.length - 1];
    act(() => cb([{ contentRect: { width: 0 } }]));
    expect(lastProps().hostContext.containerDimensions.maxWidth).toBe(4096);
    act(() => cb([{ contentRect: { width: 640.6 } }]));
    await waitFor(() =>
      expect(lastProps().hostContext.containerDimensions.maxWidth).toBe(641),
    );
    act(() => cb([]));
    expect(lastProps().hostContext.containerDimensions.maxWidth).toBe(641);
    unmount();
    expect(disconnect).toHaveBeenCalled();
  });

  it("onError shows the error message or a default", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    await mount();
    act(() => lastProps().onError(new Error("")));
    expect(await screen.findByRole("alert")).toHaveTextContent("Failed to render MCP App");
    expect(screen.queryByTestId("mock-app-renderer")).not.toBeInTheDocument();
  });

  it("onError surfaces a specific message", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    await mount();
    act(() => lastProps().onError(new Error("iframe crashed")));
    expect(await screen.findByRole("alert")).toHaveTextContent("iframe crashed");
  });

  it("onSizeChanged ignores missing/non-positive heights", async () => {
    await mount();
    const frame = screen.getByTestId("mock-app-renderer").parentElement;
    act(() => lastProps().onSizeChanged({ width: 10 }));
    act(() => lastProps().onSizeChanged({ height: 0 }));
    expect(frame).toHaveStyle({ height: "420px" });
    act(() => lastProps().onSizeChanged({ height: 10 }));
    await waitFor(() => expect(frame).toHaveStyle({ height: "120px" }));
  });

  it("onLoggingMessage routes each level to the right console method", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const debug = vi.spyOn(console, "debug").mockImplementation(() => {});
    const info = vi.spyOn(console, "info").mockImplementation(() => {});
    await mount();
    const log = lastProps().onLoggingMessage;
    log({ level: "error", data: 1 });
    log({ level: "critical", logger: "x", data: 2 });
    log({ level: "warning", data: 3 });
    log({ level: "warn", data: 4 });
    log({ level: "debug", data: 5 });
    log({ data: 6 });
    expect(error).toHaveBeenCalledWith("[MCP App:charts]", 1);
    expect(error).toHaveBeenCalledWith("[MCP App:charts:x]", 2);
    expect(warn).toHaveBeenCalledWith("[MCP App:charts]", 3);
    expect(warn).toHaveBeenCalledWith("[MCP App:charts]", 4);
    expect(debug).toHaveBeenCalledWith("[MCP App:charts]", 5);
    expect(info).toHaveBeenCalledWith("[MCP App:charts]", 6);
  });

  it("onMessage rejects non-user roles, empty text and send failures", async () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const sendUserMessage = vi.fn().mockRejectedValue(new Error("send failed"));
    await mount(sampleApp, { chatActions: { sendUserMessage, setMcpModelContext: vi.fn() } });
    const { onMessage } = lastProps();
    await expect(
      onMessage({ role: "assistant", content: [{ type: "text", text: "x" }] }),
    ).resolves.toEqual({ isError: true });
    await expect(onMessage({ role: "user", content: [{ type: "image" }] })).resolves.toEqual({
      isError: true,
    });
    expect(sendUserMessage).not.toHaveBeenCalled();
    await expect(
      onMessage({ role: "user", content: [{ type: "text", text: "hi" }] }),
    ).resolves.toEqual({ isError: true });
    expect(sendUserMessage).toHaveBeenCalledWith("hi");
    expect(errorSpy).toHaveBeenCalledWith("[McpAppHost] ui/message failed:", expect.any(Error));
  });

  it("onOpenLink rejects non-http(s) protocols without confirming", async () => {
    const confirm = vi.spyOn(window, "confirm");
    const open = vi.spyOn(window, "open").mockImplementation(() => null);
    await mount();
    await expect(lastProps().onOpenLink({ url: "javascript:alert(1)" })).resolves.toEqual({
      isError: true,
    });
    expect(confirm).not.toHaveBeenCalled();
    expect(open).not.toHaveBeenCalled();
  });

  it("onReadResource passes non-ui:// resources through and tolerates missing contents", async () => {
    await mount();
    readMcpAppResourceMock.mockResolvedValueOnce({} as never);
    await expect(lastProps().onReadResource({ uri: "https://x/data.json" })).resolves.toEqual({
      contents: [],
    });
    readMcpAppResourceMock.mockResolvedValueOnce(validRead());
    await expect(
      lastProps().onReadResource({ uri: "ui://charts/app.html" }),
    ).resolves.toMatchObject({ contents: [{ text: VALID_HTML }] });
  });

  it("list proxies default to empty arrays and forward missing cursors", async () => {
    await mount();
    listMcpAppResourcesMock.mockResolvedValueOnce({} as never);
    await expect(lastProps().onListResources()).resolves.toEqual({
      resources: [],
      nextCursor: undefined,
    });
    expect(listMcpAppResourcesMock).toHaveBeenLastCalledWith("charts", undefined);
    listMcpAppResourceTemplatesMock.mockResolvedValueOnce({ nextCursor: "n" } as never);
    await expect(lastProps().onListResourceTemplates()).resolves.toEqual({
      resourceTemplates: [],
      nextCursor: "n",
    });
  });

  it("onCallTool defaults arguments to {} and normalizes the result", async () => {
    await mount();
    callMcpAppToolMock.mockResolvedValueOnce({
      content: [{ type: "text", text: "r" }],
      structuredContent: { a: 1 },
      _meta: { trace: "t" },
    } as never);
    await expect(lastProps().onCallTool({ name: "t" })).resolves.toEqual({
      content: [{ type: "text", text: "r" }],
      isError: false,
      structuredContent: { a: 1 },
      _meta: { trace: "t" },
    });
    expect(callMcpAppToolMock).toHaveBeenCalledWith("charts", "t", {});
  });

  describe("onFallbackRequest", () => {
    async function fallback() {
      await mount();
      return lastProps().onFallbackRequest;
    }

    it("ui/update-model-context throws InternalError without ChatActions", async () => {
      vi.spyOn(console, "warn").mockImplementation(() => {});
      const fb = await fallback();
      await expect(
        fb({ jsonrpc: "2.0", method: "ui/update-model-context", params: {} }),
      ).rejects.toMatchObject({ code: ErrorCode.InternalError });
    });

    it("ui/update-model-context tolerates missing params", async () => {
      const setMcpModelContext = vi.fn();
      await mount(sampleApp, {
        chatActions: { sendUserMessage: vi.fn(), setMcpModelContext },
      });
      await expect(
        lastProps().onFallbackRequest({ jsonrpc: "2.0", method: "ui/update-model-context" }),
      ).resolves.toEqual({});
      expect(setMcpModelContext).toHaveBeenCalledWith({
        content: undefined,
        structuredContent: undefined,
      });
    });

    it("ui/download-file requires contents", async () => {
      const fb = await fallback();
      await expect(
        fb({ jsonrpc: "2.0", method: "ui/download-file" }),
      ).rejects.toMatchObject({ code: ErrorCode.InvalidParams, message: expect.stringMatching(/contents required/) });
      await expect(
        fb({ jsonrpc: "2.0", method: "ui/download-file", params: { contents: "x" } }),
      ).rejects.toMatchObject({ code: ErrorCode.InvalidParams });
    });

    it("ui/download-file summarizes multiple items in the confirm prompt", async () => {
      const confirm = vi.spyOn(window, "confirm").mockReturnValue(false);
      const fb = await fallback();
      await expect(
        fb({
          jsonrpc: "2.0",
          method: "ui/download-file",
          params: {
            contents: [
              { type: "resource", resource: {} },
              { type: "resource_link", name: "report.pdf", uri: "ui://x/r" },
              { type: "resource_link", uri: "https://h/dir/data.csv?x=1" },
              { uri: "https://h/.." },
              {},
              { type: "resource", resource: { uri: "a/b\\c" } },
            ],
          },
        }),
      ).resolves.toEqual({ isError: true });
      expect(confirm).toHaveBeenCalledWith(
        "Download files from this app?\n\nfile 1\nreport.pdf\ndata.csv\nfile 4\nfile 5\nfile 6",
      );
    });

    it("ui/download-file decodes base64 blobs with default mime and filename", async () => {
      vi.spyOn(window, "confirm").mockReturnValue(true);
      const createObjectURL = vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:x");
      vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
      let downloadName = "";
      vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function (
        this: HTMLAnchorElement,
      ) {
        downloadName = this.download;
      });
      const fb = await fallback();
      await expect(
        fb({
          jsonrpc: "2.0",
          method: "ui/download-file",
          params: { contents: [{ type: "resource", resource: { blob: btoa("hi") } }] },
        }),
      ).resolves.toEqual({});
      const blob = createObjectURL.mock.calls[0][0] as Blob;
      expect(blob.type).toBe("application/octet-stream");
      expect(blob.size).toBe(2);
      expect(downloadName).toBe("download");
    });

    it("ui/download-file rejects invalid base64, missing data and unsupported types", async () => {
      vi.spyOn(window, "confirm").mockReturnValue(true);
      const fb = await fallback();
      const dl = (item: Record<string, unknown>) =>
        fb({ jsonrpc: "2.0", method: "ui/download-file", params: { contents: [item] } });
      await expect(dl({ type: "resource", resource: { blob: "%%%" } })).rejects.toMatchObject({
        code: ErrorCode.InvalidParams,
        message: expect.stringMatching(/not valid base64/),
      });
      await expect(dl({ type: "resource", resource: { uri: "x" } })).rejects.toMatchObject({
        message: expect.stringMatching(/missing text\/blob/),
      });
      await expect(dl({ type: "text", text: "x" })).rejects.toMatchObject({
        message: expect.stringMatching(/Unsupported download content type/),
      });
    });

    it("ui/download-file resource_link fails when read returns no contents", async () => {
      vi.spyOn(window, "confirm").mockReturnValue(true);
      const fb = await fallback();
      readMcpAppResourceMock.mockResolvedValueOnce({ contents: [] });
      await expect(
        fb({
          jsonrpc: "2.0",
          method: "ui/download-file",
          params: { contents: [{ type: "resource_link", uri: "ui://x/file.txt" }] },
        }),
      ).rejects.toMatchObject({
        code: ErrorCode.InvalidParams,
        message: expect.stringMatching(/no contents for ui:\/\/x\/file.txt/),
      });
    });

    it("ui/download-file resource_link falls back to link uri when read fields are missing", async () => {
      vi.spyOn(window, "confirm").mockReturnValue(true);
      vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:x");
      vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
      const fb = await fallback();
      readMcpAppResourceMock.mockResolvedValueOnce({ contents: [{ uri: 5, mimeType: 1, blob: 2 }] } as never);
      await expect(
        fb({
          jsonrpc: "2.0",
          method: "ui/download-file",
          params: { contents: [{ type: "resource_link", uri: "ui://x/file.txt" }] },
        }),
      ).rejects.toMatchObject({ message: expect.stringMatching(/missing text\/blob/) });
    });

    it("ui/download-file resource_link downloads base64 blob content from resources/read", async () => {
      vi.spyOn(window, "confirm").mockReturnValue(true);
      const createObjectURL = vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:x");
      vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
      vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});
      const fb = await fallback();
      readMcpAppResourceMock.mockResolvedValueOnce({
        contents: [{ mimeType: "image/png", blob: btoa("abc") }],
      });
      await expect(
        fb({
          jsonrpc: "2.0",
          method: "ui/download-file",
          params: { contents: [{ type: "resource_link", uri: "ui://x/pic.png" }] },
        }),
      ).resolves.toEqual({});
      const blob = createObjectURL.mock.calls[0][0] as Blob;
      expect(blob.type).toBe("image/png");
      expect(blob.size).toBe(3);
    });

    it("tools/list includes nextCursor only when present and defaults tools", async () => {
      const fb = await fallback();
      listMcpAppToolsMock.mockResolvedValueOnce({ nextCursor: "c2" } as never);
      await expect(
        fb({ jsonrpc: "2.0", method: "tools/list", params: { cursor: "c1" } }),
      ).resolves.toEqual({ tools: [], nextCursor: "c2" });
      expect(listMcpAppToolsMock).toHaveBeenLastCalledWith("charts", "c1");
      listMcpAppToolsMock.mockResolvedValueOnce({ tools: [{ name: "a" }], nextCursor: "" } as never);
      await expect(fb({ jsonrpc: "2.0", method: "tools/list" })).resolves.toEqual({
        tools: [{ name: "a" }],
      });
    });
  });
});
