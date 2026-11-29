CREATE INDEX restore_job_items_pending_order_idx ON restore_job_items (job_id, task_id)
    WHERE status = 'pending';
