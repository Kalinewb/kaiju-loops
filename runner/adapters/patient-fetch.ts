// A stand-in for fetch that waits as long as its caller does. Node's own fetch gives up when a server sends nothing
// for 5 minutes, which is shorter than the time a run may take: a model on the owner's own computer can think longer
// than that. Here there is no time limit at all, so only the signal ends a request.
//
// It does what an adapter needs and no more: the body is a text, the whole answer is read before the Response is
// given, and a redirect is not followed. No error holds the address or a header, since a header can hold a key.

import { request as httpRequest } from 'node:http';
import type { ClientRequest, IncomingMessage } from 'node:http';
import { request as httpsRequest } from 'node:https';

export interface PatientInit {
  method?: string;
  headers?: Record<string, string>;
  body?: string;
  signal?: AbortSignal;
}

/** Statuses for which a Response may hold no body. */
const NO_BODY = [204, 205, 304];

/** A failure as its code alone: Node's own messages can quote the address or name a header. */
function failure(code: string): TypeError & { code: string } {
  return Object.assign(new TypeError(`The request failed (${code}).`), { code });
}

function codeOf(error: unknown): string {
  const e = error as { code?: unknown; name?: string } | undefined;
  return typeof e?.code === 'string' ? e.code : e?.name ?? 'unknown failure';
}

function asResponse(answer: IncomingMessage, body: Buffer): Response {
  const headers = new Headers();
  for (let i = 0; i < answer.rawHeaders.length; i += 2) headers.append(answer.rawHeaders[i], answer.rawHeaders[i + 1]);
  const status = answer.statusCode!;
  return new Response(NO_BODY.includes(status) ? null : new Uint8Array(body), { status, headers });
}

export function patientFetch(address: string, init: PatientInit = {}): Promise<Response> {
  const { method = 'GET', headers, body, signal } = init;
  return new Promise((resolve, reject) => {
    signal?.throwIfAborted();
    const url = URL.parse(address);
    if (!url) throw failure('ERR_INVALID_URL');
    if (url.username || url.password) throw failure('ERR_ADDRESS_WITH_SIGN_IN');

    let request: ClientRequest;
    try {
      request = (url.protocol === 'https:' ? httpsRequest : httpRequest)(url, {
        method,
        // `close`: every request has its own connection, so none is sent on one the server is just closing.
        headers: { accept: '*/*', 'user-agent': 'node', ...headers, 'accept-encoding': 'identity', connection: 'close' },
        // Node's shared connections have a time limit of their own; 0 switches it off.
        timeout: 0,
      });
    } catch (error) {
      throw failure(codeOf(error));
    }

    const end = (error: unknown) => {
      signal?.removeEventListener('abort', stop);
      reject(error);
      request.destroy();
    };
    const stop = () => end(signal!.reason);
    const fail = (error: unknown) => end(failure(codeOf(error)));
    const cutOff = () => fail({ code: 'ECONNRESET' });
    signal?.addEventListener('abort', stop, { once: true });

    let answered = false;
    request.on('error', fail);
    // A connection can close with neither an answer nor an error.
    request.on('close', () => { if (!answered) cutOff(); });
    request.on('response', (answer) => {
      answered = true;
      const chunks: Buffer[] = [];
      answer.on('data', (chunk: Buffer) => chunks.push(chunk));
      answer.on('error', fail);
      answer.on('close', () => { if (!answer.complete) cutOff(); });
      answer.on('end', () => {
        if (!answer.complete) return cutOff();
        signal?.removeEventListener('abort', stop);
        try {
          resolve(asResponse(answer, Buffer.concat(chunks)));
        } catch {
          // A status or a header that no Response can hold.
          fail({ code: 'ERR_BAD_ANSWER' });
        }
      });
    });
    request.end(body);
  });
}
