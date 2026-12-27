import type { AddressInfo } from 'node:net';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';

// Tests always use the in-memory database and the rule-based planner, so they never touch real data or quota.
delete process.env.DATABASE_URL;
delete process.env.POSTGRES_URL;
delete process.env.LLM_API_KEY;
const { default: app } = await import('../src/app.js');

export async function startServer() {
  const server = app.listen(0);
  await new Promise((resolve) => server.once('listening', resolve));
  return { url: `http://localhost:${(server.address() as AddressInfo).port}`, close: () => server.close() };
}

export async function evalToken(url: string, profile: object): Promise<string> {
  const response = await fetch(`${url}/api/eval/token`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(profile) });
  return (await response.json()).token;
}

/** Connects the official MCP client over HTTP, the same way Claude Desktop or MCP Inspector does. */
export async function connectMcp(url: string, token: string) {
  const client = new Client({ name: 'test', version: '1.0.0' });
  await client.connect(new StreamableHTTPClientTransport(new URL(`${url}/mcp`), { requestInit: { headers: { Authorization: `Bearer ${token}` } } }));
  await client.listTools(); // lets the client check results against the output schemas
  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const result = await client.callTool({ name, arguments: args });
    const text = (result.content as { text: string }[])[0]!.text;
    let error: { code: string; message: string } | undefined;
    if (result.isError) { try { error = JSON.parse(text).error; } catch { error = { code: 'BAD_ARGUMENTS', message: text }; } }
    return { data: result.structuredContent as any, error };
  };
  return { client, call };
}
