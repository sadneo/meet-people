begin;

-- Keep the original, strict scoring response usable by older API deployments.
create function public.get_dating_scoring_pool_v2(actor_in uuid, excluded_in jsonb)
returns jsonb language sql stable security definer set search_path = '' as $$
 with pool as materialized (select public.get_dating_scoring_pool(actor_in, excluded_in) as data)
 select jsonb_build_object(
   'viewer', (data->'viewer') || jsonb_build_object('style', viewer.profile->>'style'),
   'candidates', coalesce((select jsonb_agg(entry || jsonb_build_object('style', d.profile->>'style') order by position)
     from jsonb_array_elements(data->'candidates') with ordinality as c(entry, position)
     join public.dating_owner_aggregates d on d.user_id = (entry->>'id')::uuid), '[]'::jsonb))
 from pool join public.dating_owner_aggregates viewer on viewer.user_id = actor_in;
$$;
revoke all on function public.get_dating_scoring_pool_v2(uuid,jsonb) from public, anon, authenticated;
grant execute on function public.get_dating_scoring_pool_v2(uuid,jsonb) to service_role;

-- Only an active peer or recipient of a pending request may read this small shared profile. Never include Dating-only fields.
create function public.messaging_peer_profile(peer_in uuid) returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare actor uuid := safety_private.actor();
begin
 if not public.safety_pair_allowed(actor,peer_in) or not active_friends_private.adult_account(actor)
    or not active_friends_private.adult_account(peer_in) or not (
   social_private.connection_state(actor,peer_in)->>'status' in ('connected','incoming')
   or exists(select 1 from public.conversation_participants a join public.conversation_participants b using(conversation_id)
     join public.conversations c on c.id=a.conversation_id where c.kind <> 'direct' and a.user_id=actor and b.user_id=peer_in and a.left_at is null and b.left_at is null)
   or exists(select 1 from active_friends_private.group_members a join active_friends_private.group_members b using(group_id)
     where a.user_id=actor and b.user_id=peer_in and a.left_at is null and b.left_at is null)
 ) then raise exception 'Profile unavailable' using errcode='42501'; end if;
 return (select jsonb_build_object('bio', p.bio, 'interests', coalesce((select jsonb_agg(i.text order by i.text)
   from public.user_interests i where i.profile_id=p.id),'[]'::jsonb)) from public.profiles p where p.id=peer_in);
end $$;
revoke all on function public.messaging_peer_profile(uuid) from public, anon;
grant execute on function public.messaging_peer_profile(uuid) to authenticated;

-- A mode-specific copy preserves the original proof, provider retention and expiry.
-- The caller saves this draft through the ordinary revision-checked preferences flow.
alter table location_private.assertions add column inherited_from uuid;
create unique index assertions_inherited_area on location_private.assertions (mode, actor_id, inherited_from)
 where inherited_from is not null;

create function public.default_matching_area(mode_in text) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare actor uuid := safety_private.actor(); other_mode text; friends jsonb; dating jsonb; area jsonb; ref uuid; inherited uuid;
begin
 if mode_in is null or mode_in not in ('friends','dating') then raise exception 'Unknown mode' using errcode='22023'; end if;
 select preferences->'searchArea' into friends from public.friends_search_preferences where user_id=actor;
 select search->'searchArea' into dating from public.dating_owner_aggregates where user_id=actor;
 if mode_in='friends' then
   if friends->>'resolvedLocationRef' is not null then return null; end if;
   area:=dating; other_mode:='dating';
 else
   if dating->>'resolvedLocationRef' is not null then return null; end if;
   area:=friends; other_mode:='friends';
 end if;
 ref:=(area->>'resolvedLocationRef')::uuid;
 if ref is null or (public.get_search_location_receipt(other_mode,ref)->>'usable') is distinct from 'true' then return null; end if;
 -- Concurrent opens and retries reuse one target-mode reference.
 insert into location_private.assertions(mode,id,actor_id,method,issued_at,expires_at,place_id,accuracy_meters,inherited_from)
 select mode_in,gen_random_uuid(),actor_id,method,issued_at,expires_at,place_id,accuracy_meters,ref
 from location_private.assertions where mode=other_mode and id=ref and actor_id=actor on conflict do nothing;
 select id into strict inherited from location_private.assertions where mode=mode_in and actor_id=actor and inherited_from=ref;
 if mode_in='friends' then
   insert into public.friends_search_location_refs (id,user_id,source,area_label,latitude,longitude,usable)
   select inherited,user_id,source,area_label,latitude,longitude,usable from public.dating_search_location_refs where id=ref and user_id=actor on conflict do nothing;
 else
   insert into public.dating_search_location_refs (id,user_id,source,area_label,latitude,longitude,usable)
   select inherited,user_id,source,area_label,latitude,longitude,usable from public.friends_search_location_refs where id=ref and user_id=actor on conflict do nothing;
 end if;
 insert into location_private.map_selections(mode,id,provider_place_id,origin)
 select mode_in,inherited,provider_place_id,origin from location_private.map_selections where mode=other_mode and id=ref on conflict do nothing;
 if (public.get_search_location_receipt(mode_in,inherited)->>'usable')='true' then
   return jsonb_set(area,'{resolvedLocationRef}',to_jsonb(inherited));
 end if;
 return null;
end $$;
revoke all on function public.default_matching_area(text) from public, anon;
grant execute on function public.default_matching_area(text) to authenticated;
commit;
