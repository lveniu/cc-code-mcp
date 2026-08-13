import { timingSafeEqual } from "node:crypto";
import type { IncomingHttpHeaders, IncomingMessage, ServerResponse } from "node:http";

import type { AppConfig } from "./config.js";

function appendHeaders(target: Headers, source: IncomingHttpHeaders): void {
  for (const [name, value] of Object.entries(source)) {
    if (value === undefined) continue;
    if (Array.isArray(value)) {
      for (const item of value) target.append(name, item);
    } else {
      target.set(name, value);
    }
  }
}

async function readBody(request: IncomingMessage, maxBytes: number): Promise<Buffer | undefined> {
  if (request.method === "GET" || request.method === "HEAD") return undefined;
  const chunks: Buffer[] = [];
  let bytes = 0;
  for await (const rawChunk of request) {
    const chunk = Buffer.isBuffer(rawChunk) ? rawChunk : Buffer.from(rawChunk as Uint8Array);
    bytes += chunk.length;
    if (bytes > maxBytes) throw new Error("REQUEST_TOO_LARGE");
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

export interface WebRequestContext {
  request: Request;
  abortController: AbortController;
}

export async function toWebRequest(
  incoming: IncomingMessage,
  response: ServerResponse,
  config: AppConfig,
): Promise<WebRequestContext> {
  const body = await readBody(incoming, config.defaults.max_request_bytes);
  const headers = new Headers();
  appendHeaders(headers, incoming.headers);
  const host = incoming.headers.host ?? `${config.server.host}:${config.server.port}`;
  const url = new URL(incoming.url ?? "/", `http://${host}`);
  const abortController = new AbortController();
  incoming.once("aborted", () => abortController.abort(new Error("client aborted request")));
  response.once("close", () => {
    if (!response.writableEnded) abortController.abort(new Error("client disconnected"));
  });
  const init: RequestInit = {
    method: incoming.method ?? "GET",
    headers,
    signal: abortController.signal,
  };
  if (body !== undefined && body.length > 0) init.body = new Uint8Array(body);
  return { request: new Request(url, init), abortController };
}

export async function sendWebResponse(webResponse: Response, response: ServerResponse): Promise<void> {
  response.statusCode = webResponse.status;
  response.statusMessage = webResponse.statusText;
  for (const [name, value] of webResponse.headers) response.setHeader(name, value);
  if (!webResponse.body) {
    response.end();
    return;
  }
  try {
    for await (const chunk of webResponse.body) {
      if (response.destroyed) break;
      if (!response.write(Buffer.from(chunk))) {
        await new Promise<void>((resolve) => response.once("drain", resolve));
      }
    }
  } finally {
    if (!response.destroyed && !response.writableEnded) response.end();
  }
}

export function isAuthorized(request: Request, config: AppConfig): boolean {
  const environmentName = config.server.auth_token_env;
  if (!environmentName) return true;
  const expected = process.env[environmentName];
  const supplied = request.headers.get("authorization");
  if (!expected || !supplied?.startsWith("Bearer ")) return false;
  const actual = supplied.slice("Bearer ".length);
  const expectedBytes = Buffer.from(expected, "utf8");
  const actualBytes = Buffer.from(actual, "utf8");
  return expectedBytes.length === actualBytes.length && timingSafeEqual(expectedBytes, actualBytes);
}
