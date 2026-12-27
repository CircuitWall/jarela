# ADR-0155: Proactive check-ins — one-off scheduled tasks with resilient retries

Status: **Proposed**

Date: 2026-12-27

Related: [ADR-0032](./0032-script-backed-scheduled-tasks.md) (scheduled-task
reactions), [ADR-0044](./0044-per-channel-warm-summary-and-attributed-context.md)
(per-channel history scoping), [ADR-0135](./0135-agent-dreaming.md) (idle
background work), [ADR-0154](./0154-pwa-install-and-web-push.md) (Web Push
notifications), [ADR-0117](./0117-bounded-database-migrations.md) (versioned
migrations), [ADR-0004](./0004-bridges-and-whatsapp-baileys.md) (bridge scope;
per-route quiet hours deferred).

## Context

Jarela agents already act on a clock: `schedule_task` and `schedule_wakeup`
create `scheduled_tasks` rows (`once` or `cron`), the scheduler tick dispatches
due rows through trigger handlers, and `runTriggerAgent` runs an agent turn
with `queue_source: "trigger"`, `category: "scheduled_task"`, and the one-shot
context profile (no foreground history). Completion posts a `task_completed`
notification, and `markTaskRan` deletes a `once` row right after it fires.

A personal assistant also needs to check back in on unfinished work without
the user asking. Two gaps exist:

- **Nothing notices unfinished work on its own.** Agents can already call
  `schedule_task` / `schedule_wakeup` during a chat turn, but an idle
  conversation that ends with something left open never produces a follow-up.
  Dreaming already wakes on idle threads and compacts their context, but it
  never reflects on unfinished business.
- **Scheduled runs are fragile.** A firing that fails because the LLM or
  network was unavailable (or the run was aborted by shutdown / the queue) is
  forgotten: a `once` task is deleted anyway, and a cron task advances to the
  next slot, losing the failed occurrence. A cron occurrence that comes due
  while the computer was offline is queued with an `expiresAt` computed from
  the original `next_run_at`; if the app was down past the following slot it
  is immediately dropped as queue-expired instead of running.
- **Quiet hours are per-feature.** Web Push and page OS notifications fire at
  any hour and each feature owns its own settings.

The product gap is a **check-in**: a one-off scheduled task that an agent
schedules — explicitly from chat, or automatically when a light dream notices
unfinished work — and that is delivered through the existing scheduled-task
path, with the scheduled-task runner made resilient enough that an offline
computer or an unavailable LLM retries instead of losing the run.

## Decision

### 1. A check-in is an ordinary one-off scheduled task

No new subsystem: no `checkins` table, store, tools, routes, UI section,
notification event, sweep state, or settings key. A check-in is a
`scheduled_tasks` row with `kind = 'once'`, created through the existing
`createScheduledTask` (or the existing `schedule_task` / `schedule_wakeup`
tools during a chat turn).

- One-off rows are deleted after a terminal run by the existing one-off
  semantics in `markTaskRan`; a retryable failure keeps the row (section 3),
  so a pending follow-up survives outages and is retried.
- The row is visible, editable, cancellable, and manually runnable in the
  existing Automations panel and through `list_scheduled_tasks` /
  `cancel_scheduled_task`.
- Delivery is the existing scheduled-task firing: an agent turn in the
  agent's thread with `category: "scheduled_task"`, the one-shot context
  profile, and the `task_completed` event/notification. Check-ins are not a
  new chat category or notification type.

### 2. Dreaming proposes follow-ups for idle conversations

The light dream already runs per agent when its latest thread is idle
(`light_idle_minutes`, default 180), after enough foreground user turns
(`light_min_user_turns`, default 2), once per idle-window, under the
`light_max_per_day` / `light_daily_token_budget` budgets, and compacts the
thread into warm context. After the warm summary commits, the light dream runs
one extra bounded model step:

- Input: a bounded excerpt of recent foreground messages (at most 30 messages
  and 12 000 characters, each with its timestamp), the current time (ISO plus
  host local time and offset), the universal quiet hours, and a compact hint
  of the local hours the user was recently active in (derived from recent
  foreground message timestamps). Output: strict JSON, either
  `{"follow_up": false}` or
  `{"follow_up": true, "reason": "...", "prompt": "...", "when_iso": "..."}`.
- **The agent chooses the time.** There is no fixed daily slot (not "9am every
  day", not a fixed delay): the proposal prompt asks the model to pick a
  sensible absolute local time from the conversation and the current time —
  for example the next morning for a late-night thread, after a deadline
  mentioned in the chat, or inside hours the user has recently been active —
  and to avoid quiet hours and the middle of the night. `when_iso` is an
  ISO 8601 timestamp with an explicit offset.
- Code validates and bounds the response (schema, non-empty bounded `reason` /
  `prompt`, parseable `when_iso` at least 15 minutes and at most 30 days
  ahead). Only `follow_up: true` creates anything. If the chosen time falls
  inside enabled universal quiet hours it is shifted to `nextQuietHoursEnd`;
  if that shift passes the 30-day horizon the proposal is skipped.
- If the agent already has a pending one-off task whose description starts
  with `Follow-up:`, the proposal is skipped so follow-ups do not stack.
- On success the step calls `createScheduledTask`: `agent_id` of the dreaming
  agent, `kind: "once"`, `schedule` = the validated (and quiet-hours-shifted)
  fire time ISO, `description` = `Follow-up: <reason>` (bounded), `prompt` =
  the validated prompt, `silent: false`, `reaction_kind: "agent_prompt"`.
- **The prompt must be self-contained.** Scheduled-task firings use the
  one-shot context profile (no hot/warm history), so the proposal prompt
  carries the needed context and says what follow-up message to write. A
  visible (`silent: false`) task keeps the existing `task_completed`
  notification on delivery.
- The step's estimated input/output tokens count against the light-dream
  daily budget and are recorded in the dream run (`stats.follow_up` and the
  run's estimated token totals). A provider error, empty response, or invalid
  JSON is recorded as a follow-up skip reason and never fails the dream; there
  is no retry of the proposal itself — the next idle window can propose again.
- No new settings or scheduler entry: `agent_dreaming` `enabled`, per-agent
  dreaming opt-out, the idle threshold, minimum turns, daily run cap, and
  token budget are the controls. Follow-up frequency is bounded by the
  existing once-per-idle-window rule, the pending-follow-up check, and the
  light-dream limits.

Limits accepted for this slice: light dream only looks at each agent's most
recent thread; threads with fewer than `light_min_user_turns` foreground user
turns produce no dream and therefore no proposal; and with the default idle
threshold the earliest proposal is three hours after the last message.
Existing dreaming settings tune all three.

### 3. Scheduled tasks retry missed and failed runs

Migration `3.18.0-scheduled-task-retry` adds
`attempt_count INTEGER NOT NULL DEFAULT 0` to `scheduled_tasks` (consecutive
failed attempts of the current occurrence). No other schema changes.

- **Offline / missed occurrences.** `getDueTasks` is `enabled = 1 AND
  next_run_at <= now`, so a task whose slot passed while the app was not
  running already fires on the first scheduler tick after it starts (once and
  cron alike; multiple missed cron slots collapse to one catch-up run). Fix
  the cron firing's `expiresAt` to the next cron slot **after now** rather
  than after the stored `next_run_at`, so a late catch-up firing gets a full
  interval to start instead of being dropped immediately as queue-expired.
  A follow-up whose chosen time falls while the computer is off therefore
  runs on the next start instead of being lost.
- **Failed attempts.** `scheduledTaskHandler.markFired` classifies the
  outcome:
  - **Terminal** — `done`, `skipped`, or `cancelled` with
    `cancelActor: "user"`: today's behaviour (delete a `once` row; advance a
    cron row to its next slot), reset `attempt_count` to 0, clear
    `last_error` on success.
  - **Retryable** — `error` (provider/LLM unavailable, queue full, timeouts,
    missing agent/script), `expired` (queue-expired), or `cancelled` by the
    system (shutdown, watchdog, screen lock): keep the row, increment
    `attempt_count`, record `last_error`, update `last_run_at`, and set
    `next_run_at = now + min(60 min, 1 min × 2^(attempt-1))`
    (1 m, 2 m, 4 m, 8 m, 16 m, 32 m, then hourly). A `once` row is not
    deleted and a cron row does not advance past the failed occurrence.
  - **Exhaustion** — a `once` row whose next retry would fall more than 24 h
    after its scheduled time becomes `enabled = 0` with `last_error` kept
    (visible for Run now, edit, or delete). A cron occurrence stops retrying
    when the next regular slot arrives: `next_run_at` moves to that slot,
    `attempt_count` resets, and `last_error` is kept until a run succeeds.
  - **Manual Run now** — a failed run-now records `last_error` and
    `last_run_at` but leaves the schedule, `enabled`, and `attempt_count`
    untouched, so an interactive failure never pulls a future task forward or
    opens a retry loop; a successful run-now keeps the terminal behaviour.
  - The `task_completed` notification is published for terminal outcomes and
    on the first failed attempt and exhaustion; intermediate retries update
    only the row (`last_error`) so an outage does not spam notifications.
- **Visibility.** The scheduled-task API response and the Automations task
  card gain `attempt_count` and show a retrying / last-error line when set.

### 4. Quiet hours are an app-wide contact preference

Quiet hours are not a check-in setting. They are one application-level
preference that every feature respects when it reaches the user:

- **Storage and helpers.** `app-settings` key `notification_settings` holds
  `{ "quiet_hours": { "enabled": true, "start": "22:00", "end": "08:00" } }`
  in host local time, wrapping midnight. Browser-safe schema, defaults, and
  pure helpers (`isQuietHours`, `nextQuietHoursEnd`) live in
  `api/notification-settings.ts`; `getNotificationSettings` and
  `setNotificationSettings` in `lib/stores/app-settings.ts` normalize stored
  values like the other settings stores.
- **Enforced at shared boundaries, not per feature.** The Web Push sender
  (`lib/notifications/push.ts`) skips every pushable event while quiet hours
  are active, so `run_completed`, `task_completed`, `bridge_message_received`,
  and any future event inherit the gate without per-event code. The page
  notification hook (`hooks/useEventNotifications.ts`) still refreshes threads
  and raises in-app toasts, but suppresses OS notifications while quiet.
  Follow-up fire times are shifted out of quiet hours at creation (section 2).
- **Contact, not computation.** Scheduled tasks still fire on time, agent runs
  still complete, and dreaming still runs; only alerts wait. A push skipped
  during quiet hours is not queued — the event stays in the thread and in the
  in-app replay ring.
- **One place to edit.** A new Settings **Notifications** panel
  (`NotificationSettingsPanel`, backed by `GET`/`PATCH
  /api/v1/notifications/settings`) owns the quiet-hours controls.

### 5. Settings, API, and UI

Universal notification settings live in `app-settings` under
`notification_settings`, validated by the shared zod schema in
`api/notification-settings.ts`:

```json
{
  "quiet_hours": {
    "enabled": true,
    "start": "22:00",
    "end": "08:00"
  }
}
```

`GET`/`PATCH /api/v1/notifications/settings` (UI-internal; no `@public`
marker; listed under out-of-scope in `docs/api.md`) reads and updates it; PATCH
is a strict partial and 400s on unknown or invalid fields. There are no new
check-in routes or settings.

The Automations panel keeps its existing scheduled-task cards; the task card
shows the retry state (`attempt_count`, `last_error`) alongside the schedule
and silent marker. A new Settings **Notifications** panel
(`NotificationSettingsPanel`, normal Settings sub-tab `notifications`) edits
the universal quiet hours with explicit loading/error/save feedback.

### 6. Data model

Migration `3.18.0-scheduled-task-retry` (idempotent, guarded on schema state):

```sql
ALTER TABLE scheduled_tasks ADD COLUMN attempt_count INTEGER NOT NULL DEFAULT 0;
```

No new tables and no new indexes. Fresh databases and 3.0 fixtures converge;
re-running is a no-op.

### 7. Limits and non-goals (first slice)

- No dedicated check-in table, statuses, tools, window/pacing policy, daily
  cap, or minimum gap: a check-in is an ordinary scheduled task. Timing is the
  task's scheduled time (plus universal quiet hours) and the agent/task tools
  remain the only creation UI.
- No follow-up proposal from auto, manual, or refresh compaction — only from
  the light dream. No proposal for threads that do not qualify for a light
  dream (see section 2 limits).
- No bridge/WhatsApp outbound, email, or desktop-pet delivery; no goal
  tracking, recurring check-ins, or message coalescing.
- Quiet hours cover Web Push, page OS notifications, and follow-up scheduling
  only. Bridge outbound messages, email, per-route or per-agent quiet hours,
  per-channel notification toggles, and queuing push alerts suppressed during
  quiet hours are not in this slice; bridge per-route quiet hours remain
  deferred as noted in ADR-0004.
- Nothing runs while the master key is locked: the scheduler skips the tick as
  it does today.

## Consequences

- No new subsystem: check-ins reuse `scheduled_tasks`, the trigger runner, the
  Automations panel, and the existing `task_completed` notification; the only
  schema change is one column on `scheduled_tasks`.
- Unfinished idle conversations get a follow-up when a light dream notices
  them, at the light-dream cadence and cost (charged to the existing dreaming
  budget and recorded in the dream run).
- Failed scheduled runs (LLM unavailable, queue full, shutdown abort, queue
  expiry) are retried with backoff instead of silently deleted; catch-up after
  downtime is not immediately expired. Retries are bounded (24 h for one-off
  tasks, next cron slot for cron) so a permanently broken task stops
  retrying.
- Quiet hours default to on (22:00–08:00), so existing night-time Web Push
  alerts are suppressed until quiet hours end; the event still lands in the
  thread and in-app replay. Scheduled work still runs on time.
- Not verified by automation: real-model follow-up judgment quality and
  whether the proposal prompt picks sensible times and avoids downtime; those
  are prompt-eval / manual checks.
