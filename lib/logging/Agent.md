---
description: "Use when: implementing, fixing, or testing structured diagnostic logging in lib/logging/"
tools: [read, edit, search, execute]
reasoning-effort: high
---

# Logging module guidance

Follow [AGENTS.md](../../AGENTS.md). Scope: `lib/logging/` owns the in-process
console capture ring and the structured diagnostic serializer used for
actionable failure logs. It has no persistence layer; logs are captured from
stdout/stderr through the existing console patch.

## Boundary

- Browser-safe error presentation and fingerprints live in
  [`api/error-presentation.ts`](../../api/error-presentation.ts); this module
  owns server-side diagnostic serialization and logging.
- The console patch in [`sink.ts`](./sink.ts) must remain additive: call the
  original console method first, then redact and store/broadcast the entry. It
  must not change terminal output or throw from logging.
- Never log credentials, raw request/response bodies, headers, cookies, or
  provider payloads. Redaction is best-effort on the ring; callers still own
  keeping secrets out of diagnostic fields.
- Diagnostic helpers accept an `Error`/unknown value and serialize its name,
  message, code, status, stack, and cause chain. Do not serialize an error with
  only `.message` unless there is no Error object.

## Standard patterns

### 1. Structured diagnostic records

Use [`diagnostic.ts`](./diagnostic.ts) (`logDiagnostic` and `serializeError`)
for unexpected failures, upstream failures, and route errors instead of
ad-hoc `console.error("...", error)` calls. A diagnostic record includes:

- `component` and `event` — stable subsystem and event identifiers;
- `code`, `status`, `request_id`, and operation/action identifiers when available;
- safe context fields (for example `panel`, `route`, `agent_id`, `thread_id`,
  `task_id`, `provider`, `model`, retry count);
- a serialized `error` with `name`, `message`, `stack`, and nested `cause`.

Expected validation failures (4xx input errors) stay out of error logs; log
unexpected/internal and upstream failures. Use `warn` for retryable/upstream
degradation and `error` for unexpected failures.

### 2. Preserve stack and cause chains

`serializeError` handles top-level and nested Errors, circular objects, and
non-Error thrown values. `sink.ts`'s argument formatter must also preserve
nested Errors inside context objects instead of letting `JSON.stringify`
drop their fields.

### 3. Request correlation

Read the request ID from the `x-request-id` request header propagated by
[`proxy.ts`](../../proxy.ts) and include it as `request_id` in diagnostic
records. The same ID is returned to clients so UI notifications can link to
the log entry.

### 4. Bounded redacted capture

Keep the ring bounded by `JARELA_LOGS_RING_SIZE` and the log level gate intact.
Redaction runs before storing or broadcasting an entry. Subscriber throws are
isolated so a broken UI subscriber cannot break logging.

## Anti-patterns

- **Logging only `errorMessage(err)`** — drops stack and cause; pass the error
  object to `serializeError` or `logDiagnostic`.
- **Raw request bodies or provider payloads in logs** — may contain secrets or
  private user content; log identifiers and sanitized errors only.
- **Logging inside a catch that returns a 4xx validation response** — expected
  user input failures are not server errors.
- **Writing structured entries directly to the sink without console output** —
  breaks terminal/stdout parity and the existing console patch contract.
- **Throwing from a logger or subscriber** — logging must never fail the
  request path.

## File map

| File | Responsibility |
| --- | --- |
| [`sink.ts`](./sink.ts) | In-process console patch, bounded ring, redaction, SSE subscribers |
| [`diagnostic.ts`](./diagnostic.ts) | Structured diagnostic record builder and `logDiagnostic` |
| [`sink.test.ts`](./sink.test.ts) | Capture, redaction, ring/subscriber, idempotence tests |
| [`diagnostic.test.ts`](./diagnostic.test.ts) | Error/cause serialization, field bounding, redaction tests |

## Validation

- `npx vitest run lib/logging/sink.test.ts lib/logging/diagnostic.test.ts --pool=vmForks`
- `npx tsc --noEmit`
- `npm run lint`

## Review checks

- [ ] Root workflow followed: tier classified from every module touched, chief-of-staff workflow used when two or more modules change, and each `npm run check:impact` follow-up done or recorded (see Module review and feature contracts in AGENTS.md).
- [ ] Logging remains additive and preserves stdout/stderr output.
- [ ] Diagnostic records include error name/message/stack/cause and safe context fields.
- [ ] Request IDs are included when available and never derive from unsanitized input.
- [ ] No secrets, raw bodies, headers, or credentials are logged.
- [ ] Ring bounds, redaction, and subscriber isolation remain tested.
