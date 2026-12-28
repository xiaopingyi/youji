CREATE TABLE access_nodes (
	id VARCHAR(36) NOT NULL, 
	name VARCHAR(100) NOT NULL, 
	kind VARCHAR(16) NOT NULL, 
	group_name VARCHAR(100), 
	description VARCHAR(500), 
	config_alias VARCHAR(64), 
	address VARCHAR(255), 
	ssh_user VARCHAR(64), 
	ssh_port INTEGER NOT NULL, 
	identity_file VARCHAR(500), 
	auth_method VARCHAR(16) NOT NULL, 
	password_ciphertext TEXT, 
	otp_credential_id VARCHAR(36), 
	flow JSON NOT NULL, 
	enabled BOOLEAN NOT NULL, 
	created_at DATETIME DEFAULT CURRENT_TIMESTAMP NOT NULL, 
	updated_at DATETIME DEFAULT CURRENT_TIMESTAMP NOT NULL, 
	PRIMARY KEY (id), 
	CONSTRAINT uq_access_nodes_name UNIQUE (name)
);

CREATE TABLE agent_endpoints (
	id VARCHAR(36) NOT NULL, 
	workspace_id VARCHAR(36) NOT NULL, 
	name VARCHAR(120) NOT NULL, 
	server_alias VARCHAR(64) NOT NULL, 
	status VARCHAR(16) NOT NULL, 
	token_hash VARCHAR(64), 
	token_prefix VARCHAR(16), 
	token_expires_at DATETIME, 
	enrollment_hash VARCHAR(64), 
	enrollment_prefix VARCHAR(16), 
	enrollment_expires_at DATETIME, 
	enrolled_at DATETIME, 
	hostname VARCHAR(255), 
	agent_version VARCHAR(64), 
	capabilities JSON NOT NULL, 
	last_seen_at DATETIME, 
	created_at DATETIME DEFAULT CURRENT_TIMESTAMP NOT NULL, 
	updated_at DATETIME DEFAULT CURRENT_TIMESTAMP NOT NULL, 
	PRIMARY KEY (id)
);

CREATE INDEX ix_agent_endpoints_alias ON agent_endpoints (server_alias);

CREATE INDEX ix_agent_endpoints_enrollment ON agent_endpoints (enrollment_hash);

CREATE INDEX ix_agent_endpoints_token ON agent_endpoints (token_hash);

CREATE INDEX ix_agent_endpoints_workspace ON agent_endpoints (workspace_id);

CREATE TABLE agents (
	id VARCHAR(36) NOT NULL, 
	name VARCHAR(200) NOT NULL, 
	description VARCHAR(500), 
	draft_config JSON NOT NULL, 
	published_version_id VARCHAR(36), 
	created_at DATETIME DEFAULT CURRENT_TIMESTAMP NOT NULL, 
	updated_at DATETIME DEFAULT CURRENT_TIMESTAMP NOT NULL, 
	PRIMARY KEY (id)
);

CREATE TABLE alert_escalation_rules (
	id VARCHAR(36) NOT NULL, 
	name VARCHAR(100) NOT NULL, 
	workspace_id VARCHAR(36), 
	after_minutes INTEGER NOT NULL, 
	channel_ids JSON NOT NULL, 
	enabled BOOLEAN NOT NULL, 
	created_at DATETIME DEFAULT CURRENT_TIMESTAMP NOT NULL, 
	updated_at DATETIME DEFAULT CURRENT_TIMESTAMP NOT NULL, 
	PRIMARY KEY (id)
);

CREATE INDEX ix_alert_escalation_scope ON alert_escalation_rules (workspace_id);

CREATE TABLE alert_instances (
	id VARCHAR(36) NOT NULL, 
	workspace_id VARCHAR(36) NOT NULL, 
	server_id VARCHAR(64) NOT NULL, 
	rule_id VARCHAR(36) NOT NULL, 
	fingerprint VARCHAR(128) NOT NULL, 
	metric VARCHAR(64) NOT NULL, 
	dimensions JSON NOT NULL, 
	severity VARCHAR(16) NOT NULL, 
	condition_state VARCHAR(16) NOT NULL, 
	workflow_state VARCHAR(16) NOT NULL, 
	value FLOAT, 
	threshold FLOAT NOT NULL, 
	first_fired_at DATETIME, 
	last_fired_at DATETIME, 
	last_value_at DATETIME, 
	recovered_at DATETIME, 
	last_notified_at DATETIME, 
	notification_count INTEGER NOT NULL, 
	diagnostic_run_id VARCHAR(36), 
	last_diagnosed_at DATETIME, 
	escalation_level INTEGER NOT NULL, 
	last_escalated_at DATETIME, 
	created_at DATETIME DEFAULT CURRENT_TIMESTAMP NOT NULL, 
	updated_at DATETIME DEFAULT CURRENT_TIMESTAMP NOT NULL, 
	PRIMARY KEY (id), 
	CONSTRAINT uq_alert_instances_fingerprint UNIQUE (workspace_id, fingerprint)
);

CREATE INDEX ix_alert_instances_server ON alert_instances (workspace_id, server_id, condition_state);

CREATE TABLE alert_rules (
	id VARCHAR(36) NOT NULL, 
	workspace_id VARCHAR(36), 
	server_id VARCHAR(64), 
	path_glob VARCHAR(500), 
	name VARCHAR(100) NOT NULL, 
	metric VARCHAR(64) NOT NULL, 
	comparator VARCHAR(8) NOT NULL, 
	threshold FLOAT NOT NULL, 
	recovery_threshold FLOAT, 
	consecutive INTEGER NOT NULL, 
	severity VARCHAR(16) NOT NULL, 
	enabled BOOLEAN NOT NULL, 
	builtin BOOLEAN NOT NULL, 
	created_at DATETIME DEFAULT CURRENT_TIMESTAMP NOT NULL, 
	updated_at DATETIME DEFAULT CURRENT_TIMESTAMP NOT NULL, 
	PRIMARY KEY (id)
);

CREATE INDEX ix_alert_rules_metric ON alert_rules (metric, enabled);

CREATE TABLE app_settings (
	id VARCHAR(36) NOT NULL, 
	default_max_iterations INTEGER NOT NULL, 
	default_knowledge_scope VARCHAR(16) NOT NULL, 
	default_system_prompt TEXT, 
	approval_ttl_minutes INTEGER NOT NULL, 
	context_max_tokens INTEGER NOT NULL, 
	context_ref_retention_days INTEGER NOT NULL, 
	run_max_total_tokens INTEGER NOT NULL, 
	run_max_active_seconds INTEGER NOT NULL, 
	run_max_tool_calls INTEGER NOT NULL, 
	run_max_cost_usd FLOAT NOT NULL, 
	embedding_enabled BOOLEAN NOT NULL, 
	embedding_base_url VARCHAR(500), 
	embedding_model VARCHAR(200), 
	ops_monitoring_enabled BOOLEAN NOT NULL, 
	default_permission_mode VARCHAR(16) NOT NULL DEFAULT 'auto', 
	proxy_mode VARCHAR(16) NOT NULL DEFAULT 'direct', 
	proxy_url VARCHAR(500), 
	proxy_username VARCHAR(200), 
	proxy_no_proxy TEXT, 
	updated_at DATETIME DEFAULT CURRENT_TIMESTAMP NOT NULL, 
	PRIMARY KEY (id)
);

CREATE TABLE app_state (
	"key" VARCHAR(64) NOT NULL, 
	value_json JSON NOT NULL, 
	updated_at DATETIME DEFAULT CURRENT_TIMESTAMP NOT NULL, 
	PRIMARY KEY ("key")
);

CREATE TABLE audit_logs (
	id VARCHAR(36) NOT NULL, 
	occurred_at DATETIME DEFAULT CURRENT_TIMESTAMP NOT NULL, 
	recorded_at DATETIME DEFAULT CURRENT_TIMESTAMP NOT NULL, 
	actor_type VARCHAR(16) NOT NULL, 
	actor_id VARCHAR(128) NOT NULL, 
	device_id VARCHAR(128) NOT NULL, 
	category VARCHAR(24) NOT NULL, 
	action VARCHAR(64) NOT NULL, 
	outcome VARCHAR(24) NOT NULL, 
	severity VARCHAR(16) NOT NULL, 
	session_id VARCHAR(36), 
	run_id VARCHAR(36), 
	resource_type VARCHAR(32), 
	resource_id VARCHAR(128), 
	request_id VARCHAR(36), 
	source VARCHAR(16) NOT NULL, 
	summary TEXT NOT NULL, 
	changes_json JSON NOT NULL, 
	metadata_json JSON NOT NULL, 
	error_code VARCHAR(64), 
	PRIMARY KEY (id)
);

CREATE INDEX ix_audit_logs_action ON audit_logs (action);

CREATE INDEX ix_audit_logs_actor_id ON audit_logs (actor_id);

CREATE INDEX ix_audit_logs_actor_recorded ON audit_logs (actor_id, recorded_at);

CREATE INDEX ix_audit_logs_category ON audit_logs (category);

CREATE INDEX ix_audit_logs_category_recorded ON audit_logs (category, recorded_at);

CREATE INDEX ix_audit_logs_device_id ON audit_logs (device_id);

CREATE INDEX ix_audit_logs_outcome ON audit_logs (outcome);

CREATE INDEX ix_audit_logs_recorded_id ON audit_logs (recorded_at, id);

CREATE INDEX ix_audit_logs_resource ON audit_logs (resource_type, resource_id);

CREATE INDEX ix_audit_logs_resource_id ON audit_logs (resource_id);

CREATE INDEX ix_audit_logs_resource_type ON audit_logs (resource_type);

CREATE INDEX ix_audit_logs_run_id ON audit_logs (run_id);

CREATE INDEX ix_audit_logs_session_id ON audit_logs (session_id);

CREATE TABLE auto_remediation_policies (
	id VARCHAR(36) NOT NULL, 
	workspace_id VARCHAR(36) NOT NULL, 
	name VARCHAR(120) NOT NULL, 
	enabled BOOLEAN NOT NULL, 
	rule_id VARCHAR(36), 
	metric VARCHAR(64), 
	server_id VARCHAR(64), 
	tool_name VARCHAR(64) NOT NULL, 
	arguments JSON NOT NULL, 
	verify_tool_name VARCHAR(64), 
	verify_arguments JSON NOT NULL, 
	rollback_tool_name VARCHAR(64) NOT NULL, 
	rollback_arguments JSON NOT NULL, 
	dry_run BOOLEAN NOT NULL, 
	auto_approve BOOLEAN NOT NULL, 
	max_attempts_per_hour INTEGER NOT NULL, 
	cooldown_minutes INTEGER NOT NULL, 
	allowed_start_hour INTEGER NOT NULL, 
	allowed_end_hour INTEGER NOT NULL, 
	consecutive_failures INTEGER NOT NULL, 
	disabled_reason TEXT, 
	last_triggered_at DATETIME, 
	last_change_id VARCHAR(36), 
	created_at DATETIME DEFAULT CURRENT_TIMESTAMP NOT NULL, 
	updated_at DATETIME DEFAULT CURRENT_TIMESTAMP NOT NULL, 
	PRIMARY KEY (id)
);

CREATE INDEX ix_auto_remediation_rule ON auto_remediation_policies (rule_id);

CREATE INDEX ix_auto_remediation_workspace ON auto_remediation_policies (workspace_id);

CREATE TABLE backup_reservations (
	id VARCHAR(36) NOT NULL, 
	server_id VARCHAR(64) NOT NULL, 
	path VARCHAR(1000) NOT NULL, 
	reserved_bytes INTEGER NOT NULL, 
	owner VARCHAR(64) NOT NULL, 
	expires_at DATETIME NOT NULL, 
	created_at DATETIME DEFAULT CURRENT_TIMESTAMP NOT NULL, 
	PRIMARY KEY (id)
);

CREATE INDEX ix_backup_reservations_server ON backup_reservations (server_id, expires_at);

CREATE TABLE backup_rules (
	id VARCHAR(36) NOT NULL, 
	scope VARCHAR(16) NOT NULL, 
	workspace_id VARCHAR(36), 
	server_id VARCHAR(64), 
	path_glob VARCHAR(500), 
	kind VARCHAR(16) NOT NULL, 
	destination VARCHAR(16) NOT NULL, 
	name_pattern VARCHAR(200) NOT NULL, 
	max_size_bytes INTEGER NOT NULL, 
	retention_versions INTEGER NOT NULL, 
	retention_days INTEGER NOT NULL, 
	priority INTEGER NOT NULL, 
	enabled BOOLEAN NOT NULL, 
	options JSON NOT NULL, 
	created_at DATETIME DEFAULT CURRENT_TIMESTAMP NOT NULL, 
	updated_at DATETIME DEFAULT CURRENT_TIMESTAMP NOT NULL, 
	PRIMARY KEY (id)
);

CREATE INDEX ix_backup_rules_scope ON backup_rules (scope, priority);

CREATE TABLE capability_leases (
	id VARCHAR(36) NOT NULL, 
	session_id VARCHAR(36) NOT NULL, 
	run_id VARCHAR(36), 
	approval_id VARCHAR(36), 
	tool_name VARCHAR(64) NOT NULL, 
	source VARCHAR(32) NOT NULL, 
	host VARCHAR(64), 
	resource VARCHAR(200), 
	scope JSON NOT NULL, 
	label VARCHAR(200) NOT NULL, 
	created_by VARCHAR(64) NOT NULL, 
	created_at DATETIME DEFAULT CURRENT_TIMESTAMP NOT NULL, 
	expires_at DATETIME NOT NULL, 
	revoked_at DATETIME, 
	revoked_by VARCHAR(64), 
	last_used_at DATETIME, 
	use_count INTEGER NOT NULL, 
	PRIMARY KEY (id)
);

CREATE INDEX ix_capability_leases_approval_id ON capability_leases (approval_id);

CREATE INDEX ix_capability_leases_run_id ON capability_leases (run_id);

CREATE INDEX ix_capability_leases_session_id ON capability_leases (session_id);

CREATE TABLE change_records (
	id VARCHAR(36) NOT NULL, 
	workspace_id VARCHAR(36) NOT NULL, 
	title VARCHAR(200) NOT NULL, 
	summary TEXT, 
	source VARCHAR(16) NOT NULL, 
	status VARCHAR(32) NOT NULL, 
	risk_level VARCHAR(16) NOT NULL, 
	impact TEXT, 
	policy_revision INTEGER, 
	correlation_id VARCHAR(64), 
	created_by VARCHAR(64) NOT NULL, 
	error TEXT, 
	started_at DATETIME, 
	finished_at DATETIME, 
	created_at DATETIME DEFAULT CURRENT_TIMESTAMP NOT NULL, 
	updated_at DATETIME DEFAULT CURRENT_TIMESTAMP NOT NULL, 
	PRIMARY KEY (id)
);

CREATE INDEX ix_change_records_workspace ON change_records (workspace_id);

CREATE TABLE check_results (
	id VARCHAR(36) NOT NULL, 
	job_id VARCHAR(36), 
	workspace_id VARCHAR(36) NOT NULL, 
	server_id VARCHAR(64) NOT NULL, 
	rule_id VARCHAR(36) NOT NULL, 
	rule_name VARCHAR(120) NOT NULL, 
	category VARCHAR(32) NOT NULL, 
	severity VARCHAR(16) NOT NULL, 
	status VARCHAR(16) NOT NULL, 
	summary TEXT, 
	details JSON NOT NULL, 
	evidence TEXT, 
	checked_at DATETIME NOT NULL, 
	created_at DATETIME DEFAULT CURRENT_TIMESTAMP NOT NULL, 
	PRIMARY KEY (id)
);

CREATE INDEX ix_check_results_job ON check_results (job_id);

CREATE INDEX ix_check_results_server ON check_results (workspace_id, server_id, checked_at);

CREATE TABLE check_rules (
	id VARCHAR(36) NOT NULL, 
	workspace_id VARCHAR(36), 
	server_id VARCHAR(64), 
	name VARCHAR(120) NOT NULL, 
	category VARCHAR(32) NOT NULL, 
	severity VARCHAR(16) NOT NULL, 
	description TEXT, 
	check_type VARCHAR(64) NOT NULL, 
	params JSON NOT NULL, 
	remediation TEXT, 
	enabled BOOLEAN NOT NULL, 
	builtin BOOLEAN NOT NULL, 
	heavy BOOLEAN NOT NULL, 
	created_at DATETIME DEFAULT CURRENT_TIMESTAMP NOT NULL, 
	updated_at DATETIME DEFAULT CURRENT_TIMESTAMP NOT NULL, 
	PRIMARY KEY (id)
);

CREATE INDEX ix_check_rules_category ON check_rules (category, enabled);

CREATE INDEX ix_check_rules_scope ON check_rules (workspace_id, enabled);

CREATE TABLE command_policy_rules (
	id VARCHAR(36) NOT NULL, 
	name VARCHAR(100) NOT NULL, 
	description TEXT, 
	enabled BOOLEAN NOT NULL, 
	effect VARCHAR(8) NOT NULL, 
	tools JSON, 
	host_scope JSON NOT NULL, 
	matcher JSON NOT NULL, 
	matcher_version INTEGER NOT NULL, 
	group_id VARCHAR(36), 
	group_name VARCHAR(100), 
	reason VARCHAR(300) NOT NULL, 
	version INTEGER NOT NULL, 
	created_by VARCHAR(64) NOT NULL, 
	created_at DATETIME DEFAULT CURRENT_TIMESTAMP NOT NULL, 
	updated_at DATETIME DEFAULT CURRENT_TIMESTAMP NOT NULL, 
	PRIMARY KEY (id)
);

CREATE TABLE config_plan_secrets (
	id VARCHAR(36) NOT NULL, 
	plan_id VARCHAR(36) NOT NULL, 
	secret_key VARCHAR(100) NOT NULL, 
	ciphertext TEXT NOT NULL, 
	created_at DATETIME DEFAULT CURRENT_TIMESTAMP NOT NULL, 
	updated_at DATETIME DEFAULT CURRENT_TIMESTAMP NOT NULL, 
	PRIMARY KEY (id), 
	CONSTRAINT uq_config_plan_secrets_key UNIQUE (plan_id, secret_key)
);

CREATE INDEX ix_config_plan_secrets_plan ON config_plan_secrets (plan_id);

CREATE TABLE config_plans (
	id VARCHAR(36) NOT NULL, 
	title VARCHAR(200) NOT NULL, 
	workspace_id VARCHAR(36), 
	operations JSON NOT NULL, 
	"plan" JSON NOT NULL, 
	plan_hash VARCHAR(64) NOT NULL, 
	status VARCHAR(24) NOT NULL, 
	approval_id VARCHAR(36), 
	result JSON, 
	error TEXT, 
	created_by VARCHAR(64) NOT NULL, 
	created_at DATETIME DEFAULT CURRENT_TIMESTAMP NOT NULL, 
	updated_at DATETIME DEFAULT CURRENT_TIMESTAMP NOT NULL, 
	applied_at DATETIME, 
	PRIMARY KEY (id)
);

CREATE INDEX ix_config_plans_status ON config_plans (status);

CREATE INDEX ix_config_plans_workspace ON config_plans (workspace_id);

CREATE TABLE config_state (
	id VARCHAR(36) NOT NULL, 
	revision INTEGER NOT NULL, 
	source_path VARCHAR(1000) NOT NULL, 
	source_hash VARCHAR(64), 
	applied_at DATETIME, 
	last_error TEXT, 
	PRIMARY KEY (id)
);

CREATE TABLE custom_tools (
	id VARCHAR(36) NOT NULL, 
	name VARCHAR(64) NOT NULL, 
	description VARCHAR(500) NOT NULL, 
	method VARCHAR(8) NOT NULL, 
	url VARCHAR(1000) NOT NULL, 
	input_schema JSON NOT NULL, 
	allowed_hosts JSON NOT NULL, 
	domain VARCHAR(64), 
	tags JSON NOT NULL, 
	read_only BOOLEAN NOT NULL, 
	approval_mode VARCHAR(16) NOT NULL, 
	timeout_seconds INTEGER NOT NULL, 
	enabled BOOLEAN NOT NULL, 
	version VARCHAR(16) NOT NULL, 
	created_at DATETIME DEFAULT CURRENT_TIMESTAMP NOT NULL, 
	updated_at DATETIME DEFAULT CURRENT_TIMESTAMP NOT NULL, 
	PRIMARY KEY (id), 
	CONSTRAINT uq_custom_tools_name UNIQUE (name)
);

CREATE TABLE data_sources (
	id VARCHAR(36) NOT NULL, 
	name VARCHAR(100) NOT NULL, 
	kind VARCHAR(16) NOT NULL, 
	endpoint VARCHAR(500) NOT NULL, 
	port INTEGER, 
	"database" VARCHAR(200), 
	username VARCHAR(200), 
	password_ciphertext TEXT, 
	options JSON NOT NULL, 
	workspace_id VARCHAR(36) NOT NULL, 
	server_id VARCHAR(64), 
	enabled BOOLEAN NOT NULL, 
	read_only BOOLEAN NOT NULL, 
	last_status VARCHAR(16), 
	last_error TEXT, 
	last_checked_at DATETIME, 
	created_at DATETIME DEFAULT CURRENT_TIMESTAMP NOT NULL, 
	updated_at DATETIME DEFAULT CURRENT_TIMESTAMP NOT NULL, 
	PRIMARY KEY (id)
);

CREATE INDEX ix_data_sources_workspace ON data_sources (workspace_id);

CREATE TABLE documents (
	id VARCHAR(36) NOT NULL, 
	title VARCHAR(200) NOT NULL, 
	content TEXT NOT NULL, 
	visibility VARCHAR(16) NOT NULL, 
	workspace_id VARCHAR(36), 
	project_alias VARCHAR(64), 
	chunk_count INTEGER NOT NULL, 
	archived_at DATETIME, 
	created_at DATETIME DEFAULT CURRENT_TIMESTAMP NOT NULL, 
	PRIMARY KEY (id)
);

CREATE INDEX ix_documents_archived_at ON documents (archived_at);

CREATE INDEX ix_documents_project_alias ON documents (project_alias);

CREATE INDEX ix_documents_visibility ON documents (visibility);

CREATE INDEX ix_documents_workspace_id ON documents (workspace_id);

CREATE TABLE eval_runs (
	id VARCHAR(36) NOT NULL, 
	name VARCHAR(200) NOT NULL, 
	variant_a VARCHAR(200) NOT NULL, 
	variant_b VARCHAR(200) NOT NULL, 
	summary JSON NOT NULL, 
	created_at DATETIME DEFAULT CURRENT_TIMESTAMP NOT NULL, 
	finished_at DATETIME, 
	PRIMARY KEY (id)
);

CREATE TABLE extension_contexts (
	owner_table VARCHAR(64) NOT NULL, 
	owner_id VARCHAR(64) NOT NULL, 
	namespace VARCHAR(64) NOT NULL, 
	payload JSON NOT NULL, 
	updated_at DATETIME DEFAULT CURRENT_TIMESTAMP NOT NULL, 
	PRIMARY KEY (owner_table, owner_id, namespace)
);

CREATE TABLE file_backups (
	id VARCHAR(36) NOT NULL, 
	workspace_id VARCHAR(36) NOT NULL, 
	server_id VARCHAR(64) NOT NULL, 
	source_path VARCHAR(1000) NOT NULL, 
	backup_path VARCHAR(1200) NOT NULL, 
	kind VARCHAR(16) NOT NULL, 
	destination VARCHAR(16) NOT NULL, 
	size_bytes INTEGER NOT NULL, 
	sha256 VARCHAR(64) NOT NULL, 
	rule_id VARCHAR(36), 
	version INTEGER NOT NULL, 
	pinned BOOLEAN NOT NULL, 
	status VARCHAR(24) NOT NULL, 
	created_at DATETIME DEFAULT CURRENT_TIMESTAMP NOT NULL, 
	expires_at DATETIME, 
	run_id VARCHAR(36), 
	operation_id VARCHAR(36), 
	PRIMARY KEY (id), 
	CONSTRAINT uq_file_backups_version UNIQUE (server_id, source_path, version)
);

CREATE INDEX ix_file_backups_source ON file_backups (workspace_id, server_id, source_path);

CREATE TABLE file_operations (
	id VARCHAR(36) NOT NULL, 
	workspace_id VARCHAR(36) NOT NULL, 
	server_id VARCHAR(64) NOT NULL, 
	path VARCHAR(1000) NOT NULL, 
	operation VARCHAR(24) NOT NULL, 
	before_hash VARCHAR(64), 
	after_hash VARCHAR(64), 
	backup_id VARCHAR(36), 
	approval_id VARCHAR(36), 
	status VARCHAR(24) NOT NULL, 
	error TEXT, 
	created_at DATETIME DEFAULT CURRENT_TIMESTAMP NOT NULL, 
	finished_at DATETIME, 
	PRIMARY KEY (id)
);

CREATE INDEX ix_file_operations_source ON file_operations (workspace_id, server_id, path);

CREATE TABLE finding_exceptions (
	id VARCHAR(36) NOT NULL, 
	workspace_id VARCHAR(36) NOT NULL, 
	server_id VARCHAR(64) NOT NULL, 
	rule_id VARCHAR(36) NOT NULL, 
	fingerprint VARCHAR(200) NOT NULL, 
	reason TEXT NOT NULL, 
	created_by VARCHAR(64) NOT NULL, 
	expires_at DATETIME, 
	created_at DATETIME DEFAULT CURRENT_TIMESTAMP NOT NULL, 
	PRIMARY KEY (id), 
	CONSTRAINT uq_finding_exceptions_key UNIQUE (workspace_id, server_id, rule_id, fingerprint)
);

CREATE INDEX ix_finding_exceptions_scope ON finding_exceptions (workspace_id, server_id);

CREATE TABLE finding_instances (
	id VARCHAR(36) NOT NULL, 
	workspace_id VARCHAR(36) NOT NULL, 
	server_id VARCHAR(64) NOT NULL, 
	rule_id VARCHAR(36) NOT NULL, 
	fingerprint VARCHAR(200) NOT NULL, 
	title VARCHAR(200) NOT NULL, 
	category VARCHAR(32) NOT NULL, 
	severity VARCHAR(16) NOT NULL, 
	status VARCHAR(16) NOT NULL, 
	first_seen_at DATETIME NOT NULL, 
	last_seen_at DATETIME NOT NULL, 
	last_checked_at DATETIME, 
	resolved_at DATETIME, 
	details JSON NOT NULL, 
	check_result_id VARCHAR(36), 
	created_at DATETIME DEFAULT CURRENT_TIMESTAMP NOT NULL, 
	updated_at DATETIME DEFAULT CURRENT_TIMESTAMP NOT NULL, 
	PRIMARY KEY (id), 
	CONSTRAINT uq_finding_instances_key UNIQUE (workspace_id, server_id, rule_id, fingerprint)
);

CREATE INDEX ix_finding_instances_server ON finding_instances (workspace_id, server_id, status);

CREATE INDEX ix_finding_instances_status ON finding_instances (workspace_id, status, severity);

CREATE TABLE interaction_profiles (
	id VARCHAR(36) NOT NULL, 
	name VARCHAR(100) NOT NULL, 
	description VARCHAR(500), 
	steps TEXT NOT NULL, 
	timeout_seconds INTEGER NOT NULL, 
	enabled BOOLEAN NOT NULL, 
	created_at DATETIME DEFAULT CURRENT_TIMESTAMP NOT NULL, 
	updated_at DATETIME DEFAULT CURRENT_TIMESTAMP NOT NULL, 
	PRIMARY KEY (id), 
	CONSTRAINT uq_interaction_profiles_name UNIQUE (name)
);

CREATE TABLE library_items (
	id VARCHAR(36) NOT NULL, 
	kind VARCHAR(16) NOT NULL, 
	name VARCHAR(200) NOT NULL, 
	description VARCHAR(500), 
	draft_content TEXT NOT NULL, 
	catalog_key VARCHAR(64), 
	permissions JSON NOT NULL, 
	created_at DATETIME DEFAULT CURRENT_TIMESTAMP NOT NULL, 
	updated_at DATETIME DEFAULT CURRENT_TIMESTAMP NOT NULL, 
	PRIMARY KEY (id)
);

CREATE INDEX ix_library_items_catalog_key ON library_items (catalog_key);

CREATE INDEX ix_library_items_kind ON library_items (kind);

CREATE TABLE mcp_servers (
	id VARCHAR(36) NOT NULL, 
	name VARCHAR(64) NOT NULL, 
	description VARCHAR(500), 
	command VARCHAR(500) NOT NULL, 
	args JSON NOT NULL, 
	enabled BOOLEAN NOT NULL, 
	approval_mode VARCHAR(16) NOT NULL, 
	allowed_tools JSON NOT NULL, 
	trust_readonly_annotations BOOLEAN NOT NULL, 
	timeout_seconds INTEGER NOT NULL, 
	preset_id VARCHAR(64), 
	workspace_id VARCHAR(36), 
	created_at DATETIME DEFAULT CURRENT_TIMESTAMP NOT NULL, 
	updated_at DATETIME DEFAULT CURRENT_TIMESTAMP NOT NULL, 
	PRIMARY KEY (id), 
	CONSTRAINT uq_mcp_servers_name UNIQUE (name)
);

CREATE TABLE memory_entries (
	id VARCHAR(36) NOT NULL, 
	workspace_id VARCHAR(36) NOT NULL, 
	environment_alias VARCHAR(64), 
	environment_key VARCHAR(64) NOT NULL, 
	kind VARCHAR(16) NOT NULL, 
	title VARCHAR(200), 
	entity VARCHAR(200) NOT NULL, 
	predicate VARCHAR(200) NOT NULL, 
	usage_scenario JSON, 
	keywords JSON, 
	source VARCHAR(16), 
	last_used_at DATETIME, 
	status VARCHAR(16) NOT NULL, 
	current_revision_id VARCHAR(36), 
	created_at DATETIME DEFAULT CURRENT_TIMESTAMP NOT NULL, 
	updated_at DATETIME DEFAULT CURRENT_TIMESTAMP NOT NULL, 
	PRIMARY KEY (id), 
	CONSTRAINT uq_memory_entries_identity UNIQUE (workspace_id, environment_key, entity, predicate)
);

CREATE INDEX ix_memory_entries_workspace_id ON memory_entries (workspace_id);

CREATE TABLE memory_jobs (
	id INTEGER NOT NULL, 
	workspace_id VARCHAR(36) NOT NULL, 
	source_type VARCHAR(24) NOT NULL, 
	source_id VARCHAR(64) NOT NULL, 
	pipeline_version VARCHAR(16) NOT NULL, 
	state VARCHAR(16) NOT NULL, 
	attempts INTEGER NOT NULL, 
	not_before DATETIME NOT NULL, 
	error_code VARCHAR(200), 
	created_at DATETIME DEFAULT CURRENT_TIMESTAMP NOT NULL, 
	updated_at DATETIME DEFAULT CURRENT_TIMESTAMP NOT NULL, 
	PRIMARY KEY (id), 
	CONSTRAINT uq_memory_jobs_source_pipeline UNIQUE (workspace_id, source_type, source_id, pipeline_version)
);

CREATE INDEX ix_memory_jobs_workspace_id ON memory_jobs (workspace_id);

CREATE TABLE memory_suppressions (
	id INTEGER NOT NULL, 
	workspace_id VARCHAR(36) NOT NULL, 
	entry_id VARCHAR(36), 
	source_type VARCHAR(24), 
	source_id VARCHAR(64), 
	reason VARCHAR(500), 
	created_at DATETIME DEFAULT CURRENT_TIMESTAMP NOT NULL, 
	PRIMARY KEY (id)
);

CREATE INDEX ix_memory_suppressions_entry_id ON memory_suppressions (entry_id);

CREATE INDEX ix_memory_suppressions_workspace_id ON memory_suppressions (workspace_id);

CREATE TABLE metric_rollups (
	id VARCHAR(36) NOT NULL, 
	workspace_id VARCHAR(36) NOT NULL, 
	server_id VARCHAR(64) NOT NULL, 
	metric VARCHAR(64) NOT NULL, 
	dimensions JSON NOT NULL, 
	dimensions_key VARCHAR(300) NOT NULL, 
	bucket VARCHAR(8) NOT NULL, 
	bucket_start DATETIME NOT NULL, 
	value_avg FLOAT NOT NULL, 
	value_min FLOAT NOT NULL, 
	value_max FLOAT NOT NULL, 
	sample_count INTEGER NOT NULL, 
	unit VARCHAR(16), 
	source VARCHAR(16) NOT NULL, 
	created_at DATETIME DEFAULT CURRENT_TIMESTAMP NOT NULL, 
	updated_at DATETIME DEFAULT CURRENT_TIMESTAMP NOT NULL, 
	PRIMARY KEY (id), 
	CONSTRAINT uq_metric_rollups_series UNIQUE (workspace_id, server_id, metric, dimensions_key, bucket, bucket_start)
);

CREATE INDEX ix_metric_rollups_series ON metric_rollups (workspace_id, server_id, metric, bucket, bucket_start);

CREATE TABLE metric_samples (
	id VARCHAR(36) NOT NULL, 
	workspace_id VARCHAR(36) NOT NULL, 
	server_id VARCHAR(64) NOT NULL, 
	metric VARCHAR(64) NOT NULL, 
	dimensions JSON NOT NULL, 
	value FLOAT NOT NULL, 
	unit VARCHAR(16), 
	source VARCHAR(16) NOT NULL, 
	observed_at DATETIME NOT NULL, 
	created_at DATETIME DEFAULT CURRENT_TIMESTAMP NOT NULL, 
	PRIMARY KEY (id)
);

CREATE INDEX ix_metric_samples_series ON metric_samples (workspace_id, server_id, metric, observed_at);

CREATE TABLE model_providers (
	id VARCHAR(36) NOT NULL, 
	name VARCHAR(100) NOT NULL, 
	base_url VARCHAR(500) NOT NULL, 
	protocol VARCHAR(16) NOT NULL, 
	model VARCHAR(200) NOT NULL, 
	context_window INTEGER NOT NULL, 
	max_output_tokens INTEGER NOT NULL, 
	context_budget_tokens INTEGER NOT NULL, 
	context_source VARCHAR(16) NOT NULL, 
	input_price_per_million FLOAT NOT NULL, 
	output_price_per_million FLOAT NOT NULL, 
	reasoning_effort VARCHAR(16), 
	embedding_base_url VARCHAR(500), 
	embedding_model VARCHAR(200), 
	supports_tool_list_change BOOLEAN NOT NULL, 
	is_default BOOLEAN NOT NULL, 
	enabled BOOLEAN NOT NULL, 
	proxy_mode VARCHAR(16) NOT NULL DEFAULT 'inherit', 
	created_at DATETIME DEFAULT CURRENT_TIMESTAMP NOT NULL, 
	updated_at DATETIME DEFAULT CURRENT_TIMESTAMP NOT NULL, 
	PRIMARY KEY (id)
);

CREATE TABLE monitor_sources (
	id VARCHAR(36) NOT NULL, 
	name VARCHAR(100) NOT NULL, 
	kind VARCHAR(16) NOT NULL, 
	base_url VARCHAR(500) NOT NULL, 
	token_ciphertext TEXT, 
	workspace_id VARCHAR(36) NOT NULL, 
	queries JSON NOT NULL, 
	instance_map JSON NOT NULL, 
	enabled BOOLEAN NOT NULL, 
	last_status VARCHAR(16), 
	last_error TEXT, 
	last_checked_at DATETIME, 
	created_at DATETIME DEFAULT CURRENT_TIMESTAMP NOT NULL, 
	updated_at DATETIME DEFAULT CURRENT_TIMESTAMP NOT NULL, 
	PRIMARY KEY (id)
);

CREATE INDEX ix_monitor_sources_workspace ON monitor_sources (workspace_id);

CREATE TABLE notification_channels (
	id VARCHAR(36) NOT NULL, 
	name VARCHAR(100) NOT NULL, 
	kind VARCHAR(16) NOT NULL, 
	config_ciphertext TEXT NOT NULL, 
	events JSON NOT NULL, 
	enabled BOOLEAN NOT NULL, 
	created_at DATETIME DEFAULT CURRENT_TIMESTAMP NOT NULL, 
	updated_at DATETIME DEFAULT CURRENT_TIMESTAMP NOT NULL, 
	PRIMARY KEY (id)
);

CREATE TABLE notification_deliveries (
	id VARCHAR(36) NOT NULL, 
	channel_id VARCHAR(36) NOT NULL, 
	channel_name VARCHAR(100) NOT NULL, 
	kind VARCHAR(16) NOT NULL, 
	event VARCHAR(32) NOT NULL, 
	title VARCHAR(200) NOT NULL, 
	content TEXT NOT NULL, 
	status VARCHAR(16) NOT NULL, 
	attempts INTEGER NOT NULL, 
	response_code INTEGER, 
	error TEXT, 
	next_retry_at DATETIME, 
	created_at DATETIME DEFAULT CURRENT_TIMESTAMP NOT NULL, 
	updated_at DATETIME DEFAULT CURRENT_TIMESTAMP NOT NULL, 
	PRIMARY KEY (id)
);

CREATE INDEX ix_notification_deliveries_channel_id ON notification_deliveries (channel_id);

CREATE INDEX ix_notification_deliveries_retry ON notification_deliveries (status, next_retry_at);

CREATE TABLE notification_routes (
	id VARCHAR(36) NOT NULL, 
	name VARCHAR(100) NOT NULL, 
	workspace_id VARCHAR(36), 
	server_id VARCHAR(64), 
	events JSON NOT NULL, 
	metric_glob VARCHAR(200), 
	min_severity VARCHAR(16) NOT NULL, 
	channel_ids JSON NOT NULL, 
	enabled BOOLEAN NOT NULL, 
	created_at DATETIME DEFAULT CURRENT_TIMESTAMP NOT NULL, 
	updated_at DATETIME DEFAULT CURRENT_TIMESTAMP NOT NULL, 
	PRIMARY KEY (id)
);

CREATE INDEX ix_notification_routes_scope ON notification_routes (workspace_id, server_id);

CREATE TABLE ops_evidence (
	id VARCHAR(36) NOT NULL, 
	workspace_id VARCHAR(36) NOT NULL, 
	resource_id VARCHAR(64) NOT NULL, 
	batch_id VARCHAR(36), 
	source_type VARCHAR(32) NOT NULL, 
	collector_id VARCHAR(64) NOT NULL, 
	content_redacted TEXT NOT NULL, 
	size_bytes INTEGER NOT NULL, 
	truncated BOOLEAN NOT NULL, 
	exit_code INTEGER, 
	content_hash VARCHAR(64), 
	observed_at DATETIME NOT NULL, 
	expires_at DATETIME, 
	created_at DATETIME DEFAULT CURRENT_TIMESTAMP NOT NULL, 
	PRIMARY KEY (id)
);

CREATE INDEX ix_ops_evidence_resource ON ops_evidence (workspace_id, resource_id);

CREATE TABLE ops_facts (
	workspace_id VARCHAR(36) NOT NULL, 
	resource_id VARCHAR(64) NOT NULL, 
	category VARCHAR(32) NOT NULL, 
	fact_key VARCHAR(160) NOT NULL, 
	value JSON NOT NULL, 
	unit VARCHAR(32), 
	origin VARCHAR(16) NOT NULL, 
	collector_id VARCHAR(64) NOT NULL, 
	collector_version VARCHAR(32) NOT NULL, 
	observed_at DATETIME NOT NULL, 
	received_at DATETIME NOT NULL, 
	expires_at DATETIME, 
	evidence_id VARCHAR(36), 
	collection_status VARCHAR(24) NOT NULL, 
	coverage JSON NOT NULL, 
	batch_id VARCHAR(36) NOT NULL, 
	schema_version INTEGER NOT NULL, 
	PRIMARY KEY (workspace_id, resource_id, category, fact_key), 
	CONSTRAINT uq_ops_facts_key UNIQUE (workspace_id, resource_id, category, fact_key)
);

CREATE INDEX ix_ops_facts_resource ON ops_facts (workspace_id, resource_id, category);

CREATE TABLE ops_job_effects (
	event_id VARCHAR(36) NOT NULL, 
	handler VARCHAR(64) NOT NULL, 
	processed_at DATETIME NOT NULL, 
	PRIMARY KEY (event_id, handler), 
	CONSTRAINT uq_ops_job_effect UNIQUE (event_id, handler)
);

CREATE TABLE ops_jobs (
	id VARCHAR(36) NOT NULL, 
	workspace_id VARCHAR(36), 
	job_type VARCHAR(32) NOT NULL, 
	scope_type VARCHAR(16) NOT NULL, 
	scope_id VARCHAR(64), 
	status VARCHAR(24) NOT NULL, 
	progress JSON NOT NULL, 
	payload JSON NOT NULL, 
	result JSON, 
	error TEXT, 
	idempotency_key VARCHAR(128), 
	created_by VARCHAR(64) NOT NULL, 
	attempts INTEGER NOT NULL, 
	created_at DATETIME DEFAULT CURRENT_TIMESTAMP NOT NULL, 
	started_at DATETIME, 
	finished_at DATETIME, 
	PRIMARY KEY (id), 
	CONSTRAINT uq_ops_jobs_idempotency UNIQUE (workspace_id, idempotency_key)
);

CREATE INDEX ix_ops_jobs_status ON ops_jobs (status);

CREATE INDEX ix_ops_jobs_workspace ON ops_jobs (workspace_id);

CREATE TABLE ops_observation_batches (
	id VARCHAR(36) NOT NULL, 
	workspace_id VARCHAR(36) NOT NULL, 
	resource_id VARCHAR(64) NOT NULL, 
	mode VARCHAR(16) NOT NULL, 
	status VARCHAR(24) NOT NULL, 
	planned INTEGER NOT NULL, 
	succeeded INTEGER NOT NULL, 
	failed INTEGER NOT NULL, 
	skipped INTEGER NOT NULL, 
	coverage JSON NOT NULL, 
	error TEXT, 
	started_at DATETIME, 
	finished_at DATETIME, 
	PRIMARY KEY (id)
);

CREATE INDEX ix_ops_batches_resource ON ops_observation_batches (workspace_id, resource_id);

CREATE TABLE ops_observations (
	id VARCHAR(36) NOT NULL, 
	batch_id VARCHAR(36) NOT NULL, 
	workspace_id VARCHAR(36) NOT NULL, 
	resource_id VARCHAR(64) NOT NULL, 
	category VARCHAR(32) NOT NULL, 
	fact_key VARCHAR(160) NOT NULL, 
	value JSON NOT NULL, 
	unit VARCHAR(32), 
	origin VARCHAR(16) NOT NULL, 
	collector_id VARCHAR(64) NOT NULL, 
	collector_version VARCHAR(32) NOT NULL, 
	observed_at DATETIME NOT NULL, 
	received_at DATETIME NOT NULL, 
	expires_at DATETIME, 
	evidence_id VARCHAR(36), 
	collection_status VARCHAR(24) NOT NULL, 
	coverage JSON NOT NULL, 
	schema_version INTEGER NOT NULL, 
	PRIMARY KEY (id)
);

CREATE INDEX ix_ops_observations_lookup ON ops_observations (workspace_id, resource_id, category, observed_at);

CREATE TABLE ops_outbox (
	id VARCHAR(36) NOT NULL, 
	event_type VARCHAR(64) NOT NULL, 
	payload JSON NOT NULL, 
	attempts INTEGER NOT NULL, 
	last_error TEXT, 
	created_at DATETIME DEFAULT CURRENT_TIMESTAMP NOT NULL, 
	processed_at DATETIME, 
	PRIMARY KEY (id)
);

CREATE INDEX ix_ops_outbox_pending ON ops_outbox (processed_at, created_at);

CREATE TABLE ops_resource_locks (
	resource_key VARCHAR(255) NOT NULL, 
	owner_token VARCHAR(64) NOT NULL, 
	version INTEGER NOT NULL, 
	expires_at DATETIME NOT NULL, 
	updated_at DATETIME DEFAULT CURRENT_TIMESTAMP NOT NULL, 
	PRIMARY KEY (resource_key)
);

CREATE TABLE otp_credentials (
	id VARCHAR(36) NOT NULL, 
	name VARCHAR(200) NOT NULL, 
	issuer VARCHAR(200), 
	account VARCHAR(200), 
	group_name VARCHAR(100), 
	secret_ciphertext TEXT NOT NULL, 
	algorithm VARCHAR(16) NOT NULL, 
	digits INTEGER NOT NULL, 
	period INTEGER NOT NULL, 
	enabled BOOLEAN NOT NULL, 
	created_at DATETIME DEFAULT CURRENT_TIMESTAMP NOT NULL, 
	updated_at DATETIME DEFAULT CURRENT_TIMESTAMP NOT NULL, 
	PRIMARY KEY (id)
);

CREATE TABLE project_resources (
	id VARCHAR(36) NOT NULL, 
	workspace_id VARCHAR(36) NOT NULL, 
	resource_type VARCHAR(16) NOT NULL, 
	resource_id VARCHAR(64) NOT NULL, 
	environment VARCHAR(64), 
	role VARCHAR(64), 
	enabled BOOLEAN NOT NULL, 
	created_at DATETIME DEFAULT CURRENT_TIMESTAMP NOT NULL, 
	updated_at DATETIME DEFAULT CURRENT_TIMESTAMP NOT NULL, 
	PRIMARY KEY (id), 
	CONSTRAINT uq_project_resources_member UNIQUE (workspace_id, resource_type, resource_id)
);

CREATE INDEX ix_project_resources_workspace ON project_resources (workspace_id);

CREATE TABLE scheduled_tasks (
	id VARCHAR(36) NOT NULL, 
	name VARCHAR(200) NOT NULL, 
	prompt TEXT NOT NULL, 
	cron_expression VARCHAR(64) NOT NULL, 
	agent_id VARCHAR(36), 
	agent_version_id VARCHAR(36), 
	workspace_id VARCHAR(36), 
	project_alias VARCHAR(64), 
	notification_channel_ids JSON NOT NULL, 
	enabled BOOLEAN NOT NULL, 
	last_run_id VARCHAR(36), 
	last_run_at DATETIME, 
	last_status VARCHAR(24), 
	last_error TEXT, 
	last_finished_at DATETIME, 
	next_run_at DATETIME, 
	created_at DATETIME DEFAULT CURRENT_TIMESTAMP NOT NULL, 
	updated_at DATETIME DEFAULT CURRENT_TIMESTAMP NOT NULL, 
	PRIMARY KEY (id)
);

CREATE INDEX ix_scheduled_tasks_next_run_at ON scheduled_tasks (next_run_at);

CREATE INDEX ix_scheduled_tasks_workspace_id ON scheduled_tasks (workspace_id);

CREATE TABLE secrets (
	ref VARCHAR(200) NOT NULL, 
	ciphertext TEXT NOT NULL, 
	created_at DATETIME DEFAULT CURRENT_TIMESTAMP NOT NULL, 
	rotated_at DATETIME, 
	PRIMARY KEY (ref)
);

CREATE TABLE devices (
	id VARCHAR(36) NOT NULL, 
	name VARCHAR(100) NOT NULL, 
	platform VARCHAR(32), 
	token_hash VARCHAR(128) NOT NULL, 
	role VARCHAR(16) NOT NULL DEFAULT 'viewer', 
	status VARCHAR(16) NOT NULL DEFAULT 'active', 
	inventory TEXT, 
	requests_seen INTEGER NOT NULL DEFAULT 1, 
	created_at DATETIME DEFAULT CURRENT_TIMESTAMP NOT NULL, 
	last_seen_at DATETIME DEFAULT CURRENT_TIMESTAMP NOT NULL, 
	approved_at DATETIME, 
	revoked_at DATETIME, 
	PRIMARY KEY (id)
);

CREATE INDEX ix_devices_token ON devices (token_hash);

CREATE INDEX ix_devices_status ON devices (status);

CREATE TABLE device_requests (
	id VARCHAR(36) NOT NULL, 
	name VARCHAR(100) NOT NULL, 
	platform VARCHAR(32), 
	user_agent TEXT, 
	client_ip VARCHAR(64), 
	token_hash VARCHAR(128) NOT NULL, 
	status VARCHAR(16) NOT NULL DEFAULT 'pending', 
	decided_at DATETIME, 
	device_id VARCHAR(36), 
	created_at DATETIME DEFAULT CURRENT_TIMESTAMP NOT NULL, 
	PRIMARY KEY (id)
);

CREATE INDEX ix_device_requests_status ON device_requests (status);

CREATE TABLE session_leases (
	id VARCHAR(36) NOT NULL, 
	session_id VARCHAR(36) NOT NULL, 
	device_id VARCHAR(64) NOT NULL, 
	device_name VARCHAR(100) NOT NULL, 
	acquired_at DATETIME DEFAULT CURRENT_TIMESTAMP NOT NULL, 
	last_used_at DATETIME DEFAULT CURRENT_TIMESTAMP NOT NULL, 
	expires_at DATETIME NOT NULL, 
	PRIMARY KEY (id)
);

CREATE UNIQUE INDEX ix_session_leases_session ON session_leases (session_id);

CREATE TABLE server_targets (
	id VARCHAR(36) NOT NULL, 
	alias VARCHAR(64) NOT NULL, 
	name VARCHAR(200) NOT NULL, 
	group_name VARCHAR(100), 
	description VARCHAR(500), 
	config_alias VARCHAR(64), 
	interaction_profile_id VARCHAR(36), 
	interaction_vars JSON NOT NULL, 
	address VARCHAR(255), 
	ssh_user VARCHAR(64), 
	ssh_port INTEGER NOT NULL, 
	identity_file VARCHAR(500), 
	auth_method VARCHAR(16) NOT NULL, 
	password_ciphertext TEXT, 
	otp_credential_id VARCHAR(36), 
	otp_mode VARCHAR(16) NOT NULL, 
	jump_target_id VARCHAR(36), 
	jump_only BOOLEAN NOT NULL, 
	compat_mode VARCHAR(16) NOT NULL, 
	compat_menu_pattern VARCHAR(200) NOT NULL, 
	compat_menu_choice VARCHAR(100) NOT NULL, 
	compat_otp_pattern VARCHAR(200) NOT NULL, 
	compat_tssh_path VARCHAR(500), 
	compat_post_steps TEXT, 
	compat_user VARCHAR(64), 
	compat_password_ciphertext TEXT, 
	restartable_services JSON NOT NULL, 
	read_roots JSON NOT NULL, 
	enabled BOOLEAN NOT NULL, 
	last_tested_at DATETIME, 
	last_test_ok BOOLEAN, 
	last_test_error VARCHAR(500), 
	created_at DATETIME DEFAULT CURRENT_TIMESTAMP NOT NULL, 
	updated_at DATETIME DEFAULT CURRENT_TIMESTAMP NOT NULL, 
	PRIMARY KEY (id), 
	CONSTRAINT uq_server_targets_alias UNIQUE (alias)
);

CREATE TABLE sessions (
	id VARCHAR(36) NOT NULL, 
	title VARCHAR(200), 
	model_provider_id VARCHAR(36), 
	model_entry_id VARCHAR(36), 
	workspace_id VARCHAR(36), 
	project_alias VARCHAR(128), 
	project_aliases TEXT, 
	skill_item_ids TEXT, 
	mcp_server_ids TEXT, 
	permission_mode VARCHAR(16) NOT NULL, 
	plan_approval BOOLEAN NOT NULL, 
	goal_mode BOOLEAN NOT NULL, 
	goal_max_rounds INTEGER NOT NULL, 
	share_memory BOOLEAN NOT NULL, 
	pinned BOOLEAN NOT NULL, 
	unread BOOLEAN NOT NULL, 
	last_run_status VARCHAR(24), 
	last_run_at DATETIME, 
	created_at DATETIME DEFAULT CURRENT_TIMESTAMP NOT NULL, 
	PRIMARY KEY (id)
);

CREATE INDEX ix_sessions_workspace_id ON sessions (workspace_id);

CREATE TABLE upload_jobs (
	id VARCHAR(64) NOT NULL, 
	host VARCHAR(64) NOT NULL, 
	local_path VARCHAR(1000) NOT NULL, 
	remote_path VARCHAR(1000) NOT NULL, 
	temp_path VARCHAR(1000) NOT NULL, 
	total_bytes INTEGER NOT NULL, 
	mtime_ns INTEGER NOT NULL, 
	sha256 VARCHAR(64) NOT NULL, 
	offset_bytes INTEGER NOT NULL, 
	status VARCHAR(16) NOT NULL, 
	error TEXT, 
	created_at DATETIME DEFAULT CURRENT_TIMESTAMP NOT NULL, 
	updated_at DATETIME DEFAULT CURRENT_TIMESTAMP NOT NULL, 
	PRIMARY KEY (id)
);

CREATE INDEX ix_upload_jobs_host ON upload_jobs (host, status);

CREATE TABLE usage_records (
	id INTEGER NOT NULL, 
	run_id VARCHAR(36), 
	session_id VARCHAR(36), 
	model VARCHAR(100) NOT NULL, 
	prompt_tokens INTEGER NOT NULL, 
	completion_tokens INTEGER NOT NULL, 
	total_tokens INTEGER NOT NULL, 
	usage_source VARCHAR(16) NOT NULL, 
	latency_ms INTEGER NOT NULL, 
	cost_usd FLOAT NOT NULL, 
	created_at DATETIME DEFAULT CURRENT_TIMESTAMP NOT NULL, 
	PRIMARY KEY (id)
);

CREATE INDEX ix_usage_records_run_id ON usage_records (run_id);

CREATE TABLE wiki_notes (
	id VARCHAR(36) NOT NULL, 
	page_id VARCHAR(36) NOT NULL, 
	content_md TEXT NOT NULL, 
	updated_by VARCHAR(64) NOT NULL, 
	updated_at DATETIME DEFAULT CURRENT_TIMESTAMP NOT NULL, 
	PRIMARY KEY (id), 
	CONSTRAINT uq_wiki_notes_page UNIQUE (page_id)
);

CREATE TABLE wiki_pages (
	id VARCHAR(36) NOT NULL, 
	workspace_id VARCHAR(36) NOT NULL, 
	scope_type VARCHAR(16) NOT NULL, 
	scope_id VARCHAR(64) NOT NULL, 
	category VARCHAR(32) NOT NULL, 
	title VARCHAR(200) NOT NULL, 
	content_md TEXT NOT NULL, 
	content_json JSON NOT NULL, 
	content_hash VARCHAR(64) NOT NULL, 
	current_version INTEGER NOT NULL, 
	freshness_at DATETIME, 
	created_at DATETIME DEFAULT CURRENT_TIMESTAMP NOT NULL, 
	updated_at DATETIME DEFAULT CURRENT_TIMESTAMP NOT NULL, 
	PRIMARY KEY (id), 
	CONSTRAINT uq_wiki_pages_scope UNIQUE (workspace_id, scope_type, scope_id, category)
);

CREATE INDEX ix_wiki_pages_workspace ON wiki_pages (workspace_id, scope_type);

CREATE TABLE wiki_versions (
	id VARCHAR(36) NOT NULL, 
	page_id VARCHAR(36) NOT NULL, 
	version INTEGER NOT NULL, 
	content_md TEXT NOT NULL, 
	content_hash VARCHAR(64) NOT NULL, 
	content_json JSON, 
	source_json JSON, 
	change_kind VARCHAR(16) NOT NULL, 
	pinned BOOLEAN NOT NULL, 
	created_at DATETIME DEFAULT CURRENT_TIMESTAMP NOT NULL, 
	PRIMARY KEY (id), 
	CONSTRAINT uq_wiki_versions_page_version UNIQUE (page_id, version)
);

CREATE INDEX ix_wiki_versions_page ON wiki_versions (page_id, version);

CREATE TABLE workspaces (
	id VARCHAR(36) NOT NULL, 
	name VARCHAR(200) NOT NULL, 
	description VARCHAR(500), 
	folders JSON NOT NULL, 
	instructions TEXT, 
	icon VARCHAR(32), 
	color VARCHAR(16), 
	index_enabled BOOLEAN NOT NULL, 
	enabled BOOLEAN NOT NULL, 
	sort_order INTEGER DEFAULT '0' NOT NULL, 
	retrieval_revision INTEGER NOT NULL, 
	archived_at DATETIME, 
	created_at DATETIME DEFAULT CURRENT_TIMESTAMP NOT NULL, 
	updated_at DATETIME DEFAULT CURRENT_TIMESTAMP NOT NULL, 
	PRIMARY KEY (id)
);

CREATE INDEX ix_workspaces_archived_at ON workspaces (archived_at);

CREATE TABLE agent_jobs (
	id VARCHAR(36) NOT NULL, 
	endpoint_id VARCHAR(36) NOT NULL, 
	workspace_id VARCHAR(36) NOT NULL, 
	server_alias VARCHAR(64) NOT NULL, 
	kind VARCHAR(16) NOT NULL, 
	session_key VARCHAR(64), 
	command TEXT NOT NULL, 
	timeout_seconds INTEGER NOT NULL, 
	max_output_chars INTEGER NOT NULL, 
	status VARCHAR(16) NOT NULL, 
	payload JSON, 
	progress_bytes INTEGER NOT NULL, 
	exit_code INTEGER, 
	stdout TEXT, 
	partial_stdout TEXT, 
	stderr TEXT, 
	error TEXT, 
	truncated BOOLEAN NOT NULL, 
	created_at DATETIME DEFAULT CURRENT_TIMESTAMP NOT NULL, 
	claimed_at DATETIME, 
	finished_at DATETIME, 
	expires_at DATETIME, 
	PRIMARY KEY (id), 
	FOREIGN KEY(endpoint_id) REFERENCES agent_endpoints (id) ON DELETE CASCADE
);

CREATE INDEX ix_agent_jobs_endpoint ON agent_jobs (endpoint_id);

CREATE INDEX ix_agent_jobs_status ON agent_jobs (status);

CREATE TABLE agent_sessions (
	id VARCHAR(64) NOT NULL, 
	endpoint_id VARCHAR(36) NOT NULL, 
	workspace_id VARCHAR(36) NOT NULL, 
	server_alias VARCHAR(64) NOT NULL, 
	status VARCHAR(16) NOT NULL, 
	created_at DATETIME DEFAULT CURRENT_TIMESTAMP NOT NULL, 
	last_used_at DATETIME DEFAULT CURRENT_TIMESTAMP NOT NULL, 
	closed_at DATETIME, 
	PRIMARY KEY (id), 
	FOREIGN KEY(endpoint_id) REFERENCES agent_endpoints (id) ON DELETE CASCADE
);

CREATE INDEX ix_agent_sessions_endpoint ON agent_sessions (endpoint_id, status);

CREATE TABLE agent_versions (
	id VARCHAR(36) NOT NULL, 
	agent_id VARCHAR(36) NOT NULL, 
	version INTEGER NOT NULL, 
	config JSON NOT NULL, 
	created_at DATETIME DEFAULT CURRENT_TIMESTAMP NOT NULL, 
	PRIMARY KEY (id), 
	CONSTRAINT uq_agent_versions_agent_version UNIQUE (agent_id, version), 
	FOREIGN KEY(agent_id) REFERENCES agents (id) ON DELETE CASCADE
);

CREATE INDEX ix_agent_versions_agent_id ON agent_versions (agent_id);

CREATE TABLE attachments (
	id VARCHAR(36) NOT NULL, 
	session_id VARCHAR(36) NOT NULL, 
	filename VARCHAR(255) NOT NULL, 
	content_type VARCHAR(128), 
	size INTEGER NOT NULL, 
	storage_path TEXT, 
	text_content TEXT, 
	created_at DATETIME DEFAULT CURRENT_TIMESTAMP NOT NULL, 
	PRIMARY KEY (id), 
	FOREIGN KEY(session_id) REFERENCES sessions (id) ON DELETE CASCADE
);

CREATE INDEX ix_attachments_session_id ON attachments (session_id);

CREATE TABLE change_steps (
	id VARCHAR(36) NOT NULL, 
	change_id VARCHAR(36) NOT NULL, 
	sequence INTEGER NOT NULL, 
	kind VARCHAR(16) NOT NULL, 
	tool_name VARCHAR(64) NOT NULL, 
	arguments JSON NOT NULL, 
	summary TEXT NOT NULL, 
	host VARCHAR(64), 
	status VARCHAR(24) NOT NULL, 
	approval_id VARCHAR(36), 
	result_content TEXT, 
	error TEXT, 
	read_only BOOLEAN NOT NULL, 
	started_at DATETIME, 
	finished_at DATETIME, 
	created_at DATETIME DEFAULT CURRENT_TIMESTAMP NOT NULL, 
	PRIMARY KEY (id), 
	FOREIGN KEY(change_id) REFERENCES change_records (id) ON DELETE CASCADE
);

CREATE INDEX ix_change_steps_approval ON change_steps (approval_id);

CREATE INDEX ix_change_steps_change ON change_steps (change_id);

CREATE TABLE connection_links (
	id VARCHAR(36) NOT NULL, 
	name VARCHAR(100) NOT NULL, 
	description VARCHAR(500), 
	group_name VARCHAR(100), 
	target_id VARCHAR(36) NOT NULL, 
	node_ids JSON NOT NULL, 
	resource_strategy VARCHAR(16) NOT NULL, 
	resource_value VARCHAR(255), 
	resource_pattern VARCHAR(200) NOT NULL, 
	expected_address VARCHAR(255), 
	account_prompt VARCHAR(200) NOT NULL, 
	password_prompt VARCHAR(200) NOT NULL, 
	is_default BOOLEAN NOT NULL, 
	enabled BOOLEAN NOT NULL, 
	created_at DATETIME DEFAULT CURRENT_TIMESTAMP NOT NULL, 
	updated_at DATETIME DEFAULT CURRENT_TIMESTAMP NOT NULL, 
	PRIMARY KEY (id), 
	CONSTRAINT uq_connection_links_name UNIQUE (name), 
	FOREIGN KEY(target_id) REFERENCES server_targets (id) ON DELETE CASCADE
);

CREATE INDEX ix_connection_links_target_id ON connection_links (target_id);

CREATE TABLE context_refs (
	id VARCHAR(64) NOT NULL, 
	session_id VARCHAR(36) NOT NULL, 
	run_id VARCHAR(36), 
	kind VARCHAR(16) NOT NULL, 
	label VARCHAR(128), 
	preview TEXT NOT NULL, 
	size_bytes INTEGER NOT NULL, 
	stored_bytes INTEGER NOT NULL, 
	storage_path TEXT NOT NULL, 
	created_at DATETIME DEFAULT CURRENT_TIMESTAMP NOT NULL, 
	expires_at DATETIME, 
	PRIMARY KEY (id), 
	FOREIGN KEY(session_id) REFERENCES sessions (id) ON DELETE CASCADE
);

CREATE INDEX ix_context_refs_expires_at ON context_refs (expires_at);

CREATE INDEX ix_context_refs_run_id ON context_refs (run_id);

CREATE INDEX ix_context_refs_session_id ON context_refs (session_id);

CREATE TABLE document_chunks (
	id INTEGER NOT NULL, 
	document_id VARCHAR(36) NOT NULL, 
	seq INTEGER NOT NULL, 
	content TEXT NOT NULL, 
	embedding JSON NOT NULL, 
	created_at DATETIME DEFAULT CURRENT_TIMESTAMP NOT NULL, 
	PRIMARY KEY (id), 
	FOREIGN KEY(document_id) REFERENCES documents (id) ON DELETE CASCADE
);

CREATE INDEX ix_document_chunks_document_id ON document_chunks (document_id);

CREATE TABLE eval_results (
	id INTEGER NOT NULL, 
	eval_run_id VARCHAR(36) NOT NULL, 
	case_name VARCHAR(200) NOT NULL, 
	variant VARCHAR(16) NOT NULL, 
	answer TEXT, 
	hit BOOLEAN NOT NULL, 
	latency_ms INTEGER NOT NULL, 
	total_tokens INTEGER NOT NULL, 
	error TEXT, 
	created_at DATETIME DEFAULT CURRENT_TIMESTAMP NOT NULL, 
	PRIMARY KEY (id), 
	FOREIGN KEY(eval_run_id) REFERENCES eval_runs (id) ON DELETE CASCADE
);

CREATE INDEX ix_eval_results_eval_run_id ON eval_results (eval_run_id);

CREATE TABLE file_checkpoints (
	id VARCHAR(36) NOT NULL, 
	session_id VARCHAR(36) NOT NULL, 
	run_id VARCHAR(36), 
	workspace_id VARCHAR(36), 
	path TEXT NOT NULL, 
	operation VARCHAR(16) NOT NULL, 
	before_exists BOOLEAN NOT NULL, 
	before_content TEXT, 
	before_mode INTEGER, 
	before_sha256 VARCHAR(64), 
	after_sha256 VARCHAR(64), 
	size_bytes INTEGER NOT NULL, 
	status VARCHAR(16) NOT NULL, 
	created_at DATETIME DEFAULT CURRENT_TIMESTAMP NOT NULL, 
	restored_at DATETIME, 
	PRIMARY KEY (id), 
	FOREIGN KEY(session_id) REFERENCES sessions (id) ON DELETE CASCADE
);

CREATE INDEX ix_file_checkpoints_run_id ON file_checkpoints (run_id);

CREATE INDEX ix_file_checkpoints_session_id ON file_checkpoints (session_id);

CREATE INDEX ix_file_checkpoints_workspace_id ON file_checkpoints (workspace_id);

CREATE TABLE library_versions (
	id VARCHAR(36) NOT NULL, 
	item_id VARCHAR(36) NOT NULL, 
	version INTEGER NOT NULL, 
	content TEXT NOT NULL, 
	created_at DATETIME DEFAULT CURRENT_TIMESTAMP NOT NULL, 
	PRIMARY KEY (id), 
	CONSTRAINT uq_library_versions_item_version UNIQUE (item_id, version), 
	FOREIGN KEY(item_id) REFERENCES library_items (id) ON DELETE CASCADE
);

CREATE INDEX ix_library_versions_item_id ON library_versions (item_id);

CREATE TABLE memory_revisions (
	id VARCHAR(36) NOT NULL, 
	entry_id VARCHAR(36) NOT NULL, 
	revision_no INTEGER NOT NULL, 
	content TEXT NOT NULL, 
	content_hash VARCHAR(64) NOT NULL, 
	origin VARCHAR(16) NOT NULL, 
	valid_from DATETIME NOT NULL, 
	valid_to DATETIME, 
	embedding JSON, 
	embedding_model_key VARCHAR(200) NOT NULL, 
	embedding_status VARCHAR(16) NOT NULL, 
	created_at DATETIME DEFAULT CURRENT_TIMESTAMP NOT NULL, 
	PRIMARY KEY (id), 
	CONSTRAINT uq_memory_revisions_entry_no UNIQUE (entry_id, revision_no), 
	FOREIGN KEY(entry_id) REFERENCES memory_entries (id) ON DELETE CASCADE
);

CREATE INDEX ix_memory_revisions_content_hash ON memory_revisions (content_hash);

CREATE INDEX ix_memory_revisions_entry_id ON memory_revisions (entry_id);

CREATE TABLE messages (
	id INTEGER NOT NULL, 
	session_id VARCHAR(36) NOT NULL, 
	role VARCHAR(16) NOT NULL, 
	content TEXT NOT NULL, 
	attachment_ids JSON NOT NULL, 
	created_at DATETIME DEFAULT CURRENT_TIMESTAMP NOT NULL, 
	PRIMARY KEY (id), 
	FOREIGN KEY(session_id) REFERENCES sessions (id) ON DELETE CASCADE
);

CREATE INDEX ix_messages_session_id ON messages (session_id);

CREATE TABLE provider_models (
	id VARCHAR(36) NOT NULL, 
	provider_id VARCHAR(36) NOT NULL, 
	model_id VARCHAR(200) NOT NULL, 
	display_name VARCHAR(200), 
	protocol VARCHAR(16) NOT NULL, 
	context_window INTEGER NOT NULL, 
	max_output_tokens INTEGER NOT NULL, 
	context_budget_tokens INTEGER NOT NULL, 
	context_source VARCHAR(16) NOT NULL, 
	input_price_per_million FLOAT NOT NULL, 
	output_price_per_million FLOAT NOT NULL, 
	reasoning_mode VARCHAR(16) NOT NULL, 
	reasoning_effort VARCHAR(16), 
	reasoning_budget_tokens INTEGER NOT NULL, 
	extra_body_json TEXT, 
	supports_tools BOOLEAN, 
	enabled BOOLEAN NOT NULL, 
	is_default BOOLEAN NOT NULL, 
	last_tested_at DATETIME, 
	last_test_ok BOOLEAN, 
	last_test_error TEXT, 
	created_at DATETIME DEFAULT CURRENT_TIMESTAMP NOT NULL, 
	updated_at DATETIME DEFAULT CURRENT_TIMESTAMP NOT NULL, 
	PRIMARY KEY (id), 
	CONSTRAINT uq_provider_models_provider_model UNIQUE (provider_id, model_id), 
	FOREIGN KEY(provider_id) REFERENCES model_providers (id) ON DELETE CASCADE
);

CREATE INDEX ix_provider_models_provider_id ON provider_models (provider_id);

CREATE TABLE query_executions (
	id VARCHAR(36) NOT NULL, 
	data_source_id VARCHAR(36) NOT NULL, 
	workspace_id VARCHAR(36) NOT NULL, 
	kind VARCHAR(16) NOT NULL, 
	statement TEXT NOT NULL, 
	params_digest VARCHAR(64), 
	status VARCHAR(16) NOT NULL, 
	row_count INTEGER NOT NULL, 
	elapsed_ms INTEGER NOT NULL, 
	truncated BOOLEAN NOT NULL, 
	error TEXT, 
	actor_id VARCHAR(64) NOT NULL, 
	created_at DATETIME DEFAULT CURRENT_TIMESTAMP NOT NULL, 
	PRIMARY KEY (id), 
	FOREIGN KEY(data_source_id) REFERENCES data_sources (id) ON DELETE CASCADE
);

CREATE INDEX ix_query_executions_source ON query_executions (data_source_id);

CREATE INDEX ix_query_executions_workspace ON query_executions (workspace_id);

CREATE TABLE runs (
	id VARCHAR(36) NOT NULL, 
	session_id VARCHAR(36) NOT NULL, 
	question_message_id BIGINT, 
	agent_version_id VARCHAR(36), 
	parent_run_id VARCHAR(36), 
	scheduled_task_id VARCHAR(36), 
	status VARCHAR(24) NOT NULL, 
	cancel_requested BOOLEAN NOT NULL, 
	auto_continue BOOLEAN NOT NULL, 
	read_only BOOLEAN NOT NULL, 
	question TEXT NOT NULL, 
	attachment_ids JSON NOT NULL, 
	answer TEXT, 
	error TEXT, 
	created_at DATETIME DEFAULT CURRENT_TIMESTAMP NOT NULL, 
	started_at DATETIME, 
	finished_at DATETIME, 
	PRIMARY KEY (id), 
	FOREIGN KEY(session_id) REFERENCES sessions (id) ON DELETE CASCADE
);

CREATE INDEX ix_runs_parent_run_id ON runs (parent_run_id);

CREATE INDEX ix_runs_scheduled_task_id ON runs (scheduled_task_id);

CREATE INDEX ix_runs_session_id ON runs (session_id);

CREATE INDEX ix_runs_status ON runs (status);

CREATE TABLE session_events (
	id INTEGER NOT NULL, 
	session_id VARCHAR(36) NOT NULL, 
	run_id VARCHAR(36), 
	kind VARCHAR(16) NOT NULL, 
	role VARCHAR(16) NOT NULL, 
	content TEXT NOT NULL, 
	call_id VARCHAR(128), 
	tool_name VARCHAR(128), 
	payload JSON NOT NULL, 
	created_at DATETIME DEFAULT CURRENT_TIMESTAMP NOT NULL, 
	PRIMARY KEY (id), 
	CONSTRAINT uq_session_events_run_kind_call UNIQUE (run_id, kind, call_id), 
	FOREIGN KEY(session_id) REFERENCES sessions (id) ON DELETE CASCADE
);

CREATE INDEX ix_session_events_run_id ON session_events (run_id);

CREATE INDEX ix_session_events_session_id ON session_events (session_id);

CREATE TABLE task_states (
	session_id VARCHAR(36) NOT NULL, 
	version INTEGER NOT NULL, 
	status VARCHAR(24) NOT NULL, 
	goal TEXT, 
	constraints JSON NOT NULL, 
	decisions JSON NOT NULL, 
	"plan" JSON NOT NULL, 
	plan_approved BOOLEAN NOT NULL, 
	goal_status VARCHAR(16) NOT NULL, 
	goal_rounds INTEGER NOT NULL, 
	goal_max_rounds INTEGER NOT NULL, 
	open_questions JSON NOT NULL, 
	artifacts JSON NOT NULL, 
	summary TEXT, 
	summary_covers_event_id INTEGER NOT NULL, 
	last_event_id INTEGER NOT NULL, 
	last_run_id VARCHAR(36), 
	parent_session_id VARCHAR(36), 
	forked_from_event_id INTEGER, 
	updated_at DATETIME DEFAULT CURRENT_TIMESTAMP NOT NULL, 
	PRIMARY KEY (session_id), 
	FOREIGN KEY(session_id) REFERENCES sessions (id) ON DELETE CASCADE
);

CREATE INDEX ix_task_states_parent_session_id ON task_states (parent_session_id);

CREATE TABLE wiki_chunks (
	id INTEGER NOT NULL, 
	page_id VARCHAR(36) NOT NULL, 
	workspace_id VARCHAR(36) NOT NULL, 
	seq INTEGER NOT NULL, 
	heading VARCHAR(200) NOT NULL, 
	content TEXT NOT NULL, 
	content_hash VARCHAR(64) NOT NULL, 
	embedding JSON, 
	embedding_model_key VARCHAR(200), 
	embedding_status VARCHAR(16) NOT NULL, 
	embedding_attempts INTEGER NOT NULL, 
	updated_at DATETIME DEFAULT CURRENT_TIMESTAMP NOT NULL, 
	PRIMARY KEY (id), 
	CONSTRAINT uq_wiki_chunks_page_seq UNIQUE (page_id, seq), 
	FOREIGN KEY(page_id) REFERENCES wiki_pages (id) ON DELETE CASCADE
);

CREATE INDEX ix_wiki_chunks_page_id ON wiki_chunks (page_id);

CREATE INDEX ix_wiki_chunks_workspace ON wiki_chunks (workspace_id);

CREATE TABLE approvals (
	id VARCHAR(36) NOT NULL, 
	run_id VARCHAR(36) NOT NULL, 
	session_id VARCHAR(36) NOT NULL, 
	call_id VARCHAR(64) NOT NULL, 
	tool_name VARCHAR(64) NOT NULL, 
	arguments JSON NOT NULL, 
	summary TEXT NOT NULL, 
	lease_scope JSON, 
	status VARCHAR(24) NOT NULL, 
	decided_by VARCHAR(64), 
	result_content TEXT, 
	created_at DATETIME DEFAULT CURRENT_TIMESTAMP NOT NULL, 
	expires_at DATETIME NOT NULL, 
	decided_at DATETIME, 
	executed_at DATETIME, 
	consumed_at DATETIME, 
	PRIMARY KEY (id), 
	CONSTRAINT uq_approvals_run_call UNIQUE (run_id, call_id), 
	FOREIGN KEY(run_id) REFERENCES runs (id) ON DELETE CASCADE
);

CREATE INDEX ix_approvals_run_id ON approvals (run_id);

CREATE INDEX ix_approvals_status ON approvals (status);

CREATE TABLE client_tool_calls (
	id VARCHAR(36) NOT NULL, 
	run_id VARCHAR(36) NOT NULL, 
	call_id VARCHAR(128) NOT NULL, 
	tool_name VARCHAR(128) NOT NULL, 
	arguments JSON NOT NULL, 
	status VARCHAR(16) NOT NULL, 
	result_content TEXT, 
	is_error BOOLEAN NOT NULL, 
	consumed_at DATETIME, 
	created_at DATETIME DEFAULT CURRENT_TIMESTAMP NOT NULL, 
	updated_at DATETIME DEFAULT CURRENT_TIMESTAMP NOT NULL, 
	PRIMARY KEY (id), 
	CONSTRAINT uq_client_tool_calls_run_call UNIQUE (run_id, call_id), 
	FOREIGN KEY(run_id) REFERENCES runs (id) ON DELETE CASCADE
);

CREATE INDEX ix_client_tool_calls_call_id ON client_tool_calls (call_id);

CREATE INDEX ix_client_tool_calls_run_id ON client_tool_calls (run_id);

CREATE TABLE memory_sources (
	id INTEGER NOT NULL, 
	revision_id VARCHAR(36) NOT NULL, 
	source_type VARCHAR(24) NOT NULL, 
	source_id VARCHAR(64) NOT NULL, 
	source_session_id VARCHAR(36), 
	source_time DATETIME, 
	source_content_hash VARCHAR(64), 
	readable BOOLEAN NOT NULL, 
	created_at DATETIME DEFAULT CURRENT_TIMESTAMP NOT NULL, 
	PRIMARY KEY (id), 
	CONSTRAINT uq_memory_sources_origin UNIQUE (revision_id, source_type, source_id), 
	FOREIGN KEY(revision_id) REFERENCES memory_revisions (id) ON DELETE CASCADE
);

CREATE INDEX ix_memory_sources_revision_id ON memory_sources (revision_id);

CREATE INDEX ix_memory_sources_source_session_id ON memory_sources (source_session_id);

CREATE TABLE message_feedback (
	id INTEGER NOT NULL, 
	session_id VARCHAR(36) NOT NULL, 
	message_id BIGINT NOT NULL, 
	run_id VARCHAR(36), 
	rating VARCHAR(8) NOT NULL, 
	reasons JSON NOT NULL, 
	comment TEXT, 
	created_at DATETIME DEFAULT CURRENT_TIMESTAMP NOT NULL, 
	updated_at DATETIME DEFAULT CURRENT_TIMESTAMP NOT NULL, 
	PRIMARY KEY (id), 
	CONSTRAINT uq_message_feedback_message UNIQUE (message_id), 
	FOREIGN KEY(session_id) REFERENCES sessions (id) ON DELETE CASCADE, 
	FOREIGN KEY(message_id) REFERENCES messages (id) ON DELETE CASCADE
);

CREATE INDEX ix_message_feedback_message_id ON message_feedback (message_id);

CREATE INDEX ix_message_feedback_run_id ON message_feedback (run_id);

CREATE INDEX ix_message_feedback_session_id ON message_feedback (session_id);

CREATE TABLE run_events (
	id INTEGER NOT NULL, 
	run_id VARCHAR(36) NOT NULL, 
	seq INTEGER NOT NULL, 
	kind VARCHAR(32) NOT NULL, 
	payload JSON NOT NULL, 
	created_at DATETIME DEFAULT CURRENT_TIMESTAMP NOT NULL, 
	PRIMARY KEY (id), 
	CONSTRAINT uq_run_events_run_seq UNIQUE (run_id, seq), 
	FOREIGN KEY(run_id) REFERENCES runs (id) ON DELETE CASCADE
);

CREATE INDEX ix_run_events_run_id ON run_events (run_id);

CREATE TABLE run_injections (
	id VARCHAR(36) NOT NULL, 
	run_id VARCHAR(36) NOT NULL, 
	session_id VARCHAR(36) NOT NULL, 
	source_run_id VARCHAR(36), 
	content TEXT NOT NULL, 
	status VARCHAR(16) NOT NULL, 
	created_at DATETIME DEFAULT CURRENT_TIMESTAMP NOT NULL, 
	delivered_at DATETIME, 
	PRIMARY KEY (id), 
	FOREIGN KEY(run_id) REFERENCES runs (id) ON DELETE CASCADE
);

CREATE INDEX ix_run_injections_run_id ON run_injections (run_id);

CREATE INDEX ix_run_injections_session_id ON run_injections (session_id);

CREATE VIRTUAL TABLE IF NOT EXISTS memory_entry_fts USING fts5(
	entry_id UNINDEXED,
	workspace_id UNINDEXED,
	title,
	entity,
	predicate,
	keywords,
	usage_scenario,
	content,
	tokenize = 'unicode61 remove_diacritics 2'
);

CREATE TRIGGER IF NOT EXISTS memory_entries_fts_ai AFTER INSERT ON memory_entries BEGIN
	INSERT INTO memory_entry_fts(entry_id, workspace_id, title, entity, predicate, keywords, usage_scenario, content)
	VALUES (NEW.id, NEW.workspace_id, coalesce(NEW.title, ''), NEW.entity, NEW.predicate, coalesce(NEW.keywords, ''), coalesce(NEW.usage_scenario, ''), '');
END;

CREATE TRIGGER IF NOT EXISTS memory_entries_fts_au AFTER UPDATE ON memory_entries BEGIN
	DELETE FROM memory_entry_fts WHERE entry_id = NEW.id;
	INSERT INTO memory_entry_fts(entry_id, workspace_id, title, entity, predicate, keywords, usage_scenario, content)
	SELECT e.id, e.workspace_id, coalesce(e.title, ''), e.entity, e.predicate, coalesce(e.keywords, ''), coalesce(e.usage_scenario, ''),
		CASE WHEN json_valid(r.content) THEN coalesce(json_extract(r.content, '$.value'), '') ELSE coalesce(r.content, '') END
	FROM memory_entries e LEFT JOIN memory_revisions r ON r.id = e.current_revision_id
	WHERE e.id = NEW.id AND e.status != 'forgotten';
END;

CREATE TRIGGER IF NOT EXISTS memory_entries_fts_ad AFTER DELETE ON memory_entries BEGIN
	DELETE FROM memory_entry_fts WHERE entry_id = OLD.id;
END;

CREATE TRIGGER IF NOT EXISTS memory_revisions_fts_ai AFTER INSERT ON memory_revisions BEGIN
	DELETE FROM memory_entry_fts WHERE entry_id = NEW.entry_id;
	INSERT INTO memory_entry_fts(entry_id, workspace_id, title, entity, predicate, keywords, usage_scenario, content)
	SELECT e.id, e.workspace_id, coalesce(e.title, ''), e.entity, e.predicate, coalesce(e.keywords, ''), coalesce(e.usage_scenario, ''),
		CASE WHEN json_valid(r.content) THEN coalesce(json_extract(r.content, '$.value'), '') ELSE coalesce(r.content, '') END
	FROM memory_entries e LEFT JOIN memory_revisions r ON r.id = e.current_revision_id
	WHERE e.id = NEW.entry_id AND e.status != 'forgotten';
END;

CREATE TRIGGER IF NOT EXISTS memory_revisions_fts_au AFTER UPDATE OF content ON memory_revisions BEGIN
	DELETE FROM memory_entry_fts WHERE entry_id = NEW.entry_id;
	INSERT INTO memory_entry_fts(entry_id, workspace_id, title, entity, predicate, keywords, usage_scenario, content)
	SELECT e.id, e.workspace_id, coalesce(e.title, ''), e.entity, e.predicate, coalesce(e.keywords, ''), coalesce(e.usage_scenario, ''),
		CASE WHEN json_valid(r.content) THEN coalesce(json_extract(r.content, '$.value'), '') ELSE coalesce(r.content, '') END
	FROM memory_entries e LEFT JOIN memory_revisions r ON r.id = e.current_revision_id
	WHERE e.id = NEW.entry_id AND e.status != 'forgotten';
END;
