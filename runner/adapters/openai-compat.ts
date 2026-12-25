// Any server that speaks the OpenAI chat-completions HTTP API: OpenAI itself, local model servers, gateways.
// It cannot change files and starts no process, so the core gives it only reading jobs with an answer it reads
// as data (docs/ARCHITECTURE.md section 4).
//
// The connection comes from the environment the runner injects: OPENAI_BASE_URL (for example
// http://127.0.0.1:1234/v1) and OPENAI_API_KEY, which a local server may not need. The key leaves this file only
// in the Authorization header: never in the log, a result or an error text.
//
// Times (limit.resetsAt) are epoch milliseconds, as everywhere in the data.

import type { ProviderConnection } from '../../shared/runner-api.ts';
import { patientFetch } from './patient-fetch.ts';
import type { ModelInfo, ProviderAdapter, RoleResult, RoleRun, RunState, Usage } from './types.ts';

export interface OpenAiCompatOptions {
  /** The models the owner configured for this provider, each with a tier. */
  models: ModelInfo[];
  /** Used for both the check and a run in place of the usual ways of asking. */
  fetch?: typeof fetch;
}

const CHECK_SECONDS = 15;
const MESSAGE_LENGTH = 300;
/** A key shorter than this is a stand-in for a local server ("x", "local"): it is not hidden inside an answer. */
const SECRET_LENGTH = 8;
const LONGEST_TIMER_MS = 2_147_483_647;
const LAST_DATE_MS = 8.64e15;

interface Server {
  host: string;
  headers: Record<string, string>;
  url(path: string): string;
  /** For every text that did not come from the model: takes the key out, however short it is. */
  hide(text: string): string;
  /** For the model's answer, which a short stand-in key must not mangle. */
  hideInAnswer(text: string): string;
}

/** The server the environment points at, or why there is none. A problem never repeats the address. */
function connect(env: Record<string, string>): Server | { problem: string } {
  const address = env.OPENAI_BASE_URL?.trim();
  if (!address) return { problem: 'OPENAI_BASE_URL is not set' };
  const base = URL.parse(address);
  if (!base || (base.protocol !== 'http:' && base.protocol !== 'https:')) return { problem: 'OPENAI_BASE_URL is not an http or https address' };
  const key = env.OPENAI_API_KEY?.trim() ?? '';
  const hide = (text: string) => (key ? text.split(key).join('[key]') : text);
  return {
    host: base.host,
    headers: key ? { authorization: `Bearer ${key}` } : {},
    url: (path) => {
      const url = new URL(base);
      url.pathname = url.pathname.replace(/\/+$/, '') + path;
      return url.href;
    },
    hide,
    hideInAnswer: (text) => (key.length >= SECRET_LENGTH ? hide(text) : text),
  };
}

/** What went wrong on the way, as a code. Never the exception's message, which can quote a header or the address. */
function failureCode(error: unknown): string {
  const e = error as { name?: string; code?: unknown; cause?: { code?: unknown } } | undefined;
  const code = e?.cause?.code ?? e?.code;
  return typeof code === 'string' ? code : e?.name ?? 'unknown failure';
}

function parseJson(body: string): any {
  try { return JSON.parse(body); } catch { return undefined; }
}

/** The server's own words about a failure, and whether it says the paid quota is used up. */
function serverError(body: string): { message: string; quota: boolean } {
  const data = parseJson(body);
  const error = data?.error;
  const message: string = [error?.message, error, data?.message, data?.detail].find((m) => typeof m === 'string' && m.trim() !== '') ?? body;
  return { message, quota: [error?.code, error?.type].includes('insufficient_quota') };
}

/** An `error` in a body: an object, or a text that says something. */
function isError(error: unknown): boolean {
  if (typeof error === 'string') return error.trim() !== '';
  return typeof error === 'object' && error !== null && !Array.isArray(error);
}

/** The HTTP status an error's code stands for, when it is one of a failure: a number, or digits in a text. */
function errorStatus(code: unknown): number | undefined {
  const status = typeof code === 'number' || (typeof code === 'string' && /^\d+$/.test(code)) ? Number(code) : NaN;
  return Number.isInteger(status) && status >= 400 && status <= 599 ? status : undefined;
}

/** One line, shortened. The key is taken out first, so that cutting can not leave half of it. */
function short(server: Server, message: string): string {
  const line = server.hide(message).replace(/\s+/g, ' ').trim();
  return line.length > MESSAGE_LENGTH ? `${line.slice(0, MESSAGE_LENGTH)}…` : line;
}

/** Retry-After is a number of seconds or an HTTP date. */
function retryAt(header: string | null): number | undefined {
  const value = header?.trim() ?? '';
  const at = /^\d+(\.\d+)?$/.test(value) ? Date.now() + Number(value) * 1000 : /[a-z]/i.test(value) ? Date.parse(value) : NaN;
  return Math.abs(at) <= LAST_DATE_MS ? Math.round(at) : undefined;
}

/** What a refusal names when the server does not take `response_format`. */
const REFUSED_FORM = /response_format|json_schema|structured output/i;

/**
 * The form of the answer in words, at the end of the system message. `response_format` alone is not enough: some servers
 * refuse it and others ignore it without a word.
 */
const answerForm = (schema: object): string =>
  `Answer with one JSON object and nothing before or after it. It must fit this JSON Schema:\n${JSON.stringify(schema)}`;

/**
 * The JSON of an answer: the whole of it, or else what is left without one leading <think> block and then without one
 * code fence around all the rest. Nothing else is searched for, so that JSON quoted in a sentence is never taken for
 * the answer. Undefined when it is no JSON.
 */
function answerJson(text: string): unknown {
  const whole = parseJson(text);
  if (whole !== undefined) return whole;
  const rest = text.replace(/^\s*<think>[\s\S]*?<\/think>/, '').trim();
  const fenced = /^```(?:json)?([\s\S]*)```$/i.exec(rest);
  return parseJson(fenced ? fenced[1] : rest);
}

const count = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : 0);

/** The environment this adapter reads, from the address and key the server sent with the job. What is missing is left out. */
export function connectionEnvironment(connection: ProviderConnection): Record<string, string> {
  return {
    ...(connection.base_url ? { OPENAI_BASE_URL: connection.base_url } : {}),
    ...(connection.api_key ? { OPENAI_API_KEY: connection.api_key } : {}),
  };
}

export function createOpenAiCompatAdapter(options: OpenAiCompatOptions): ProviderAdapter {
  const send: typeof fetch = options.fetch ?? ((input, init) => fetch(input, init));
  // A run may take longer than fetch waits for a silent server. The check has its own short limit and keeps fetch.
  const sendRun = options.fetch ?? patientFetch;

  async function check(env: Record<string, string>): Promise<{ ok: boolean; tech: string; plain: string }> {
    const server = connect(env);
    if ('problem' in server) {
      return { ok: false, tech: server.problem, plain: 'Not connected: the address of this AI provider is missing or not valid. Add it to connect.' };
    }
    const unreachable = 'Not connected: this AI provider could not be reached. Check that it is running and that its address is right.';
    try {
      const response = await send(server.url('/models'), { headers: server.headers, signal: AbortSignal.timeout(CHECK_SECONDS * 1000) });
      const body = await response.text();
      if (response.status === 401 || response.status === 403) {
        return { ok: false, tech: `the key was refused (HTTP ${response.status} from ${server.host})`, plain: 'Not connected: the key was refused. Check the key for this AI provider.' };
      }
      if (response.status !== 200) {
        return {
          ok: false,
          tech: `HTTP ${response.status} from ${server.host}: ${short(server, serverError(body).message) || 'no message'}`,
          plain: 'Not connected: this AI provider answered with a problem. Check its address, or try again later.',
        };
      }
      const models = parseJson(body)?.data;
      const found = Array.isArray(models) ? `${models.length} model(s)` : 'the list of models could not be read';
      return { ok: true, tech: `connected to ${server.host}: ${found}`, plain: 'This AI provider is connected.' };
    } catch (error) {
      return { ok: false, tech: `could not reach ${server.host} (${failureCode(error)})`, plain: unreachable };
    }
  }

  async function run(r: RoleRun): Promise<RoleResult> {
    const started = performance.now();
    const usage: Usage = { tokensIn: 0, tokensOut: 0, costEstimated: false };
    const finish = (state: RunState, text: string, extra: Partial<RoleResult> = {}): RoleResult => {
      r.log(`${state}: ${text}\n`);
      return { state, text, usage, limitsSeen: [], durationMs: Math.round(performance.now() - started), ...extra };
    };

    if (r.access.mode === 'write') return finish('error', 'This provider cannot change files, so it only takes reading work. This run asks to write.');
    const server = connect(r.env);
    if ('problem' in server) return finish('env_failed', server.problem);

    const timeout = AbortSignal.timeout(Math.min(Math.max(0, Math.ceil(r.budget.maxSeconds * 1000)), LONGEST_TIMER_MS));
    // One stop signal and one time budget, for both requests when the first is refused.
    const signal = AbortSignal.any([r.signal, timeout]);
    const system = r.output ? `${r.system}\n\n${answerForm(r.output.schema)}` : r.system;
    const messages = [{ role: 'system', content: system }, { role: 'user', content: r.prompt }];
    const ask = async (format?: object) => {
      const response = await sendRun(server.url('/chat/completions'), {
        method: 'POST',
        headers: { ...server.headers, 'content-type': 'application/json' },
        body: JSON.stringify({ model: r.model, messages, ...(format && { response_format: format }) }),
        signal,
      });
      return { response, body: await response.text() };
    };
    let response: Response;
    let body: string;
    r.log(server.hide(`asking ${r.model} at ${server.host}\n`));
    try {
      const format = r.output && { type: 'json_schema', json_schema: { name: 'answer', schema: r.output.schema, strict: true } };
      ({ response, body } = await ask(format));
      if (format && (response.status === 400 || response.status === 422)) {
        const { message } = serverError(body);
        if (REFUSED_FORM.test(message)) {
          r.log(`${server.hide(server.host)} refused response_format (HTTP ${response.status}: ${short(server, message)}), asking once more without it\n`);
          ({ response, body } = await ask());
        }
      }
    } catch (error) {
      if (r.signal.aborted) return finish('aborted', 'The run was stopped before the answer arrived.');
      if (timeout.aborted) return finish('timeout', `No answer from ${server.host} within ${r.budget.maxSeconds} seconds.`);
      const code = failureCode(error);
      // A fetch that was passed in can have its own limit on a silent server (Node's is 5 minutes), which can be
      // shorter than the run's budget. patientFetch has none.
      if (code === 'UND_ERR_HEADERS_TIMEOUT' || code === 'UND_ERR_BODY_TIMEOUT') return finish('timeout', `${server.host} stayed silent for too long (${code}).`);
      return finish('env_failed', `Could not reach ${server.host} (${code}).`);
    }

    /**
     * How a run ends on an error the provider names. `status` is undefined when it names none; `sent` says for the
     * technical line how the error came.
     */
    const failed = (status: number | undefined, errorBody: string, sent: string): RoleResult => {
      const { message, quota } = serverError(errorBody);
      const said = short(server, message);
      // 402 says that the account has no money left: a used-up quota, however the server words it.
      if (status === 429 || status === 402 || (status === undefined && quota)) {
        const spent = quota || status === 402;
        const window = spent ? 'quota' : 'rate';
        const resetsAt = retryAt(response.headers.get('retry-after'));
        const when = resetsAt === undefined ? '' : `, retry after ${new Date(resetsAt).toISOString()}`;
        const tech = `${spent ? 'Quota used up' : 'Rate limit'} at ${server.host} (${sent})${when}: ${said || 'no message'}`;
        return finish('limit', tech, { limit: { window, resetsAt, tech } });
      }
      // A redirect is not followed: the address is the owner's to change, and the new one is not repeated here.
      if (status !== undefined && status >= 300 && status <= 399) return finish('env_failed', `The address has moved (${sent} from ${server.host}).`);
      if (status === 401 || status === 403) return finish('env_failed', `The key was refused (${sent} from ${server.host}): ${said || 'no message'}`);
      // A server that is overloaded, too slow or broken, or a model or address it does not have, is not a bad answer:
      // only what is left, such as a request that is too long, is the work's own fault.
      const fault = status === undefined || status === 408 || status === 404 || status >= 500 ? 'env_failed' : 'error';
      return finish(fault, said || `${sent} from ${server.host} with no message`);
    };

    const { status } = response;
    if (status !== 200) return failed(status, body, `HTTP ${status}`);

    const data = parseJson(body);
    usage.tokensIn = count(data?.usage?.prompt_tokens);
    usage.tokensOut = count(data?.usage?.completion_tokens);
    const choice = data?.choices?.[0];
    const content: unknown = choice?.message?.content;
    // Some gateways answer 200 and put the failure of the model behind them in the body, at the top or in the choice.
    const holder = [data, choice].find((h) => isError(h?.error));
    if (holder && (typeof content !== 'string' || content.trim() === '')) {
      const code = errorStatus(holder.error.code);
      const sent = code === undefined ? 'error sent with HTTP 200' : `error ${code} sent with HTTP 200`;
      return failed(code, holder === data ? body : JSON.stringify(holder), sent);
    }
    const stopped = typeof choice?.finish_reason === 'string' ? ` (finish_reason ${short(server, choice.finish_reason)})` : '';
    if (typeof content !== 'string') {
      const why = typeof choice?.message?.refusal === 'string' ? choice.message.refusal : serverError(body).message;
      return finish('error', `The answer from ${server.host} was not valid: it holds no text${stopped}: ${short(server, why)}`);
    }
    const text = server.hideInAnswer(content);
    if (!r.output) return finish('ok', text);
    const structured = answerJson(text);
    if (structured === undefined) return finish('error', `The answer was not valid: it is not the JSON that was asked for${stopped}. It began: ${short(server, text)}`);
    return finish('ok', text, { structured });
  }

  return {
    kind: 'openai-compat',
    capabilities: { edits: false, shell: false, structured: true, reportsCost: false, reportsLimits: false },
    models: () => options.models,
    check,
    run,
  };
}
