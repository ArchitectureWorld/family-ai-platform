/** Additive grant authority; old Chat/attachment authorities remain unchanged. */
export const PROJECT_TRANSFER_SCHEMA_SQL=`
CREATE TABLE project_content_transfers (
 transfer_ref TEXT PRIMARY KEY CHECK(transfer_ref LIKE 'project-transfer:%'),
 family_ref TEXT NOT NULL,
 source_person_ref TEXT NOT NULL,
 source_agent_ref TEXT NOT NULL REFERENCES agents(agent_ref),
 source_thread_ref TEXT NOT NULL,
 source_thread_kind TEXT NOT NULL CHECK(source_thread_kind IN ('home_chat','personal_chat')),
 source_audience TEXT NOT NULL DEFAULT 'personal' CHECK(source_audience='personal'),
 creator_device_ref TEXT NOT NULL REFERENCES managed_devices(device_ref),
 workflow_id TEXT NOT NULL CHECK(length(workflow_id)=36),
 command_key TEXT NOT NULL CHECK(length(command_key)=36),
 payload_hash TEXT NOT NULL CHECK(length(payload_hash)=64 AND payload_hash NOT GLOB '*[^a-f0-9]*'),
 request_json TEXT NOT NULL CHECK(json_valid(request_json) AND json_type(request_json)='object'),
 snapshot_json TEXT NOT NULL CHECK(json_valid(snapshot_json) AND json_type(snapshot_json)='object'),
 state TEXT NOT NULL CHECK(state IN ('prepared','ready','revoked')),
 created_at TEXT NOT NULL,
 finalized_at TEXT,
 UNIQUE(family_ref,source_person_ref,creator_device_ref,command_key),
 FOREIGN KEY(family_ref,source_person_ref) REFERENCES family_memberships(family_ref,person_ref),
 FOREIGN KEY(source_thread_ref,source_person_ref,source_agent_ref,source_audience,source_thread_kind) REFERENCES interaction_threads(thread_ref,person_ref,agent_ref,entry_audience,thread_kind),
 CHECK((state='prepared' AND finalized_at IS NULL) OR (state IN ('ready','revoked') AND finalized_at IS NOT NULL))
);
CREATE INDEX project_content_transfers_workflow_idx ON project_content_transfers(workflow_id,state);
`;
