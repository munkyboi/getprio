-- Standalone sandbox-only EMPTY DATABASE bootstrap; not an automatic migration.
-- It does not migrate existing data. Independently verify database cluster/OID,
-- credentials, backups and isolation against production before any execution.
-- The session flag is only an accident guard and is not database identity proof.
BEGIN;
SET LOCAL search_path = pg_catalog, public;
DO $$
DECLARE
  item RECORD;
  actual_count INTEGER;
  expected_count INTEGER;
  old_name TEXT;
  populated BOOLEAN;
BEGIN
  IF current_setting('getprio.sandbox_identity_projection', true) IS DISTINCT FROM 'enabled' THEN
    RAISE EXCEPTION 'Sandbox identity bootstrap is not enabled for this session';
  END IF;
  IF to_regclass('public.sandbox_project_identity') IS NULL OR
     to_regclass('public.sandbox_actor_identity') IS NULL OR
     to_regclass('public.sandbox_authorization_projection') IS NULL THEN
    RAISE EXCEPTION 'Sandbox identity tables are missing';
  END IF;
  -- Locks prevent a concurrent insert between the empty check and DDL.
  LOCK TABLE public.developer_api_profiles, public.developer_api_tickets,
    public.developer_api_ticket_events, public.developer_api_operations,
    public.developer_sandbox_daily_allowances, public.developer_webhook_registrations,
    public.developer_project_rate_limits IN ACCESS EXCLUSIVE MODE;
  FOR item IN SELECT unnest(ARRAY['developer_api_profiles','developer_api_tickets',
    'developer_api_ticket_events','developer_api_operations','developer_sandbox_daily_allowances',
    'developer_webhook_registrations','developer_project_rate_limits']) AS table_name
  LOOP
    EXECUTE format('SELECT EXISTS (SELECT 1 FROM public.%I LIMIT 1)', item.table_name) INTO populated;
    IF populated THEN RAISE EXCEPTION 'Sandbox bootstrap requires empty operational tables'; END IF;
  END LOOP;

  -- Refuse schema drift: each single-column FK must point to the expected
  -- original table with the expected delete policy before changing any FK.
  FOR item IN SELECT * FROM (VALUES
    ('developer_api_profiles','developer_project_id','developer_projects','c','sandbox_project_identity','project_id','CASCADE'),
    ('developer_api_profiles','created_by_user_id','users','r','sandbox_actor_identity','actor_user_id','RESTRICT'),
    ('developer_api_tickets','developer_project_id','developer_projects','r','sandbox_project_identity','project_id','RESTRICT'),
    ('developer_api_ticket_events','developer_project_id','developer_projects','r','sandbox_project_identity','project_id','RESTRICT'),
    ('developer_api_operations','developer_project_id','developer_projects','r','sandbox_project_identity','project_id','RESTRICT'),
    ('developer_api_operations','developer_api_key_id','developer_api_keys','r',NULL,NULL,NULL),
    ('developer_sandbox_daily_allowances','developer_project_id','developer_projects','c','sandbox_project_identity','project_id','CASCADE'),
    ('developer_webhook_registrations','developer_project_id','developer_projects','c','sandbox_project_identity','project_id','CASCADE'),
    ('developer_webhook_registrations','created_by_user_id','users','r','sandbox_actor_identity','actor_user_id','RESTRICT'),
    ('developer_project_rate_limits','developer_project_id','developer_projects','c','sandbox_project_identity','project_id','CASCADE'),
    ('developer_project_rate_limits','updated_by_user_id','users','r','sandbox_actor_identity','actor_user_id','RESTRICT')
  ) AS v(table_name, column_name, old_target, delete_code, new_target, new_column, delete_action)
  LOOP
    SELECT count(*), count(*) FILTER (WHERE
        c.confrelid = to_regclass('public.' || item.old_target)
        AND c.conkey = ARRAY[a.attnum]::smallint[]
        AND c.confkey = ARRAY[(SELECT id.attnum FROM pg_attribute id
          WHERE id.attrelid = to_regclass('public.' || item.old_target) AND id.attname = 'id')]::smallint[]
        AND c.confdeltype = item.delete_code::"char" AND c.confupdtype = 'a'
        AND c.confmatchtype = 's' AND NOT c.condeferrable AND NOT c.condeferred AND c.convalidated)
      INTO actual_count, expected_count
      FROM pg_constraint c
      JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attname = item.column_name
      WHERE c.contype = 'f' AND c.conrelid = to_regclass('public.' || item.table_name)
        AND a.attnum = ANY(c.conkey);
    IF actual_count <> 1 OR expected_count <> 1 THEN RAISE EXCEPTION 'Sandbox bootstrap encountered unexpected foreign key shape'; END IF;
  END LOOP;
  FOR item IN SELECT * FROM (VALUES
    ('developer_api_profiles','developer_project_id','developer_projects','sandbox_project_identity','project_id','CASCADE'),
    ('developer_api_profiles','created_by_user_id','users','sandbox_actor_identity','actor_user_id','RESTRICT'),
    ('developer_api_tickets','developer_project_id','developer_projects','sandbox_project_identity','project_id','RESTRICT'),
    ('developer_api_ticket_events','developer_project_id','developer_projects','sandbox_project_identity','project_id','RESTRICT'),
    ('developer_api_operations','developer_project_id','developer_projects','sandbox_project_identity','project_id','RESTRICT'),
    ('developer_api_operations','developer_api_key_id','developer_api_keys',NULL,NULL,NULL),
    ('developer_sandbox_daily_allowances','developer_project_id','developer_projects','sandbox_project_identity','project_id','CASCADE'),
    ('developer_webhook_registrations','developer_project_id','developer_projects','sandbox_project_identity','project_id','CASCADE'),
    ('developer_webhook_registrations','created_by_user_id','users','sandbox_actor_identity','actor_user_id','RESTRICT'),
    ('developer_project_rate_limits','developer_project_id','developer_projects','sandbox_project_identity','project_id','CASCADE'),
    ('developer_project_rate_limits','updated_by_user_id','users','sandbox_actor_identity','actor_user_id','RESTRICT')
  ) AS v(table_name, column_name, old_target, new_target, new_column, delete_action)
  LOOP
    SELECT c.conname INTO STRICT old_name FROM pg_constraint c
      JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attname = item.column_name
      WHERE c.contype = 'f' AND c.conrelid = to_regclass('public.' || item.table_name)
        AND c.confrelid = to_regclass('public.' || item.old_target) AND c.conkey = ARRAY[a.attnum]::smallint[];
    EXECUTE format('ALTER TABLE public.%I DROP CONSTRAINT %I', item.table_name, old_name);
    IF item.new_target IS NOT NULL THEN
      EXECUTE format('ALTER TABLE public.%I ADD CONSTRAINT %I FOREIGN KEY (%I) REFERENCES public.%I (%I) ON DELETE %s',
        item.table_name, 'sandbox_' || item.table_name || '_' || item.column_name || '_fk',
        item.column_name, item.new_target, item.new_column, item.delete_action);
    END IF;
  END LOOP;
  ALTER TABLE public.developer_api_operations ADD CONSTRAINT sandbox_operation_key_project_fk
    FOREIGN KEY (developer_api_key_id, developer_project_id)
    REFERENCES public.sandbox_authorization_projection (key_id, project_id) ON DELETE RESTRICT;
END $$;
COMMIT;
