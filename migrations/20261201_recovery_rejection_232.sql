begin;

create or replace function public.fiscal_recovery_managed_complete_v1(p_job uuid,p_token uuid,p_version bigint,p_decision jsonb,p_next_at timestamptz)
returns boolean language plpgsql security definer set search_path=pg_catalog as $$
declare r fiscal_recovery.requests; t timestamptz:=clock_timestamp(); outcome text:=p_decision->>'state'; d jsonb;
begin
  if p_version is null or p_token is null then return false; end if;
  select * into r from fiscal_recovery.requests where request_id=p_job for update;
  if r.request_id is null or r.version<>p_version or r.claim_token is distinct from p_token or r.claim_until<=t then return false; end if;
  if coalesce(outcome,'') not in ('authorized','rejected','pending','manual_review') or
    coalesce(length(p_decision->>'code'),0) not between 1 and 128 or
    (outcome='pending' and (p_next_at is null or p_next_at<=t)) or (outcome<>'pending' and p_next_at is not null) then
    raise exception 'RECOVERY_DECISION_INVALID'; end if;
  if outcome='rejected' then
    if p_decision->>'origin' is distinct from 'sefaz' or p_decision->>'code' is distinct from '232' or
      coalesce(p_decision->>'evidenceXml','')='' then raise exception 'RECOVERY_REJECTION_INVALID'; end if;
    if r.send_started_at is null then
      outcome:='manual_review';
      p_decision:=jsonb_build_object('origin','local','code','RECOVERY_REJECTION_BEFORE_SEND');
    end if;
  end if;
  d:=r.document||jsonb_build_object('updatedAt',t,'motivoStatus',p_decision->>'code');
  if outcome='authorized' then
    if p_decision->>'origin' is distinct from 'sefaz' or p_decision->>'code' not in ('100','150') or
      coalesce(p_decision->>'protocol','') !~ '^[0-9]{15}$' or coalesce(p_decision->>'processedXml','')='' or
      coalesce(p_decision->>'evidenceXml','')='' then raise exception 'RECOVERY_AUTHORIZATION_INVALID'; end if;
    d:=d||jsonb_build_object('status','autorizado','protocolo',p_decision->>'protocol','xml',p_decision->>'processedXml',
      'sefazResponseXml',p_decision->>'evidenceXml','motivo','Autorizacao recuperada pela consulta SEFAZ.');
  elsif outcome='rejected' then
    d:=d||jsonb_build_object('status','rejeitado','sefazResponseXml',p_decision->>'evidenceXml',
      'motivo','Rejeicao fiscal confirmada pela consulta SEFAZ.');
  else
    if (outcome='pending' and coalesce(p_decision->>'origin','') not in ('transport','sefaz')) or
      (outcome='manual_review' and p_decision->>'origin' is distinct from 'local') then raise exception 'RECOVERY_ORIGIN_INVALID'; end if;
    d:=d||jsonb_build_object('status','processamento','motivo','Resultado ainda nao confirmado; reenvio bloqueado.');
  end if;
  if outcome='pending' and p_decision->>'origin'='sefaz' and p_decision->>'code'='656' then
    update fiscal_recovery.scopes set pause_until=greatest(coalesce(pause_until,t),t+interval '1 hour') where
      cnpj=(select cnpj from fiscal_recovery.scopes where id=r.scope_id) and environment='producao';
  end if;
  update fiscal_recovery.requests set document=d,phase=outcome,origin=case when p_decision->>'origin'='local' then 'central' else p_decision->>'origin' end,
    code=p_decision->>'code',next_at=p_next_at,claim_token=null,claim_until=null,version=version+1,updated_at=t
    where request_id=r.request_id;
  if r.phase is distinct from outcome or r.code is distinct from p_decision->>'code' or
    r.origin is distinct from (case when p_decision->>'origin'='local' then 'central' else p_decision->>'origin' end) then
    insert into fiscal_recovery.request_outbox(request_id,version) values(r.request_id,r.version+1);
  end if;
  return true;
end $$;

commit;
