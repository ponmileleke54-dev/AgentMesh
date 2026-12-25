/**
 * AgentRunner — base class for each agent process.
 *
 * Responsibilities:
 *   1. Runs a lightweight HTTP server on `a2aPort` to receive forwarded A2A messages
 *      from the local AXL node (configured via `a2a_addr` in node config)
 *   2. Dispatches incoming A2A requests to registered skill handlers
 *   3. Provides `emit()` to push coordination events back to the Next.js app
 *
 * Each agent process (research-alpha, risk-sentinel, execution-node) extends
 * this class, registers its skills, and calls `start()`.
 */
import { createServer, IncomingMessage, ServerResponse } from "http";
import type { CoordinationEvent } from "@/lib/types";
import {
  decodeRequestEnvelope,
  ENVELOPE_MAX_BYTES,
  type DecodedRequest,
  type EnvelopeDecodeResult,
} from "@/lib/axl/envelope";

export * from "@/lib/axl/envelope";
export * from "@/agents/shared/envelope";
export * from "@/agents/shared/decoder";

export type SkillHandler = (
  params: Record<string, unknown>,
  fromPeerId?: string
) => Promise<unknown>;

export class AgentRunner {
  private skills = new Map<string, SkillHandler>();
  private server = createServer(this.handleRequest.bind(this));

  constructor(
    protected readonly agentName: string,
    protected readonly axlPort: number,
    protected readonly a2aPort: number
  ) {}

  /** Register an A2A skill handler */
  skill(name: string, handler: SkillHandler): this {
    this.skills.set(name, handler);
    return this;
  }

  /** Start the A2A HTTP server */
  start(): void {
    this.server.listen(this.a2aPort, "127.0.0.1", () => {
      const names = [...this.skills.keys()].join(", ");
      console.log(
        `[${this.agentName}] A2A server listening on :${this.a2aPort} (skills: ${names})`
      );
    });
    this.server.on("error", (err) => {
      console.error(`[${this.agentName}] A2A server error:`, err);
    });
  }

  /** Push a coordination event to the Next.js app store via its internal API */
  protected async emit(event: Omit<CoordinationEvent, "id" | "timestamp">): Promise<void> {
    const { nanoid } = await import("nanoid");
    const appUrl =
      process.env.NEXT_PUBLIC_APP_URL ?? "http://localhost:3000";
    try {
      await fetch(`${appUrl}/api/events`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          ...event,
          id: nanoid(),
          timestamp: new Date().toISOString(),
        }),
      });
    } catch {
      /* non-fatal — the UI just won't get this event */
    }
  }

  private async handleRequest(
    req: IncomingMessage,
    res: ServerResponse
  ): Promise<void> {
    if (req.method !== "POST") {
      res.writeHead(405);
      res.end();
      return;
    }

    let body: string;
    try {
      body = await readBody(req, ENVELOPE_MAX_BYTES);
    } catch (err) {
      const message = err instanceof Error ? err.message : "request_error";
      const status = message === "request_too_large" ? 413 : 400;
      res.writeHead(status, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          jsonrpc: "2.0",
          id: null,
          error: { code: -32700, message },
        })
      );
      return;
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(body);
    } catch {
      res.writeHead(400, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "invalid_json" } })
      );
      return;
    }

    const decoded: EnvelopeDecodeResult = decodeRequestEnvelope(parsed);
    if (!decoded.ok) {
      const id = extractRequestId(parsed);
      res.writeHead(400, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          jsonrpc: "2.0",
          id,
          error: { code: decoded.code, message: decoded.error },
        })
      );
      return;
    }

    const envelope: DecodedRequest = decoded.value;
    const skill = envelope.skill;
    const skillParams = envelope.params;
    const requestId = envelope.requestId;

    const fromPeerId =
      (req.headers["x-from-peer-id"] as string | undefined) ?? undefined;

    const handler = this.skills.get(skill);
    if (!handler) {
      console.warn(`[${this.agentName}] Unknown skill: ${skill}`);
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          jsonrpc: "2.0",
          id: requestId,
          error: { code: -32601, message: `Unknown skill: ${skill}` },
        })
      );
      return;
    }

    console.log(`[${this.agentName}] ← ${skill} (from ${fromPeerId?.slice(0, 12) ?? "?"}…)`);

    try {
      const result = await handler(skillParams, fromPeerId);
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          jsonrpc: "2.0",
          id: requestId,
          result,
        })
      );
      console.log(`[${this.agentName}] → ${skill} responded`);
    } catch (err) {
      console.error(`[${this.agentName}] ${skill} error:`, err);
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          jsonrpc: "2.0",
          id: requestId,
          error: {
            code: -32603,
            message: err instanceof Error ? err.message : "Internal error",
          },
        })
      );
    }
  }
}

function extractRequestId(parsed: unknown): string | number | null {
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  const obj = parsed as Record<string, unknown>;
  const outerId = obj.id;
  if (outerId === null || typeof outerId === "string" || typeof outerId === "number") {
    if (outerId !== undefined) return outerId as string | number | null;
  }
  // Try to recover an inner request id from a nested SendMessage payload.
  const maybeParts = (obj.params as Record<string, unknown> | undefined)?.message;
  const text = (maybeParts as { parts?: { text?: string }[] } | undefined)?.parts?.[0]?.text;
  if (typeof text === "string") {
    try {
      const inner = JSON.parse(text);
      const innerId = (inner as Record<string, unknown>)?.request;
      const reqId = (innerId as Record<string, unknown> | undefined)?.id;
      if (reqId === null || typeof reqId === "string" || typeof reqId === "number") {
        return (reqId ?? null) as string | number | null;
      }
    } catch {
      /* ignore */
    }
  }
  return null;
}

function readBody(req: IncomingMessage, limit: number): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let settled = false;
    const finish = (err?: Error, value?: string) => {
      if (settled) return;
      settled = true;
      if (err) reject(err);
      else resolve(value ?? "");
    };

    req.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > limit) {
        req.pause();
        finish(new Error("request_too_large"));
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => finish(undefined, Buffer.concat(chunks).toString("utf-8")));
    req.on("error", (err) => finish(err instanceof Error ? err : new Error("request_error")));
    req.on("aborted", () => finish(new Error("request_aborted")));
    req.on("close", () => {
      if (!req.complete && !settled) finish(new Error("request_interrupted"));
    });
  });
}
