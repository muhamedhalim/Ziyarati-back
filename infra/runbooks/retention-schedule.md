# Retention schedule (audit F-37 / task R2-9)

**Status 2026-11-11:** proposed durations are in `environments/production/terraform.tfvars` (`app_environment`).
**Not applied. Nothing is deleted by setting them:** the weekly worker sweep only reports (dry run) until
`RETENTION_SWEEP_APPLY=true`, which is a separate, later decision.

| Setting | Proposed | Records covered | Notes |
|---|---|---|---|
| `RETENTION_EMAIL_LOGS_DAYS` | 365 | `email_logs` rows are deleted | recipient address, subject and template variables |
| `RETENTION_WHATSAPP_WEBHOOKS_DAYS` | 90 | `whatsapp_webhooks` rows are deleted, only those already processed | raw inbound payloads kept for replay/debugging; unprocessed events are never touched |
| `RETENTION_SCHEDULED_NOTIFICATION_VARIABLES_DAYS` | 90 | `scheduled_notifications.variables` is scrubbed (row stays) | finished reminders only |
| `RETENTION_AI_TRANSCRIPTS_DAYS` | 365 | `ai_messages` rows are deleted | counsel to confirm; the conversation row and patient-facing history are untouched |

Not covered here, on purpose: clinical records, invoices and payments (statutory periods decided by counsel),
audit logs. How long those may or must be kept is a legal input and is not guessed.

## Steps
1. Counsel confirms or changes the four durations (edit the tfvars block; keep the comment).
2. Production Terraform apply (administrator) so the worker receives the variables. No data changes.
3. Wait for the weekly sweep, or run once as a one-off task with the API definition:
   `node dist/src/retention-run.js` (dry run) and read the counts.
4. Only after the dry-run counts look right: set `RETENTION_SWEEP_APPLY = "true"`, apply, and watch the next
   sweep. Rollback: remove the line (deleted rows are gone; backups cover 35 days).
