// The one way the assistant writes a failure to the server log.
//
// An error caught here can carry the conversation: the AI SDK's APICallError holds the whole prompt in
// `requestBodyValues` and the provider's answer in `responseBody`, a provider quotes its input back in
// `message`, and D1 quotes the SQL the model built from the question. Blanking the known question out
// of such text does not hold — a partial quote, another letter case, an escape sequence or a two-word
// question all slip past a match. So no text of the error is ever copied: every field below is a number,
// a boolean or a constant of this file, and the error only chooses among them. What is not recognised
// is logged as unrecognised.

/** Where in the turn the failure happened. */
export type AssistantStep =
  | 'request' // reading the request and preparing the turn
  | 'schema_context' // RAG grounding; the turn goes on with the full dictionary
  | 'freshness' // the dates of the data; the turn goes on without them
  | 'start' // before the stream was handed back
  | 'stream' // the model call, or a tool call the SDK rejected
  | 'run_sql'
  | 'semantic_search';

export interface AssistantFailure {
  step: AssistantStep;
  requestId?: string;
  /** The failed attempt, when the read is about to be retried. */
  attempt?: number;
}

export interface ErrorFacts {
  type: string;
  code?: string;
  status?: number;
  retryable?: boolean;
}

const ERROR_TYPES = new Set([
  'Error',
  'AggregateError',
  'EvalError',
  'RangeError',
  'ReferenceError',
  'SyntaxError',
  'TypeError',
  'URIError',
  // DOMException names
  'AbortError',
  'DataCloneError',
  'InvalidStateError',
  'NetworkError',
  'NotSupportedError',
  'OperationError',
  'TimeoutError',
  // Workers AI
  'AiError',
  'InferenceUpstreamError',
  // model-quota.ts
  'ModelQuotaError',
  // AI SDK
  'AI_APICallError',
  'AI_DownloadError',
  'AI_EmptyResponseBodyError',
  'AI_InvalidArgumentError',
  'AI_InvalidDataContentError',
  'AI_InvalidMessageRoleError',
  'AI_InvalidPromptError',
  'AI_InvalidResponseDataError',
  'AI_InvalidStreamPartError',
  'AI_InvalidToolApprovalError',
  'AI_InvalidToolApprovalSignatureError',
  'AI_InvalidToolInputError',
  'AI_JSONParseError',
  'AI_LoadAPIKeyError',
  'AI_LoadSettingError',
  'AI_MessageConversionError',
  'AI_MissingToolResultsError',
  'AI_NoContentGeneratedError',
  'AI_NoImageGeneratedError',
  'AI_NoObjectGeneratedError',
  'AI_NoOutputGeneratedError',
  'AI_NoSpeechGeneratedError',
  'AI_NoSuchModelError',
  'AI_NoSuchProviderError',
  'AI_NoSuchToolError',
  'AI_NoTranscriptGeneratedError',
  'AI_NoVideoGeneratedError',
  'AI_RetryError',
  'AI_TooManyEmbeddingValuesForCallError',
  'AI_ToolCallNotFoundForApprovalError',
  'AI_ToolCallRepairError',
  'AI_ToolChoiceViolationError',
  'AI_TypeValidationError',
  'AI_UIMessageStreamError',
  'AI_UnsupportedFunctionalityError',
  'AI_UnsupportedModelVersionError',
]);

const ERROR_CODES = new Set([
  // AI_RetryError.reason
  'abort',
  'errorNotRetryable',
  'maxRetriesExceeded',
  // OpenAI-compatible `error.code` / `error.type`
  'authentication_error',
  'content_filter',
  'context_length_exceeded',
  'insufficient_quota',
  'invalid_api_key',
  'invalid_request_error',
  'model_not_found',
  'overloaded_error',
  'permission_error',
  'rate_limit_error',
  'rate_limit_exceeded',
  'server_error',
  'timeout',
  // ModelQuotaError.reason
  'quota_day_spent',
  'quota_minute_spent',
  'quota_unavailable',
  'quota_unset',
]);

// D1 and embed() put the kind of failure only in the message. The message is searched, never copied.
const MESSAGE_CODES: [RegExp, string][] = [
  [/^embed: expected \d+ vectors/, 'embedding_count_mismatch'],
  [/^embed: unexpected response$/, 'embedding_unexpected_response'],
  [/D1 DB is overloaded|Requests queued for too long/, 'd1_overloaded'],
  [/no such column/, 'd1_no_such_column'],
  [/no such table/, 'd1_no_such_table'],
  [/no such function/, 'd1_no_such_function'],
  [/ambiguous column name/, 'd1_ambiguous_column'],
  [/misuse of aggregate/, 'd1_misuse_of_aggregate'],
  [/syntax error|incomplete input|unrecognized token/, 'd1_syntax_error'],
  [/pattern too complex/, 'd1_pattern_too_complex'],
  [/network connection lost/i, 'connection_lost'],
  [/exceeded timeout|timed out/i, 'timeout'],
  [/SQLITE_|D1_/, 'd1_error'],
];
const MAX_SEARCHED_CHARS = 4096;
const MAX_CAUSES = 4;

/** Reads a property of anything. A throwing getter or proxy reads as absent: this runs in catch blocks. */
function field(value: unknown, key: string): unknown {
  if (typeof value !== 'object' || value === null) return undefined;
  try {
    return Reflect.get(value, key);
  } catch {
    return undefined;
  }
}

function isInstance(value: unknown, type: typeof Error | typeof Response): boolean {
  try {
    return value instanceof type;
  } catch {
    return false;
  }
}

function errorType(error: unknown): string {
  if (error === null) return 'null';
  if (typeof error !== 'object') return typeof error;
  if (isInstance(error, Response)) return 'Response';
  const name = field(error, 'name');
  if (typeof name === 'string' && ERROR_TYPES.has(name)) return name;
  return isInstance(error, Error) ? 'unrecognised' : 'object';
}

function errorCode(error: unknown): string | undefined {
  const body = field(field(error, 'data'), 'error');
  const named = [
    field(error, 'code'),
    field(error, 'type'),
    field(error, 'reason'),
    field(body, 'code'),
    field(body, 'type'),
  ].find((code): code is string => typeof code === 'string' && ERROR_CODES.has(code));
  if (named) return named;

  const message = typeof error === 'string' ? error : field(error, 'message');
  if (typeof message !== 'string') return undefined;
  const searched = message.slice(0, MAX_SEARCHED_CHARS);
  return MESSAGE_CODES.find(([pattern]) => pattern.test(searched))?.[1];
}

function httpStatus(error: unknown): number | undefined {
  // A provider that fails mid-stream sends a plain `{ message, type, code }`, with the status in `code`.
  return [field(error, 'statusCode'), field(error, 'status'), field(error, 'code')].find(
    (status): status is number =>
      typeof status === 'number' && Number.isInteger(status) && status >= 100 && status <= 599,
  );
}

function factsOf(error: unknown): ErrorFacts {
  const retryable = field(error, 'isRetryable');
  return {
    type: errorType(error),
    code: errorCode(error),
    status: httpStatus(error),
    retryable: typeof retryable === 'boolean' ? retryable : undefined,
  };
}

/** The error and what caused it (a RetryError keeps the last failure in `lastError`), outermost first. */
export function describeError(error: unknown): ErrorFacts[] {
  const facts = [factsOf(error)];
  const seen = new Set([error]);
  let current = error;
  while (facts.length <= MAX_CAUSES) {
    current = field(current, 'lastError') ?? field(current, 'cause');
    if (current === undefined || current === null || seen.has(current)) break;
    seen.add(current);
    facts.push(factsOf(current));
  }
  return facts;
}

/** Cloudflare's id of the request, which also finds the rest of its log lines. */
export function requestIdOf(request: Request): string | undefined {
  const ray = request.headers.get('CF-Ray') ?? '';
  return /^[0-9a-f]{16}(-[A-Z]{3})?$/.test(ray) ? ray : undefined;
}

/** One line of JSON per failure, as in workers/request-log.ts; a warning if a retry follows. Never throws. */
export function logAssistantError(
  { step, requestId, attempt }: AssistantFailure,
  error: unknown,
): void {
  const [facts, ...causes] = describeError(error);
  const line = JSON.stringify({
    evt: 'assistant.error',
    step,
    requestId,
    attempt,
    ...facts,
    causes: causes.length > 0 ? causes : undefined,
  });
  if (attempt === undefined) console.error(line);
  else console.warn(line);
}

/**
 * The same response, whose body can fail only with an error that says nothing about the turn. A stream
 * the AI SDK breaks off (a malformed tool call, a dropped connection) bypasses its `onError` hooks and
 * hands the raw error to whoever reads the body: React Router logs it whole for `.data`, and otherwise
 * the Workers runtime receives it. `onFailure` gets the raw error; the reader never does.
 */
export function withSafeBody(response: Response, onFailure: (error: unknown) => void): Response {
  const reader = response.body?.getReader();
  if (!reader) return response;
  let cancelled = false;
  const body = new ReadableStream<Uint8Array>(
    {
      async pull(controller) {
        let part: Awaited<ReturnType<typeof reader.read>>;
        try {
          part = await reader.read();
        } catch (error) {
          if (!cancelled) onFailure(error);
          throw new Error('assistant stream failed');
        }
        if (cancelled) return;
        if (part.done) controller.close();
        else controller.enqueue(part.value);
      },
      async cancel(reason) {
        cancelled = true;
        // Rejects with the raw error if the source had already failed; nobody is left to be told.
        await reader.cancel(reason).catch(() => undefined);
      },
    },
    // Read ahead of the client no more than the SDK's own body does.
    { highWaterMark: 0 },
  );
  return new Response(body, response);
}
