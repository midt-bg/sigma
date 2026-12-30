// Thin Vercel-AI-SDK wiring (spec §2). Carries NO logic — it maps the SDK-agnostic tool registry
// (tools.ts) to SDK `tool()`s and runs the streamed tool-calling loop against BgGPT, routed through
// the Cloudflare AI Gateway (§9.5). Everything testable lives in the pure modules; this layer needs
// `BGGPT_API_KEY` + bindings and is only exercised end-to-end on a deployed Worker.

import { createOpenAI } from '@ai-sdk/openai';
import {
  convertToModelMessages,
  jsonSchema,
  stepCountIs,
  streamText,
  tool,
  type ToolSet,
  type UIMessage,
} from 'ai';
import { buildSystemPrompt } from './system-prompt';
import { EMIT_REPORT_JSON_SCHEMA } from './emit-report-schema';
import { ASSISTANT_TOOLS, finalizeReport, type ToolContext } from './tools';
import { resolveMaxSteps } from './limit-setting';
import { logAssistantError, withSafeBody } from './log-safety';
import { quotaMessage, takeModelCall, type ModelQuotaEnv } from './model-quota';
import { withholdFigures } from './prose-guard';

export interface AgentEnv extends ModelQuotaEnv {
  BGGPT_API_KEY: string;
  AI_GATEWAY_BASE_URL?: string; // OpenAI-compatible AI Gateway passthrough; empty → DEFAULT_BASE_URL (§9.5)
  BGGPT_MODEL?: string;
  MAX_STEPS?: string;
}

const DEFAULT_MODEL = 'bggpt-gemma4-31b-it-bg-gptq-w4a16';
const DEFAULT_BASE_URL = 'https://api.mamay.ai/v1';

// What the provider needs in every request beyond the OpenAI protocol. Without a browser's User-Agent it
// answers 403. The model marks its tool calls with special tokens, which must stay in the text for the
// provider to find them, and it answers without a thinking phase.
const USER_AGENT = 'Mozilla/5.0';
const PROVIDER_FIELDS = {
  skip_special_tokens: false,
  chat_template_kwargs: { enable_thinking: false },
};

function forProvider(init: RequestInit = {}): RequestInit {
  const headers = new Headers(init.headers);
  headers.set('User-Agent', USER_AGENT); // the SDK has set its own
  if (typeof init.body !== 'string') return { ...init, headers };
  return {
    ...init,
    headers,
    body: JSON.stringify({ ...JSON.parse(init.body), ...PROVIDER_FIELDS }),
  };
}

// `.chat()` forces the chat-completions endpoint BgGPT speaks (not the OpenAI Responses API).
function buildModel(env: AgentEnv) {
  const provider = createOpenAI({
    baseURL: env.AI_GATEWAY_BASE_URL || DEFAULT_BASE_URL,
    apiKey: env.BGGPT_API_KEY,
    // Here, and not around the turn: every request to the provider passes through, so a step, a retry and
    // any model added later all draw on the shared budget.
    fetch: async (input, init) => {
      await takeModelCall(env, { signal: init?.signal ?? undefined });
      return fetch(input, forProvider(init));
    },
  });
  return provider.chat(env.BGGPT_MODEL || DEFAULT_MODEL);
}

function buildToolSet(ctx: ToolContext): ToolSet {
  const set: ToolSet = {};
  for (const t of ASSISTANT_TOOLS) {
    set[t.name] = tool({
      description: t.description,
      inputSchema: jsonSchema(t.parameters as unknown as Parameters<typeof jsonSchema>[0]),
      execute: async (input: unknown) => t.execute((input ?? {}) as Record<string, unknown>, ctx),
    });
  }
  // Terminal tool — finalizes the report by binding values from THIS turn's server-executed results
  // (never client-supplied). Returns validation errors for the model to retry against (§4, §9.1).
  set.emit_report = tool({
    description:
      'Финализира справка. Блоковете реферират резултатни хендъли (R1…); сървърът свързва числата. ' +
      'Извикай го за всеки отговор с число, класация, сравнение или разбивка (виж системните правила).',
    inputSchema: jsonSchema(EMIT_REPORT_JSON_SCHEMA as unknown as Parameters<typeof jsonSchema>[0]),
    execute: async (input: unknown) => {
      const r = finalizeReport(input, ctx);
      return r.ok
        ? { ok: true as const, report: r.report }
        : { ok: false as const, errors: r.errors };
    },
  });
  return set;
}

export interface RunAssistantOptions {
  env: AgentEnv;
  ctx: ToolContext;
  messages: UIMessage[];
  schemaContext?: string[];
  freshness?: string;
  abortSignal?: AbortSignal; // wire `request.signal` so a disconnect cancels the BgGPT loop (review #80)
}

/**
 * One log line per stream failure. A model failure reaches both `onError` hooks below with the same
 * value; a rejected tool call reaches only the second one, first as the error and then as its bare
 * message; a stream that breaks off reaches neither (see withSafeBody).
 */
function streamErrorLogger(requestId: string | undefined): (error: unknown) => void {
  const logged = new Set<unknown>();
  return (error) => {
    for (const earlier of logged) {
      if (error === earlier || (earlier instanceof Error && error === earlier.message)) return;
    }
    logged.add(error);
    logAssistantError({ step: 'stream', requestId }, error);
  };
}

/**
 * Run one assistant turn: BgGPT (via AI Gateway) + the bounded tool loop, returned as the streamed
 * UI-message Response the chat route hands back to the dock. (Returns a `Response` rather than the
 * SDK result so no internal SDK type leaks across the module boundary.)
 */
export async function runAssistant(opts: RunAssistantOptions): Promise<Response> {
  const maxSteps = resolveMaxSteps(opts.env.MAX_STEPS);
  if (!maxSteps) throw new Error('MAX_STEPS is invalid');
  const messages = await convertToModelMessages(opts.messages);
  const logStreamError = streamErrorLogger(opts.ctx.requestId);
  const result = streamText({
    model: buildModel(opts.env),
    system: buildSystemPrompt({ schemaContext: opts.schemaContext, freshness: opts.freshness }),
    messages,
    tools: buildToolSet(opts.ctx),
    toolChoice: 'auto',
    experimental_transform: () => withholdFigures(opts.ctx.results),
    stopWhen: stepCountIs(maxSteps),
    // Bound worst-case resource use (review #80): cancel on client disconnect; one explicit retry
    // (the SDK default of 2 silently multiplies the per-step call count beyond the visible step cap), made
    // by the SDK after a pause of two seconds or of the provider's Retry-After;
    // a per-step output backstop (the model emits block structure + refs, not the bound data values).
    abortSignal: opts.abortSignal,
    maxRetries: 1,
    maxOutputTokens: 4096,
    // The SDK's own default is `console.error(error)`: the raw APICallError, with the whole prompt and
    // the provider's response body in its properties.
    onError: ({ error }) => logStreamError(error),
  });
  const response = result.toUIMessageStreamResponse({
    // Graceful degradation (§7): a BgGPT outage / rate-limit / timeout surfaces mid-stream as a
    // readable Bulgarian line instead of a broken connection. The SDK default redacts the error to
    // "An error occurred." to avoid leaking server details — we log what kind of
    // failure it was (log-safety.ts) and show our own message. What the turn has already streamed, a
    // finished report included, stays.
    onError: (error) => {
      logStreamError(error);
      return (
        quotaMessage(error, opts.ctx.reportReady ?? false) ??
        'Асистентът временно не е достъпен. Опитай отново след малко.'
      );
    },
  });
  return withSafeBody(response, (error) => {
    // A client that went away is not a failure.
    if (!opts.abortSignal?.aborted) logStreamError(error);
  });
}
