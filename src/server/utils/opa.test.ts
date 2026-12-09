import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { resolve } from "node:path";

const fsMock = vi.hoisted(() => ({
  existsSync: vi.fn(),
  readdirSync: vi.fn(),
  readFileSync: vi.fn(),
  mkdtempSync: vi.fn(),
  rmSync: vi.fn(),
  watch: vi.fn(),
}));
const execFileSync = vi.hoisted(() => vi.fn());
const loadPolicy = vi.hoisted(() => vi.fn());

vi.mock("node:fs", () => ({ ...fsMock, default: fsMock }));
vi.mock("node:child_process", () => ({ execFileSync, default: { execFileSync } }));
vi.mock("@open-policy-agent/opa-wasm", () => ({ loadPolicy }));

import { createOpaEngine } from "./opa.js";

const PROJECT_ROOT = resolve(__dirname, "../../..");
const BUNDLE = Buffer.from("wasm-bundle");

function makeLogger() {
  return { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
}

interface FakeWatcher {
  on: ReturnType<typeof vi.fn>;
  close: ReturnType<typeof vi.fn>;
  listener?: (eventType: string, filename: string | null) => void;
}

let watcher: FakeWatcher;

function policyReturning(result: unknown) {
  return { evaluate: vi.fn().mockReturnValue(result) };
}

describe("createOpaEngine", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    fsMock.existsSync.mockReturnValue(true);
    fsMock.readdirSync.mockReturnValue(["policy.rego", "data.json"]);
    fsMock.mkdtempSync.mockReturnValue("/tmp/opa-bundle-xyz");
    fsMock.readFileSync.mockReturnValue(BUNDLE);
    watcher = { on: vi.fn(), close: vi.fn() };
    fsMock.watch.mockImplementation((_dir: string, listener: FakeWatcher["listener"]) => {
      watcher.listener = listener;
      return watcher;
    });
    execFileSync.mockReturnValue(Buffer.from(""));
    loadPolicy.mockResolvedValue(policyReturning([]));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  describe("policy directory resolution", () => {
    it("uses an absolute policy path as-is", async () => {
      const engine = await createOpaEngine("/etc/policies", makeLogger());
      expect(fsMock.existsSync).toHaveBeenCalledWith("/etc/policies");
      expect(execFileSync.mock.calls[0][1].at(-1)).toBe("/etc/policies");
      engine.destroy();
    });

    it("resolves a relative policy path against the project root", async () => {
      const engine = await createOpaEngine("config/custom", makeLogger());
      expect(fsMock.existsSync).toHaveBeenCalledWith(resolve(PROJECT_ROOT, "config/custom"));
      engine.destroy();
    });

    it("defaults to config/compliance when no path is given", async () => {
      const engine = await createOpaEngine("", makeLogger());
      expect(fsMock.existsSync).toHaveBeenCalledWith(resolve(PROJECT_ROOT, "config/compliance"));
      engine.destroy();
    });
  });

  describe("compilation", () => {
    it("builds a wasm bundle with the opa CLI, loads it and cleans up the temp dir", async () => {
      const log = makeLogger();
      const engine = await createOpaEngine("/p", log);

      expect(execFileSync).toHaveBeenCalledWith(
        "opa",
        [
          "build",
          "-t", "wasm",
          "-e", "compliance/ui/deny",
          "-e", "compliance/ui/violations",
          "-o", "/tmp/opa-bundle-xyz/bundle.tar.gz",
          "/p",
        ],
        { timeout: 30_000, stdio: "pipe" },
      );
      expect(fsMock.readFileSync).toHaveBeenCalledWith("/tmp/opa-bundle-xyz/bundle.tar.gz");
      expect(loadPolicy).toHaveBeenCalledWith(BUNDLE);
      expect(log.info).toHaveBeenCalledWith("OPA policies compiled from /p");
      expect(fsMock.rmSync).toHaveBeenCalledWith("/tmp/opa-bundle-xyz", { recursive: true, force: true });
      expect(engine.isLoaded()).toBe(true);
      engine.destroy();
    });

    it("is not loaded and never calls opa when the directory does not exist", async () => {
      fsMock.existsSync.mockReturnValue(false);
      const engine = await createOpaEngine("/missing", makeLogger());
      expect(execFileSync).not.toHaveBeenCalled();
      expect(fsMock.watch).not.toHaveBeenCalled();
      expect(engine.isLoaded()).toBe(false);
      expect(engine.evaluate({})).toEqual([]);
    });

    it("is not loaded when the directory has no .rego files", async () => {
      fsMock.readdirSync.mockReturnValue(["README.md", "data.json"]);
      const engine = await createOpaEngine("/p", makeLogger());
      expect(execFileSync).not.toHaveBeenCalled();
      expect(engine.isLoaded()).toBe(false);
      engine.destroy();
    });

    it("logs an install hint when the opa CLI is missing", async () => {
      execFileSync.mockImplementation(() => {
        throw new Error("spawnSync opa ENOENT");
      });
      const log = makeLogger();
      const engine = await createOpaEngine("/p", log);
      expect(log.error).toHaveBeenCalledWith(expect.stringContaining("opa CLI not found"));
      expect(engine.isLoaded()).toBe(false);
      expect(fsMock.rmSync).toHaveBeenCalled();
      engine.destroy();
    });

    it("treats a 'not found' message as a missing CLI too", async () => {
      execFileSync.mockImplementation(() => {
        throw new Error("opa: command not found");
      });
      const log = makeLogger();
      const engine = await createOpaEngine("/p", log);
      expect(log.error).toHaveBeenCalledWith(expect.stringContaining("opa CLI not found"));
      engine.destroy();
    });

    it("logs compilation failures, including non-Error throws", async () => {
      execFileSync.mockImplementation(() => {
        throw new Error("rego_parse_error: unexpected token");
      });
      const log = makeLogger();
      const engine = await createOpaEngine("/p", log);
      expect(log.error).toHaveBeenCalledWith("OPA compilation failed: rego_parse_error: unexpected token");

      execFileSync.mockImplementation(() => {
        throw "exit status 1";
      });
      await engine.reload();
      expect(log.error).toHaveBeenCalledWith("OPA compilation failed: exit status 1");
      expect(engine.isLoaded()).toBe(false);
      engine.destroy();
    });

    it("ignores errors while cleaning up the temp dir", async () => {
      fsMock.rmSync.mockImplementation(() => {
        throw new Error("EBUSY");
      });
      const engine = await createOpaEngine("/p", makeLogger());
      expect(engine.isLoaded()).toBe(true);
      engine.destroy();
    });

    it("logs and stays unloaded when the wasm bundle fails to load", async () => {
      const log = makeLogger();
      loadPolicy.mockRejectedValueOnce(new Error("bad wasm"));
      const engine = await createOpaEngine("/p", log);
      expect(log.error).toHaveBeenCalledWith("Failed to load compiled OPA bundle: bad wasm");
      expect(engine.isLoaded()).toBe(false);

      loadPolicy.mockRejectedValueOnce("corrupt");
      await engine.reload();
      expect(log.error).toHaveBeenCalledWith("Failed to load compiled OPA bundle: corrupt");
      engine.destroy();
    });

    it("unloads a previously loaded policy when a reload finds no policies", async () => {
      const engine = await createOpaEngine("/p", makeLogger());
      expect(engine.isLoaded()).toBe(true);
      fsMock.readdirSync.mockReturnValue([]);
      await engine.reload();
      expect(engine.isLoaded()).toBe(false);
      engine.destroy();
    });

    it("falls back to console logging when no logger is supplied", async () => {
      const info = vi.spyOn(console, "log").mockImplementation(() => {});
      const engine = await createOpaEngine("/p");
      expect(info).toHaveBeenCalledWith("OPA policies compiled from /p");
      engine.destroy();
      info.mockRestore();
    });
  });

  describe("evaluate", () => {
    async function engineWith(result: unknown, log = makeLogger()) {
      const policy = policyReturning(result);
      loadPolicy.mockResolvedValue(policy);
      const engine = await createOpaEngine("/p", log);
      return { engine, policy, log };
    }

    it("maps deny entries to violations, using msg when present", async () => {
      const { engine, policy } = await engineWith([
        { result: { deny: [{ msg: "debug mode is restricted" }, "plain string", 42, null] } },
      ]);
      const input = { features: { debug_mode_default: true } };
      expect(engine.evaluate(input)).toEqual([
        { message: "debug mode is restricted" },
        { message: "plain string" },
        { message: "42" },
        { message: "null" },
      ]);
      expect(policy.evaluate).toHaveBeenCalledWith(input);
      engine.destroy();
    });

    it("uses violations when deny is absent", async () => {
      const { engine } = await engineWith([{ result: { violations: [{ msg: "v1" }] } }]);
      expect(engine.evaluate({})).toEqual([{ message: "v1" }]);
      engine.destroy();
    });

    it.each([
      ["no result sets", []],
      ["a null result", null],
      ["a result set without a result", [{}]],
      ["a result with neither deny nor violations", [{ result: {} }]],
      ["a non-array deny", [{ result: { deny: "nope" } }]],
    ])("returns no violations for %s", async (_label, result) => {
      const { engine } = await engineWith(result);
      expect(engine.evaluate({})).toEqual([]);
      engine.destroy();
    });

    it("logs and returns no violations when evaluation throws", async () => {
      const log = makeLogger();
      const policy = {
        evaluate: vi
          .fn()
          .mockImplementationOnce(() => {
            throw new Error("wasm trap");
          })
          .mockImplementationOnce(() => {
            throw "boom";
          }),
      };
      loadPolicy.mockResolvedValue(policy);
      const engine = await createOpaEngine("/p", log);

      expect(engine.evaluate({})).toEqual([]);
      expect(log.error).toHaveBeenCalledWith("OPA evaluation error: wasm trap");
      expect(engine.evaluate({})).toEqual([]);
      expect(log.error).toHaveBeenCalledWith("OPA evaluation error: boom");
      engine.destroy();
    });
  });

  describe("file watching", () => {
    it("watches the policy dir and swallows watcher errors", async () => {
      const engine = await createOpaEngine("/p", makeLogger());
      expect(fsMock.watch).toHaveBeenCalledWith("/p", expect.any(Function));
      expect(watcher.on).toHaveBeenCalledWith("error", expect.any(Function));
      const onError = watcher.on.mock.calls[0][1] as () => void;
      expect(() => onError()).not.toThrow();
      engine.destroy();
    });

    it("recompiles (debounced) when a .rego or .json file changes", async () => {
      vi.useFakeTimers();
      const log = makeLogger();
      const engine = await createOpaEngine("/p", log);
      expect(execFileSync).toHaveBeenCalledTimes(1);

      watcher.listener!("change", "policy.rego");
      watcher.listener!("change", "data.json");
      await vi.advanceTimersByTimeAsync(499);
      expect(execFileSync).toHaveBeenCalledTimes(1);

      await vi.advanceTimersByTimeAsync(1);
      expect(execFileSync).toHaveBeenCalledTimes(2);
      expect(log.info).toHaveBeenCalledWith("Policy file changed (data.json) — recompiling");
      engine.destroy();
    });

    it("ignores changes to unrelated or unnamed files", async () => {
      vi.useFakeTimers();
      const engine = await createOpaEngine("/p", makeLogger());
      watcher.listener!("rename", "notes.txt");
      watcher.listener!("rename", null);
      await vi.advanceTimersByTimeAsync(1000);
      expect(execFileSync).toHaveBeenCalledTimes(1);
      engine.destroy();
    });

    it("destroy() closes the watcher, cancels a pending reload and unloads the policy", async () => {
      vi.useFakeTimers();
      const engine = await createOpaEngine("/p", makeLogger());
      watcher.listener!("change", "policy.rego");

      engine.destroy();
      expect(watcher.close).toHaveBeenCalledTimes(1);
      expect(engine.isLoaded()).toBe(false);

      await vi.advanceTimersByTimeAsync(1000);
      expect(execFileSync).toHaveBeenCalledTimes(1);

      // Second destroy is a no-op
      engine.destroy();
      expect(watcher.close).toHaveBeenCalledTimes(1);
    });

    it("still works when the watcher cannot be created", async () => {
      fsMock.watch.mockImplementation(() => {
        throw new Error("EMFILE");
      });
      const engine = await createOpaEngine("/p", makeLogger());
      expect(engine.isLoaded()).toBe(true);
      expect(() => engine.destroy()).not.toThrow();
    });
  });
});
