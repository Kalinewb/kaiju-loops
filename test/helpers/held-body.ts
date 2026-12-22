// A helper for tests of what the server does while a request body is still on its way. Not a test.
import type { Reply } from './server.ts';
import type { setup } from './server.ts';

type Server = ReturnType<typeof setup>;

/**
 * Starts a request whose body is held back: the server has the headers and waits for the rest.
 * `reading` resolves the first time the server asks for the body, so a test waits for that instead of a guess.
 * It fails after 10 seconds if the server never does. `finish(body)` sends the bytes (none if empty),
 * ends the body and returns the server's answer. The caller supplies its own headers and encodes its own body.
 */
export function heldBody(s: Server, method: string, path: string, headers: Record<string, string>) {
  let startedReading!: () => void;
  const started = new Promise<void>((resolve) => { startedReading = resolve; });
  let controller!: ReadableStreamDefaultController<Uint8Array>;
  const stream = new ReadableStream<Uint8Array>({
    start(c) { controller = c; },
    pull() { startedReading(); }, // enqueues nothing: the body stays held back
  }, { highWaterMark: 0 });
  const answer: Promise<Reply> = Promise.resolve(s.app.request(path, {
    method,
    headers: { 'x-forwarded-for': '192.168.1.5', 'x-forwarded-proto': 'http', ...headers },
    body: stream,
    duplex: 'half',
  } as RequestInit)).then(s.read);
  const reading = new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('the server never started reading the body')), 10_000);
    started.then(() => { clearTimeout(timer); resolve(); });
  });
  reading.catch(() => {}); // a test that never waits on it must not fail with an unhandled rejection
  return {
    reading,
    finish: async (body: string): Promise<Reply> => {
      if (body) controller.enqueue(new TextEncoder().encode(body));
      controller.close();
      return answer;
    },
  };
}
