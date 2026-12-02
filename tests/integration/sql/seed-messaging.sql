-- Run after migrations + supabase/seed.sql in a disposable local database.
begin;
do $$
declare conversation uuid;
begin
  select id into strict conversation from public.conversations
    where source_key = 'direct:11111111-1111-1111-1111-111111111111:22222222-2222-2222-2222-222222222222';
  assert (select last_seq = 2 from public.conversations where id = conversation), 'Seed conversation sequence is wrong';
  assert (select count(*) = 2 from public.messages where conversation_id = conversation), 'Seed messages missing';
  assert (select array_agg(seq order by seq) = array[1,2]::bigint[] from public.messages where conversation_id = conversation), 'Seed message order is wrong';
  assert (select count(*) = 2 from public.conversation_participants where conversation_id = conversation and left_at is null), 'Seed participants missing';
  perform public.messaging_send('11111111-1111-1111-1111-111111111111', conversation,
    'Hey! Nice to connect. Coffee this week?', 'd0000000-0000-4000-8000-000000000001');
  assert (select last_seq = 2 from public.conversations where id = conversation), 'Retry duplicated a seed message';
end $$;
-- The recipient can inspect the sender before accepting. Reading never accepts the request.
set local role authenticated;
do $$
declare recipient uuid := '11111111-1111-1111-1111-111111111111';
        sender uuid := '55555555-5555-5555-5555-555555555555';
        preview jsonb;
begin
  perform set_config('request.jwt.claim.sub',recipient::text,true);
  preview := public.messaging_peer_profile(sender);
  assert preview ?& array['bio','interests'] and preview - array['bio','interests'] = '{}'::jsonb;
  perform set_config('request.jwt.claim.sub',sender::text,true);
  begin
    perform public.messaging_peer_profile(recipient);
    raise exception 'Sending a pending request disclosed the recipient profile';
  exception when insufficient_privilege then null;
  end;
end $$;
reset role;
-- Seeded Alice sees Bob by name or by their latest visible preview. Other
-- actors cannot use the same text to discover this conversation.
do $$
declare mine uuid := '11111111-1111-1111-1111-111111111111'; conv uuid; found jsonb; preview text;
begin
 select id into strict conv from public.conversations where source_key='direct:11111111-1111-1111-1111-111111111111:22222222-2222-2222-2222-222222222222';
 select body into strict preview from public.messages where conversation_id=conv order by seq desc limit 1;
 perform set_config('request.jwt.claim.sub',mine::text,true);
 found := public.search_social_inbox(1,'bOb')->'conversations';
 assert exists(select from jsonb_array_elements(found) item where item->>'id'=conv::text);
 assert exists(select from jsonb_array_elements(public.search_social_inbox(1,left(preview,120))->'conversations') item where item->>'id'=conv::text);
 assert jsonb_array_length(public.search_social_inbox(2,'bOb')->'conversations')=0;
 perform set_config('request.jwt.claim.sub','33333333-3333-3333-3333-333333333333',true);
 assert not exists(select from jsonb_array_elements(public.search_social_inbox(1,left(preview,120))->'conversations') item where item->>'id'=conv::text);
end $$;
rollback;
