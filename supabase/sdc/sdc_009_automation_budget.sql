-- SDC Phases 9E and 9F. Additive to sdc_007_template_budget.sql; apply only to the approved development project,
-- after sdc_007, under the same approval. Adds the workflow budget features and gives workflow templates the
-- separate template ceiling. Every sdc_006/sdc_007 rule is unchanged: one row lock per sender, a request key
-- reserves at most once, unknown outcomes keep the full hold, only a definite Meta 4xx releases it.
--
--   automation           a workflow's in-window text (service ceiling)
--   automation_template  a workflow's approved utility template (template ceiling)
--   meta_flow            an in-window WhatsApp Flow message, from the inbox or a workflow (service ceiling)
begin;

-- Re-applying this file once sdc_011 is installed keeps sdc_011's definitions: the feature checks and the
-- reservation function are replaced only below the sdc_011 level (no marketing ceiling column). A re-run can
-- therefore never drop the marketing feature or restore the generic marketing reservation that sdc_011 refuses.
do $sdc009$
declare c record;
begin
  if exists (select 1 from information_schema.columns where table_schema = 'public'
               and table_name = 'sdc_sender_budget_approvals' and column_name = 'marketing_ceiling_micros') then
    raise notice 'sdc_009: feature checks and the reservation function are superseded by sdc_011; kept unchanged';
    return;
  end if;
  for c in select conname, conrelid::regclass::text as rel from pg_constraint
    where contype = 'c' and conrelid in ('public.sdc_sender_budget_approvals'::regclass, 'public.sdc_sender_budget_attempts'::regclass)
      and pg_get_constraintdef(oid) ~ 'manual_media'
  loop
    execute format('alter table %s drop constraint %I', c.rel, c.conname);
  end loop;

  alter table public.sdc_sender_budget_approvals
    add constraint sdc_sender_budget_features check (
      features <@ array['manual_text','manual_media','utility_template','welcome','reminder',
                        'automation','automation_template','meta_flow']::text[]
      and array_position(features, null) is null);

  alter table public.sdc_sender_budget_attempts
    add constraint sdc_sender_budget_attempt_feature check (
      feature in ('manual_text','manual_media','utility_template','welcome','reminder',
                  'automation','automation_template','meta_flow'));
  execute $fn$
create or replace function public.sdc_reserve_sender_budget(
  p_phone text, p_waba text, p_account uuid, p_key text, p_feature text
) returns uuid language plpgsql security definer set search_path = ''
as $$
declare
  v_policy public.sdc_sender_budget_approvals%rowtype;
  v_usage record;
  v_ceiling bigint;
  v_id uuid;
begin
  select * into v_policy from public.sdc_sender_budget_approvals
    where phone_number_id = p_phone for update;
  if not found or not v_policy.enabled or v_policy.expires_at <= clock_timestamp()
     or v_policy.approved_at > clock_timestamp() or v_policy.account_id is distinct from p_account
     or v_policy.waba_id is distinct from p_waba or p_key is null or p_feature is null
     or not (p_feature = any(v_policy.features))
  then return null; end if;

  v_ceiling := case when p_feature in ('utility_template','reminder','automation_template') then v_policy.template_ceiling_micros
                    else v_policy.service_ceiling_micros end;
  if v_ceiling is null then return null; end if;

  select * into v_usage from public.sdc_sender_budget_usage(p_phone, p_account);
  if not found or v_usage.daily_used + v_ceiling > v_policy.daily_micros
     or v_usage.monthly_used + v_ceiling > v_policy.monthly_micros
  then return null; end if;

  insert into public.sdc_sender_budget_attempts (phone_number_id, account_id, request_key, feature,
      approval_ref, approved_by, rate_card_ref, reserved_micros)
    values (p_phone, p_account, p_key, p_feature, v_policy.approval_ref,
      v_policy.approved_by, v_policy.rate_card_ref, v_ceiling)
    on conflict (phone_number_id, request_key) do nothing returning id into v_id;
  return v_id;
end;
$$
$fn$;
end $sdc009$;

revoke all on function public.sdc_reserve_sender_budget(text, text, uuid, text, text) from public, anon, authenticated;
grant execute on function public.sdc_reserve_sender_budget(text, text, uuid, text, text) to service_role;
commit;
