CREATE TABLE restore_outcomes (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    batch_id uuid NOT NULL REFERENCES import_batches (id),
    task_id uuid NOT NULL REFERENCES tasks (id),
    status text NOT NULL CHECK (status IN ('restored', 'conflict')),
    restored_version integer,
    CHECK (status <> 'restored' OR restored_version IS NOT NULL)
);

CREATE INDEX restore_outcomes_batch_id_idx ON restore_outcomes (batch_id);
