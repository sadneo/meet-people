import { FriendsSearchAreaSchema } from '../../../shared/friends-search-preferences'
import { supabase } from '../../supabase'

export async function defaultSearchArea(mode: 'friends' | 'dating', signal: AbortSignal) {
  if (!supabase) return null
  const {data} = await supabase.rpc('default_matching_area', {mode_in: mode}).abortSignal(signal)
  const area = FriendsSearchAreaSchema.safeParse(data)
  return area.success && area.data.resolvedLocationRef ? area.data : null
}
