import { useState, useCallback } from 'react'
import { z } from 'zod'
import { supabase } from '../supabase'
import { useLoad } from './hooks'
import { Avatar, PersonPhoto, ResourceState, Modal } from './common'

import { unavailableParticipant } from '../features/messaging/participant'

export function MemberPhoto({ person }: { person: { id: string; display_name: string; avatar_url?: string | null } }) {
  return unavailableParticipant(person) ? <Avatar name={person.display_name} /> : <PersonPhoto id={person.id} name={person.display_name} fallback={person.avatar_url} />
}
type Peer = { id: string; display_name: string; avatar_url?: string | null }
const sharedProfile = z.object({ bio: z.string().nullable(), interests: z.array(z.string()) })
export function PeerPhoto({ person }: { person: Peer }) {
  const [open, setOpen] = useState(false)
  if (unavailableParticipant(person)) return <MemberPhoto person={person}/>
  return <>
    <button type="button" className="peer-photo" aria-label={`View ${person.display_name}’s profile`} onClick={() => setOpen(true)}><MemberPhoto person={person}/></button>
    {open && <PeerProfile person={person} close={() => setOpen(false)}/>}
  </>
}
function PeerProfile({ person, close }: { person: Peer; close: () => void }) {
  const profile = useLoad(useCallback(async signal => {
    if (!supabase) throw new Error('Profile unavailable.')
    const {data, error} = await supabase.rpc('messaging_peer_profile', { peer_in: person.id }).abortSignal(signal)
    if (error) throw new Error('This profile is unavailable.')
    return sharedProfile.parse(data)
  }, [person.id]))
  return <Modal variant="sheet" title={person.display_name} close={close}>
    <ResourceState loading={profile.loading} error={profile.error} reload={profile.reload}/>
    {profile.value && <section className="message-peer-profile">
      <PersonPhoto id={person.id} name={person.display_name} fallback={person.avatar_url} large/>
      {profile.value.bio && <p>{profile.value.bio}</p>}
      {!!profile.value.interests.length && <><h3>Interests</h3><div className="interest-chips">{profile.value.interests.map(label => <span className="chip" key={label}>{label}</span>)}</div></>}
    </section>}
  </Modal>
}
