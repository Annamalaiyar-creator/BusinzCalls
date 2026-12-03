-- Demo seed data for the test account (Callz).
-- Run: psql $DB_URL -f supabase/seed-demo.sql

DO $$
DECLARE
  v_account uuid := '5f87bca5-1351-43aa-8fae-3c9b0e2432c2';
  v_user    uuid := '61b6cb73-30d3-4421-813e-fe91e6c8d57e';
  v_pipeline uuid;
  v_stage1 uuid; v_stage2 uuid; v_stage3 uuid; v_stage4 uuid;
  c1 uuid; c2 uuid; c3 uuid; c4 uuid; c5 uuid;
BEGIN
  -- Contacts
  INSERT INTO contacts (user_id, account_id, phone, name, email, company)
  VALUES (v_user, v_account, '+14155550101', 'Alice Johnson', 'alice@example.com', 'Acme Corp')
  RETURNING id INTO c1;
  INSERT INTO contacts (user_id, account_id, phone, name, email, company)
  VALUES (v_user, v_account, '+14155550102', 'Bob Smith', 'bob@example.com', 'Globex')
  RETURNING id INTO c2;
  INSERT INTO contacts (user_id, account_id, phone, name, email, company)
  VALUES (v_user, v_account, '+14155550103', 'Carol White', 'carol@example.com', 'Initech')
  RETURNING id INTO c3;
  INSERT INTO contacts (user_id, account_id, phone, name, email, company)
  VALUES (v_user, v_account, '+14155550104', 'David Lee', 'david@example.com', 'Umbrella')
  RETURNING id INTO c4;
  INSERT INTO contacts (user_id, account_id, phone, name, email, company)
  VALUES (v_user, v_account, '+14155550105', 'Eve Martinez', 'eve@example.com', 'Stark Ind')
  RETURNING id INTO c5;

  -- Pipeline + stages
  INSERT INTO pipelines (user_id, account_id, name) VALUES (v_user, v_account, 'Sales Pipeline')
  RETURNING id INTO v_pipeline;
  INSERT INTO pipeline_stages (pipeline_id, name, position, color) VALUES (v_pipeline, 'Lead', 0, '#94a3b8') RETURNING id INTO v_stage1;
  INSERT INTO pipeline_stages (pipeline_id, name, position, color) VALUES (v_pipeline, 'Qualified', 1, '#60a5fa') RETURNING id INTO v_stage2;
  INSERT INTO pipeline_stages (pipeline_id, name, position, color) VALUES (v_pipeline, 'Proposal', 2, '#fbbf24') RETURNING id INTO v_stage3;
  INSERT INTO pipeline_stages (pipeline_id, name, position, color) VALUES (v_pipeline, 'Won', 3, '#34d399') RETURNING id INTO v_stage4;

  -- Deals
  INSERT INTO deals (user_id, account_id, pipeline_id, stage_id, contact_id, title, value, currency, status)
  VALUES (v_user, v_account, v_pipeline, v_stage1, c1, 'Acme Corp - Starter Plan', 1200, 'USD', 'open');
  INSERT INTO deals (user_id, account_id, pipeline_id, stage_id, contact_id, title, value, currency, status)
  VALUES (v_user, v_account, v_pipeline, v_stage2, c2, 'Globex - Pro Plan', 4800, 'USD', 'open');
  INSERT INTO deals (user_id, account_id, pipeline_id, stage_id, contact_id, title, value, currency, status)
  VALUES (v_user, v_account, v_pipeline, v_stage3, c3, 'Initech - Enterprise', 15000, 'USD', 'open');
  INSERT INTO deals (user_id, account_id, pipeline_id, stage_id, contact_id, title, value, currency, status)
  VALUES (v_user, v_account, v_pipeline, v_stage4, c4, 'Umbrella - Starter Plan', 1200, 'USD', 'won');

  -- Conversations
  INSERT INTO conversations (account_id, user_id, contact_id, last_message_text, last_message_at)
  VALUES (v_account, v_user, c1, 'Hi, I am interested in your product', now() - interval '2 hours');
  INSERT INTO conversations (account_id, user_id, contact_id, last_message_text, last_message_at)
  VALUES (v_account, v_user, c2, 'Can you send me pricing?', now() - interval '1 day');
  INSERT INTO conversations (account_id, user_id, contact_id, last_message_text, last_message_at)
  VALUES (v_account, v_user, c3, 'Thanks for the demo!', now() - interval '3 days');

  -- Tags
  INSERT INTO tags (user_id, account_id, name, color) VALUES (v_user, v_account, 'VIP', '#f59e0b') ON CONFLICT DO NOTHING;
  INSERT INTO tags (user_id, account_id, name, color) VALUES (v_user, v_account, 'Lead', '#3b82f6') ON CONFLICT DO NOTHING;
  INSERT INTO tags (user_id, account_id, name, color) VALUES (v_user, v_account, 'Customer', '#10b981') ON CONFLICT DO NOTHING;

  RAISE NOTICE 'Demo seed complete';
END $$;