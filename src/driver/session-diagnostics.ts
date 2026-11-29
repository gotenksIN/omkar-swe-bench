import { ClientError } from "@opencode/client";
import type {
  OpenCodeEvent,
  SessionMessageInfo,
  SessionStructuredError,
} from "@opencode/client";
import { Data } from "effect";

import { isFiniteNumber } from "../util/json.ts";

const ReadinessTimeoutErrorBase = Data.TaggedError("ReadinessTimeoutError");
const WallClockTimeoutErrorBase = Data.TaggedError("WallClockTimeoutError");

export type ReadinessTimeoutError = InstanceType<
  typeof ReadinessTimeoutErrorBase<{ readonly message: string }>
>;

export const readinessTimeoutError = (message: string): ReadinessTimeoutError =>
  new ReadinessTimeoutErrorBase<{ readonly message: string }>({ message });

export const isReadinessTimeoutError = (
  cause: unknown
): cause is ReadinessTimeoutError => cause instanceof ReadinessTimeoutErrorBase;

export const wallClockTimeoutError = (message: string) =>
  new WallClockTimeoutErrorBase<{ readonly message: string }>({ message });

export interface ErrorDiagnostic {
  readonly retryable: boolean;
  readonly status: number | null;
  readonly errorType: string;
  readonly message: string;
  readonly retryAfterMs: number | null;
}

const terminalErrors = new Set([
  "ModelNotFoundError",
  "UnsupportedModelError",
  "AgentNotFoundError",
  "ConfigInvalidError",
  "SchemaError",
  "SchemaValidationError",
  "ValidationError",
  "ParseError",
  "MalformedResponse",
  "UnsupportedContentType",
  "SseEventTooLarge",
  "ExternalFormError",
  "WallClockTimeoutError",
  "AbortError",
  "InvalidCursorError",
  "InvalidRequestError",
  "UnauthorizedError",
  "ForbiddenError",
  "SandboxLaunchError",
]);

const transientErrors = new Set([
  "Transport",
  "PrematureSseDisconnectError",
  "UnexpectedServerExitError",
  "ReadinessTimeoutError",
  "ServerStartupError",
  "OverloadedError",
  "RateLimitError",
  "ECONNRESET",
  "ECONNREFUSED",
  "ETIMEDOUT",
  "EPIPE",
  "UND_ERR_SOCKET",
  "fetch failed",
]);

// The client preserves the declared error tag, but not its HTTP status.
const declaredStatuses = new Map([
  ["InvalidCursorError", 400],
  ["InvalidRequestError", 400],
  ["UnauthorizedError", 401],
  ["ForbiddenError", 403],
  ["InternalServerError", 500],
  ["UnknownError", 500],
  ["ServiceUnavailableError", 503],
]);

export const transientReadinessErrors = new Set([
  "LocationNotFoundError",
  "ServiceUnavailableError",
]);

export const settledReplyErrors = new Set([
  "PermissionNotFoundError",
  "FormNotFoundError",
  "FormAlreadySettledError",
]);

export const isRetryableApiFailure = ({
  status,
  errorType,
  message,
}: Omit<ErrorDiagnostic, "retryable" | "retryAfterMs">): boolean => {
  if (
    terminalErrors.has(errorType) ||
    (status !== null && [400, 401, 403, 404, 422].includes(status))
  ) {
    return false;
  }

  return (
    (status !== null &&
      ([408, 429, 500, 502, 503, 504].includes(status) ||
        (status >= 520 && status <= 529))) ||
    transientErrors.has(errorType) ||
    /\b(?:ECONNRESET|ECONNREFUSED|ETIMEDOUT|EPIPE|UND_ERR_SOCKET|fetch failed)\b/u.test(
      message
    )
  );
};

export const diagnostic = ({
  type: errorType,
  message,
  status,
  retryAfterMs,
}: SessionStructuredError): ErrorDiagnostic => {
  const fields = { errorType, message, status: status ?? null };

  return {
    ...fields,
    retryAfterMs: retryAfterMs ?? null,
    retryable: isRetryableApiFailure(fields),
  };
};

const hasStatus = (value: unknown): value is { status: number } => {
  const boxed = new Object(value);

  return value === boxed && "status" in boxed && Number.isFinite(boxed.status);
};

export const errorDiagnostic = (cause: unknown): ErrorDiagnostic => {
  if (!(cause instanceof Error)) {
    return diagnostic({ type: "Error", message: String(cause) });
  }

  const details: SessionStructuredError = {
    type: cause instanceof ClientError ? cause.reason : cause.name,
    message: cause.message,
  };

  if (hasStatus(cause)) {
    details.status = cause.status;
  } else if (
    cause instanceof ClientError &&
    cause.reason === "UnexpectedStatus" &&
    hasStatus(cause.cause)
  ) {
    details.status = cause.cause.status;
  } else {
    const status = declaredStatuses.get(cause.name);

    if (status !== undefined) {
      details.status = status;
    }
  }

  if ("retryAfterMs" in cause && isFiniteNumber(cause.retryAfterMs)) {
    details.retryAfterMs = cause.retryAfterMs;
  }

  if ("code" in cause && transientErrors.has(String(cause.code))) {
    details.type = String(cause.code);
  }

  return diagnostic(details);
};

export type OwnedEvent = Extract<
  OpenCodeEvent,
  {
    type:
      | "session.text.started"
      | "session.retry.scheduled"
      | "permission.asked"
      | "form.created";
  }
>;

export const permissionRejectReason = (
  rejectExternal: boolean,
  rejectReviewerShell: boolean,
  allowWorktreeDiff: boolean
): string => {
  if (rejectExternal) {
    return "Access outside the trial repository is disabled in benchmark runs.";
  }

  if (rejectReviewerShell) {
    return allowWorktreeDiff
      ? "Run one foreground git diff --no-ext-diff --no-textconv [<rev>..<rev> | <rev>] or git log --no-ext-diff --no-textconv command per shell call."
      : "Run one foreground git diff --no-ext-diff --no-textconv <rev>..<rev> or git log --no-ext-diff --no-textconv command per shell call.";
  }

  return "Write and execution actions are disabled for read-only reviews.";
};

export const pickChildFailure = (
  owned: ReadonlySet<string>,
  rootSessionId: string | null,
  childExecutionFailures: ReadonlyMap<string, ErrorDiagnostic>
): ErrorDiagnostic | null => {
  let fallback: ErrorDiagnostic | null = null;

  for (const id of owned) {
    if (id === rootSessionId) {
      continue;
    }

    const childError = childExecutionFailures.get(id);

    if (childError === undefined) {
      continue;
    }

    if (childError.retryable) {
      return childError;
    }

    fallback ??= childError;
  }

  return fallback;
};

export const pickAssistantFailure = (
  rootMessages: readonly SessionMessageInfo[],
  childMessagesBySessionId: ReadonlyMap<string, SessionMessageInfo[]>
): ErrorDiagnostic | null => {
  let fallback: ErrorDiagnostic | null = null;

  for (const messages of [rootMessages, ...childMessagesBySessionId.values()]) {
    const lastAssistant = messages.findLast(
      (message) => message.type === "assistant"
    );

    if (
      lastAssistant?.type === "assistant" &&
      lastAssistant.finish === "error" &&
      lastAssistant.error !== undefined
    ) {
      const candidate = diagnostic(lastAssistant.error);

      if (candidate.retryable) {
        return candidate;
      }

      fallback ??= candidate;
    }
  }

  return fallback;
};

export const resolveSessionExitCode = (
  timedOut: boolean,
  interrupted: boolean,
  failure: ErrorDiagnostic | null
): number => {
  if (timedOut) {
    return 124;
  }

  if (interrupted) {
    return 130;
  }

  return failure === null ? 0 : 1;
};

export const isOwnedEvent = (event: OpenCodeEvent): event is OwnedEvent =>
  event.type === "session.text.started" ||
  event.type === "session.retry.scheduled" ||
  event.type === "permission.asked" ||
  event.type === "form.created";

export const isLifecycleEvent = (
  event: OpenCodeEvent
): event is Extract<
  OpenCodeEvent,
  {
    type:
      | "session.execution.started"
      | "session.execution.succeeded"
      | "session.execution.failed"
      | "session.idle"
      | "session.status";
  }
> =>
  event.type === "session.execution.started" ||
  event.type === "session.execution.succeeded" ||
  event.type === "session.execution.failed" ||
  event.type === "session.idle" ||
  event.type === "session.status";
