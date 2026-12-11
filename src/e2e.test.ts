import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { bootstrap } from "./bootstrap.js";
import type { DiggerConfig } from "./config.js";
import {
  cleanupTmpDir,
  initRepo,
  makeConfig,
  makeLocalRepo,
  makePkg,
} from "./testHelpers.js";

const CONFIGURED_TOOLS = [
  "dig_file",
  "dig_list",
  "dig_lookup",
  "dig_package_files",
  "dig_package_overview",
  "dig_refresh",
  "dig_repo_overview",
  "dig_signatures",
  "dig_status",
];

let tmpDir: string;
let stderrSpy: ReturnType<typeof vi.spyOn>;
let client: Client | undefined;
let server: McpServer | undefined;

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mcp-digger-e2e-"));
  stderrSpy = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
});

afterEach(async () => {
  try {
    await client?.close();
    await server?.close();
  } finally {
    client = undefined;
    server = undefined;
    stderrSpy.mockRestore();
    cleanupTmpDir(tmpDir);
  }
});

async function connectClient(config: DiggerConfig | null): Promise<Client> {
  server = new McpServer({ name: "mcp-digger", version: "0.0.0-test" });
  bootstrap(server, config, path.join(tmpDir, ".digger/config.json"));

  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  client = new Client({ name: "e2e-test", version: "0.0.0" });
  await client.connect(clientTransport);
  return client;
}

async function makeMyLibConfig(): Promise<DiggerConfig> {
  const cacheDir = path.join(tmpDir, "cache");
  const repoDir = await initRepo(tmpDir, {
    "src/MyLib/IService.cs": [
      "namespace MyLib;",
      "public interface IService",
      "{",
      "    void Execute();",
      "}",
    ].join("\n"),
  });
  const pkg = makePkg("MyLib", "myrepo", "src", cacheDir);
  const repo = makeLocalRepo("myrepo", repoDir, [pkg], tmpDir);
  return makeConfig([repo], tmpDir, cacheDir);
}

function textOf(result: CallToolResult): string {
  return result.content
    .flatMap((part) => (part.type === "text" ? [part.text] : []))
    .join("\n");
}

async function callTool(
  mcpClient: Client,
  name: string,
  args: Record<string, unknown>,
): Promise<CallToolResult> {
  return (await mcpClient.callTool({ name, arguments: args })) as CallToolResult;
}

describe("MCP protocol e2e (configured)", () => {
  it("lists all nine dig tools", async () => {
    const mcpClient = await connectClient(await makeMyLibConfig());

    const { tools } = await mcpClient.listTools();

    expect(tools.map((t) => t.name).sort()).toEqual(CONFIGURED_TOOLS);
  });

  it("publishes the dig_lookup input schema", async () => {
    const mcpClient = await connectClient(await makeMyLibConfig());

    const { tools } = await mcpClient.listTools();
    const schema = tools.find((t) => t.name === "dig_lookup")?.inputSchema;

    expect(schema?.type).toBe("object");
    expect(schema?.required).toEqual(["keyword"]);
    expect(schema?.properties).toMatchObject({
      keyword: { type: "string" },
      packageName: { type: "string" },
      mode: { type: "string", enum: ["symbol", "implements", "references"] },
    });
  });

  it("finds a type through dig_lookup", async () => {
    const mcpClient = await connectClient(await makeMyLibConfig());

    const result = await callTool(mcpClient, "dig_lookup", {
      packageName: "MyLib",
      keyword: "IService",
    });

    expect(result.isError).toBeFalsy();
    expect(textOf(result)).toContain("IService.cs");
  });

  it.each([
    ["missing keyword", { packageName: "MyLib" }],
    ["numeric keyword", { packageName: "MyLib", keyword: 42 }],
  ])("rejects %s with an input validation error", async (_label, args) => {
    const mcpClient = await connectClient(await makeMyLibConfig());

    const result = await callTool(mcpClient, "dig_lookup", args);

    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain(
      "Input validation error: Invalid arguments for tool dig_lookup",
    );
    expect(textOf(result)).toMatch(/keyword/);
  });

  it("keeps serving after an invalid call", async () => {
    const mcpClient = await connectClient(await makeMyLibConfig());
    await callTool(mcpClient, "dig_lookup", { packageName: "MyLib" });

    const result = await callTool(mcpClient, "dig_lookup", {
      packageName: "MyLib",
      keyword: "IService",
    });

    expect(result.isError).toBeFalsy();
    expect(textOf(result)).toContain("IService.cs");
  });
});

describe("MCP protocol e2e (unconfigured)", () => {
  it("lists only dig_status and dig_init", async () => {
    const mcpClient = await connectClient(null);

    const { tools } = await mcpClient.listTools();

    expect(tools.map((t) => t.name).sort()).toEqual(["dig_init", "dig_status"]);
  });

  it("reports unconfigured mode through dig_status", async () => {
    const mcpClient = await connectClient(null);

    const result = await callTool(mcpClient, "dig_status", {});

    expect(result.isError).toBeFalsy();
    expect(textOf(result)).toContain("unconfigured mode");
  });
});
