import { Router, type Request, type Response, type NextFunction } from 'express'
import { z } from 'zod'
import rateLimit from 'express-rate-limit'
import { TypingRequestSchema, TypingResponseSchema } from '../shared/messaging.js'
import { ConnectionListSchema, ConnectionStateSchema, ConnectionRequestAllowanceSchema } from '../shared/connections.js'
import { ConversationsSchema, HistorySchema, MarkReadSchema, MessageSchema, MessagingActivitySchema, ReadStateSchema, SendMessageSchema } from '../shared/messaging.js'
import type { UserContextTransport } from './matchmaking.js'

type Actor = ReturnType<UserContextTransport['actor']>
class SocialFailure extends Error { constructor(readonly status: number, message: string) { super(message) } }
const empty = z.object({}).strict()
const uuid = z.uuid()
function body(request: Request) { if (!empty.safeParse(request.body === undefined ? {} : request.body).success) throw new SocialFailure(400, 'Unexpected request fields.') }
function query(request: Request, schema: z.ZodType) { const parsed = schema.safeParse(request.query); if (!parsed.success) throw new SocialFailure(400, 'Invalid request parameters.'); return parsed.data }
function id(value: unknown) { const parsed = uuid.safeParse(value); if (!parsed.success) throw new SocialFailure(400, 'Invalid account or conversation.'); return parsed.data }
async function result<T>(call: (() => PromiseLike<{ data: unknown; error: { code?: string } | null }>) | undefined, schema: z.ZodType<T>) {
  if (!call) throw new SocialFailure(503, 'This service is not available yet.')
  const response = await call()
  if (response.error) {
    const code = response.error.code
    if (['28000', 'PGRST301', 'PGRST302', 'PGRST303'].includes(code ?? '')) throw new SocialFailure(401, 'Sign in again to continue.')
    if (['42501', 'MSG01', 'MSG03', 'MSG04', 'MSG05', 'MSG07', 'CON02', 'CON03', 'CON05'].includes(code ?? '')) throw new SocialFailure(403, 'This conversation or connection is unavailable.')
    if (['SC409', 'MSG10'].includes(code ?? '')) throw new SocialFailure(409, 'That message request was used for different content. Reload before retrying.')
    if (['MSG11', 'CON04'].includes(code ?? '')) throw new SocialFailure(429, 'Too many requests. Try again later.')
    if (['22023', '23514', '22021', '22P05', 'MSG08', 'MSG09', 'CON01'].includes(code ?? '')) throw new SocialFailure(400, 'Check the request fields.')
    throw new SocialFailure(503, 'The operation could not be confirmed. Reload before retrying; changes may already be saved.')
  }
  const parsed = schema.safeParse(response.data)
  if (!parsed.success) throw new SocialFailure(502, 'The response could not be confirmed. Reload before retrying; changes may already be saved.')
  return parsed.data
}
const page = z.coerce.number().int().min(1).max(10000)
const cursor = z.coerce.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER)

/** Fixed actor RPCs only. Native UUIDs or legacy aliases share the frontend contract.
 * Event-group creation/leave stays unavailable until its lifecycle is approved.
 */
export function createSocialRouter(transport: UserContextTransport | null, kind: 'connections' | 'conversations') {
  const router = Router()
  router.use(async (request, response, next) => {
    response.set('Cache-Control', 'no-store')
    try {
      if (!transport) throw new SocialFailure(503, 'This service is not configured.')
      const token = request.headers.authorization?.match(/^Bearer (\S+)$/i)?.[1]
      if (!token || token.length > 8192) throw new SocialFailure(401, 'Sign in to continue.')
      const user = await transport.verify(token)
      if (!user || !uuid.safeParse(user.id).success) throw new SocialFailure(401, 'Sign in to continue.')
      response.locals.actor = transport.actor(token)
      response.locals.userId = user.id
      next()
    } catch (error) { next(error) }
  })
  const actor = (response: Response) => response.locals.actor as Actor
  const noQuery = (request: Request) => query(request, empty)
  if (kind === 'connections') {
    router.get('/request-allowance', async (request, response) => { body(request); noQuery(request); response.json(await result(actor(response).connectionRequestAllowance, ConnectionRequestAllowanceSchema)) })
    router.get('/', async (request, response) => { body(request); noQuery(request); response.json(await result(actor(response).socialConnectionList, ConnectionListSchema)) })
    const connection = (action: 'get' | 'request' | 'accept' | 'remove') => async (request: Request, response: Response) => {
      body(request); noQuery(request); const target = id(request.params.targetId), call = actor(response).socialConnection
      response.json(await result(call && (() => call(target, action)), ConnectionStateSchema))
    }
    router.post('/:targetId/cancel', async (request, response) => {
      noQuery(request)
      const target = id(request.params.targetId)
      const input = z.object({ requestedAt: z.iso.datetime({ offset: true }) }).strict().safeParse(request.body)
      if (!input.success) throw new SocialFailure(400, 'Invalid sent request.')
      const cancel = actor(response).cancelSentRequest
      const removed = await result(cancel && (() => cancel(target, input.data.requestedAt)), z.boolean())
      if (!removed) throw new SocialFailure(409, 'This request is no longer pending. Refresh your requests.')
      response.json(removed)
    })
    router.get('/:targetId', connection('get')); router.post('/:targetId', connection('request'))
    router.post('/:targetId/accept', connection('accept')); router.delete('/:targetId', connection('remove'))
  } else {
    router.post('/:conversationId/typing', rateLimit({
      windowMs: 60_000, limit: 120, keyGenerator: (_request, response) => response.locals.userId,
      standardHeaders: true, legacyHeaders: false,
    }), async (request, response) => {
      noQuery(request); const conversation = id(request.params.conversationId), parsed = TypingRequestSchema.safeParse(request.body)
      if (!parsed.success) throw new SocialFailure(400, 'Invalid typing status.')
      const call = actor(response).socialTyping
      response.json(await result(call && (() => call(conversation, parsed.data.isGroup, parsed.data.typing)), TypingResponseSchema))
    })
    router.get('/activity', async (request, response) => { body(request); noQuery(request); response.json(await result(actor(response).socialActivity, MessagingActivitySchema)) })
    router.get('/', async (request, response) => {
      body(request); const values = query(request, z.object({ page: page.optional(), q: z.string().trim().min(1).max(120).optional() }).strict()) as { page?: number; q?: string }, call = actor(response).socialInbox
      response.json(await result(call && (() => call(values.page ?? 1, values.q)), ConversationsSchema))
    })
    router.get('/:conversationId/messages', async (request, response) => {
      body(request); const conversation = id(request.params.conversationId)
      const values = query(request, z.object({ before: cursor.optional(), after: cursor.optional() }).strict().refine(value => value.before === undefined || value.after === undefined)) as { before?: number; after?: number }
      const call = actor(response).socialHistory
      response.json(await result(call && (() => call(conversation, values.before ?? null, values.after ?? null)), HistorySchema))
    })
    router.post('/:conversationId/messages', async (request, response) => {
      noQuery(request); const conversation = id(request.params.conversationId), parsed = SendMessageSchema.safeParse(request.body)
      if (!parsed.success) throw new SocialFailure(400, 'Use a message of 1–2000 characters and a valid request ID.')
      const call = actor(response).socialSend
      response.json(await result(call && (() => call(conversation, parsed.data.body, parsed.data.clientRequestId)), MessageSchema))
    })
    router.post('/:conversationId/read', async (request, response) => {
      noQuery(request); const conversation = id(request.params.conversationId), parsed = MarkReadSchema.safeParse(request.body)
      if (!parsed.success || !Number.isSafeInteger(parsed.data.seq)) throw new SocialFailure(400, 'Invalid read position.')
      const call = actor(response).socialRead
      response.json(await result(call && (() => call(conversation, parsed.data.seq)), ReadStateSchema))
    })
    router.post('/', async () => { throw new SocialFailure(503, 'Event-group conversations are not available yet.') })
    router.post('/:conversationId/leave', async () => { throw new SocialFailure(503, 'Event-group conversation changes are not available yet.') })
  }
  router.use((error: unknown, _request: Request, response: Response, _next: NextFunction) => {
    void _next
    const failure = error instanceof SocialFailure ? error : new SocialFailure(503, 'The operation could not be confirmed. Reload before retrying; changes may already be saved.')
    response.status(failure.status).json({ error: failure.message })
  })
  return router
}
