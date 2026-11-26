-- 0031 (BUG-16): Composite & FK indexes across hot query tables.
-- Idempotent (IF NOT EXISTS) per DB-005 hand-written migration rules.
-- Mirrors packages/server/src/db/schema.ts index definitions.

CREATE INDEX IF NOT EXISTS "runs_status_updated_idx" ON "runs" USING btree ("status", "updated_at");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "runs_workspace_idx" ON "runs" USING btree ("workspace_id");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "runs_parent_run_idx" ON "runs" USING btree ("parent_run_id");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "runs_agent_idx" ON "runs" USING btree ("agent_id");--> statement-breakpoint

CREATE INDEX IF NOT EXISTS "approval_requests_status_expires_idx" ON "approval_requests" USING btree ("status", "expires_at");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "approval_requests_tool_scope_status_req_idx" ON "approval_requests" USING btree ("tool_name", "scope", "status", "requested_by");--> statement-breakpoint

CREATE INDEX IF NOT EXISTS "artifacts_workspace_created_idx" ON "artifacts" USING btree ("workspace_id", "created_at");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "artifacts_run_created_idx" ON "artifacts" USING btree ("run_id", "created_at");--> statement-breakpoint

CREATE INDEX IF NOT EXISTS "token_usage_log_channel_idx" ON "token_usage_log" USING btree ("channel_id");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "token_usage_log_agent_idx" ON "token_usage_log" USING btree ("agent_id");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "token_usage_log_model_module_idx" ON "token_usage_log" USING btree ("model_module_id");--> statement-breakpoint

CREATE INDEX IF NOT EXISTS "agent_memory_notes_lifecycle_suppress_idx" ON "agent_memory_notes" USING btree ("lifecycle_status", "suppress_until");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "agent_memory_notes_channel_idx" ON "agent_memory_notes" USING btree ("channel_id");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "agent_memory_notes_agent_lifecycle_importance_idx" ON "agent_memory_notes" USING btree ("agent_id", "lifecycle_status", "importance_score");--> statement-breakpoint

CREATE INDEX IF NOT EXISTS "memory_update_log_note_idx" ON "memory_update_log" USING btree ("note_id");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "memory_update_log_agent_idx" ON "memory_update_log" USING btree ("agent_id");--> statement-breakpoint

CREATE INDEX IF NOT EXISTS "agents_workspace_archived_idx" ON "agents" USING btree ("workspace_id", "archived_at");--> statement-breakpoint

CREATE INDEX IF NOT EXISTS "threads_channel_status_activity_idx" ON "threads" USING btree ("channel_id", "status", "last_activity_at");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "threads_status_expires_idx" ON "threads" USING btree ("status", "expires_at");--> statement-breakpoint

CREATE INDEX IF NOT EXISTS "runtime_states_status_heartbeat_idx" ON "runtime_states" USING btree ("status", "last_heartbeat");
