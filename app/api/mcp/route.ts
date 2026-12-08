import { NextRequest, NextResponse } from 'next/server';
import crypto from 'crypto';
import { users } from '@/lib/db';
import { MCP_TOOLS, MCP_TOOL_MAP } from '@/lib/mcp-tools';
import type { McpContext } from '@/lib/mcp-tools';

export const dynamic = 'force-dynamic';
export const maxDuration = 60;

/**
 * MCP server (Streamable HTTP transport, JSON-RPC 2.0).
 *
 * Implemented without the MCP SDK on purpose: this app is built on the server
 * and a new dependency would mean an npm install in the deploy path. The wire
 * format is small enough to speak directly.
 *
 * Auth: Authorization: Bearer <MCP_TOKEN>. The connection acts as the user
 * named by MCP_USER_EMAIL, so every tool is scoped to that user's own data.
 */

const SUPPORTED_PROTOCOLS = ['2025-06-18', '2025-03-26', '2024-11-05'];
const DEFAULT_PROTOCOL = '2025-06-18';
const SERVER_INFO = { name: 'linkedin-prospector', version: '1.0.0' };

function safeEqual(a: string, b: string): boolean {
  const ab = Buffer.from(a, 'utf8');
  const bb = Buffer.from(b, 'utf8');
  if (ab.length !== bb.length) return false;
  try {
    return crypto.timingSafeEqual(ab, bb);
  } catch {
    return false;
  }
}

function authenticate(req: NextRequest): McpContext | null {
  const expected = process.env.MCP_TOKEN;
  if (!expected || expected.length < 16) return null; // refuse to run unconfigured

  const header = req.headers.get('authorization') || '';
  const match = header.match(/^Bearer\s+(.+)$/i);
  if (!match) return null;
  if (!safeEqual(match[1].trim(), expected)) return null;

  const email = process.env.MCP_USER_EMAIL || 'jeff@growwithmoco.com';
  const user = users.getByEmail(email) as any;
  if (!user) return null;

  return { userId: user.id, role: user.role || 'user' };
}

function result(id: any, value: any) {
  return { jsonrpc: '2.0', id, result: value };
}

function error(id: any, code: number, message: string) {
  return { jsonrpc: '2.0', id, error: { code, message } };
}

function handleRpc(msg: any, ctx: McpContext): any | null {
  if (!msg || msg.jsonrpc !== '2.0' || typeof msg.method !== 'string') {
    return error(msg?.id ?? null, -32600, 'Invalid JSON-RPC request');
  }

  const { method, id } = msg;
  const isNotification = id === undefined || id === null;

  // Notifications get no response at all.
  if (method.startsWith('notifications/')) return null;

  switch (method) {
    case 'initialize': {
      const asked = msg.params?.protocolVersion;
      const protocolVersion = SUPPORTED_PROTOCOLS.includes(asked) ? asked : DEFAULT_PROTOCOL;
      return result(id, {
        protocolVersion,
        capabilities: { tools: { listChanged: false } },
        serverInfo: SERVER_INFO,
        instructions:
          'LinkedIn Prospector. Contacts, sequences, enrollment, queue, labels, notes and reporting for one user. ' +
          'Nothing here sends immediately — actions are queued and released by the send engine under the account daily limit, ' +
          'send window and warmup rules. Call whoami first to see those limits. ' +
          'To run personalised outreach, enroll_contacts accepts per-contact copy via `messages`, which overrides the sequence template.',
      });
    }

    case 'ping':
      return result(id, {});

    case 'tools/list':
      return result(id, {
        tools: MCP_TOOLS.map((t) => ({
          name: t.name,
          description: t.description,
          inputSchema: t.inputSchema,
        })),
      });

    case 'tools/call': {
      const name = msg.params?.name;
      const tool = name ? MCP_TOOL_MAP[name] : undefined;
      if (!tool) return error(id, -32602, `Unknown tool: ${name}`);

      try {
        const value = tool.handler(msg.params?.arguments || {}, ctx);
        return result(id, {
          content: [{ type: 'text', text: JSON.stringify(value ?? null, null, 2) }],
          isError: false,
        });
      } catch (e: any) {
        // Tool failures are reported in-band so the model can react to them.
        return result(id, {
          content: [{ type: 'text', text: `Error: ${e?.message || String(e)}` }],
          isError: true,
        });
      }
    }

    default:
      if (isNotification) return null;
      return error(id, -32601, `Method not found: ${method}`);
  }
}

export async function POST(req: NextRequest) {
  const ctx = authenticate(req);
  if (!ctx) {
    return NextResponse.json(
      { jsonrpc: '2.0', id: null, error: { code: -32001, message: 'Unauthorized' } },
      { status: 401, headers: { 'WWW-Authenticate': 'Bearer realm="linkedin-prospector"' } }
    );
  }

  let body: any;
  try {
    body = await req.json();
  } catch {
    return NextResponse.json(error(null, -32700, 'Parse error'), { status: 400 });
  }

  // A batch is an array; a single call is an object.
  if (Array.isArray(body)) {
    const responses = body.map((m) => handleRpc(m, ctx)).filter((r) => r !== null);
    if (responses.length === 0) return new NextResponse(null, { status: 202 });
    return NextResponse.json(responses);
  }

  const response = handleRpc(body, ctx);
  if (response === null) return new NextResponse(null, { status: 202 });
  return NextResponse.json(response);
}

// This endpoint does not offer a server-initiated SSE stream; the spec says
// to answer GET with 405 in that case.
export async function GET() {
  return NextResponse.json(
    { error: 'This MCP endpoint speaks JSON-RPC over POST and does not offer an SSE stream.' },
    { status: 405, headers: { Allow: 'POST' } }
  );
}
