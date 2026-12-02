-- Apply the search before pagination. Membership, redacted names, last-message
-- visibility and unread counts use the same rules as the regular inbox.
create function public.search_social_inbox(page_in integer, query_in text) returns jsonb
language plpgsql stable security definer set search_path='' as $$
declare actor uuid := safety_private.actor(); needle text := lower(btrim(query_in)); result jsonb;
begin
 if page_in is null or page_in not between 1 and 10000 or needle is null or char_length(needle) not between 1 and 120 then
   raise exception 'Invalid search' using errcode='22023';
 end if;
 with matches as materialized (
   select c.id, c.kind, c.created_at, p.joined_after_seq, p.last_read_seq,
     people.participants, latest.message, coalesce(latest.created_at,p.joined_at) activity
   from public.conversation_participants p
   join public.conversations c on c.id=p.conversation_id
   cross join lateral (select social_private.participants(c.id,actor) as participants) people
   left join lateral (
     select to_jsonb(m)-'client_request_id' as message,m.created_at from public.messages m
     where m.conversation_id=c.id and m.seq>p.joined_after_seq and not public.messaging_hidden(actor,m.sender_id)
     order by m.seq desc limit 1
   ) latest on true
   where p.user_id=actor and p.left_at is null and (
     strpos(lower(coalesce(latest.message->>'body','')),needle)>0 or exists (
       select 1 from jsonb_array_elements(people.participants) person
       where person->>'id'<>actor::text and strpos(lower(person->>'display_name'),needle)>0
     ))
   order by activity desc,c.id desc limit 51 offset (page_in-1)*50
 ), page as (select * from matches order by activity desc,id desc limit 50)
 select jsonb_build_object('conversations',coalesce(jsonb_agg(jsonb_build_object(
   'id',p.id,'kind',p.kind,'created_at',p.created_at,'participants',p.participants,
   'mode',origin.mode,'latest_message',p.message,'unread_count',(select count(*) from (
     select 1 from public.messages m where m.conversation_id=p.id and m.seq>greatest(p.joined_after_seq,p.last_read_seq)
     and m.sender_id is distinct from actor and not public.messaging_hidden(actor,m.sender_id) limit 99) unread)
 ) order by p.activity desc,p.id desc),'[]'::jsonb),'hasMore',(select count(*)>50 from matches)) into result
 from page p left join social_private.relationship_modes origin
 on origin.user_a=least(actor,social_private.peer(p.id,actor)) and origin.user_b=greatest(actor,social_private.peer(p.id,actor));
 return result;
end $$;
revoke all on function public.search_social_inbox(integer,text) from public,anon,authenticated;
grant execute on function public.search_social_inbox(integer,text) to authenticated;
