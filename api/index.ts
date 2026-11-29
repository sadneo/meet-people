import express from 'express'
import { createGardenRouter } from './garden.js'
import { createClient } from '@supabase/supabase-js'
import { env } from './env.js'
import { createEventsRouter } from './events.js'
import { createDiningRouter } from './dining.js'
import { createAuthRouter } from './auth.js'
import { createAccountRouter } from './account.js'
import { createPushRouter } from './push.js'
import { createMatchmakingRouter, createUserContextTransport } from './matchmaking.js'
import { HealthResponseSchema, HelloRequestSchema, HelloResponseSchema } from '../shared/schemas.js'
import { accountOnboardingHeader } from '../shared/account.js'
import cors from 'cors'
import rateLimit from 'express-rate-limit'
import { createSocialRouter } from './social.js'
import { boundedMatchingBodyError } from './matching-body-errors.js'
import { createDatingScoringTransport } from './matching/dating-recommendations.js'
import { createFriendsScoringTransport } from './matching/friends-recommendations.js'
import { createActiveFriendsWorker } from './matching/active-worker.js'
import { createGoogleSearchLocations } from './google-search-locations.js'
import { createEventPicksRouter, createEventPoolTransport } from './event-picks.js'
import { createUsageRouter } from './usage.js'

export const app = express()
app.set('trust proxy', 1);

app.use('/api', (_request, response, next) => {
  response.set('Cache-Control', 'private, no-store')
  next()
})

const allowedOrigins = new Set(['https://localhost', 'capacitor://localhost', ...(process.env.CORS_ORIGINS?.split(',') ?? [])])
app.use(cors({
  origin: (origin, callback) => callback(null, !origin || allowedOrigins.has(origin)),
  allowedHeaders: ['Authorization', 'Content-Type', accountOnboardingHeader],
  maxAge: 600,
}))

app.use(express.json())

const eventsLimiter = rateLimit({
  windowMs: 15 * 60 * 1000, // 15 minutes
  max: 100, // Limit each IP to 100 requests per windowMs
  standardHeaders: true, // Return rate limit info in the `RateLimit-*` headers
  legacyHeaders: false, // Disable the `X-RateLimit-*` headers
  message: { error: 'Too many requests from this IP, please try again later.' }
});

const eventsClient = env.SUPABASE_URL && env.SUPABASE_SERVICE_ROLE_KEY
  ? createClient(env.SUPABASE_URL, env.SUPABASE_SERVICE_ROLE_KEY, { auth: { persistSession: false, autoRefreshToken: false } })
  : null
// Chat cards read individual public events. Give these inexpensive lookups a
// separate budget so they cannot exhaust the directory's allowance on a campus IP.
const eventDetailsLimiter = rateLimit({
  windowMs: 15 * 60 * 1000, max: 600, standardHeaders: true, legacyHeaders: false,
  message: { error: 'Too many requests from this IP, please try again later.' },
})
app.use('/api/events', (request, response, next) => {
  const detail = request.method === 'GET' && /^\/[0-9a-f-]{36}\/?$/i.test(request.path)
  return (detail ? eventDetailsLimiter : eventsLimiter)(request, response, next)
}, createEventsRouter(eventsClient))
app.use('/api/auth', createAuthRouter(eventsClient, env.QA_AUTH_EMAIL_REQUESTS_PER_WINDOW))
app.use('/api/account', createAccountRouter(eventsClient))
app.use('/api/push', createPushRouter(eventsClient))
app.use('/api/usage', createUsageRouter(eventsClient, (env.DASHBOARD_ADMIN_USER_IDS ?? '').split(',').map(id => id.trim().toLowerCase()).filter(Boolean)))

const ownerTransport = env.SUPABASE_URL && env.SUPABASE_PUBLISHABLE_KEY
  ? createUserContextTransport({ url: env.SUPABASE_URL, publicKey: env.SUPABASE_PUBLISHABLE_KEY, verificationKey: env.SUPABASE_SERVICE_ROLE_KEY })
  : null
// Matching is standard functionality, not an opt-in deployment flag. Missing
// credentials still fail closed; user consent and SQL eligibility stay authoritative.
const matchingConfig = env.SUPABASE_URL && env.SUPABASE_SERVICE_ROLE_KEY && ownerTransport
  ? { url: env.SUPABASE_URL, serviceKey: env.SUPABASE_SERVICE_ROLE_KEY }
  : null
const datingScoring = matchingConfig
  ? createDatingScoringTransport(matchingConfig.url, matchingConfig.serviceKey)
  : null
const friendsScoring = matchingConfig
  ? createFriendsScoringTransport(matchingConfig.url, matchingConfig.serviceKey)
  : null
const activeWorker = matchingConfig
  ? createActiveFriendsWorker(matchingConfig.url, matchingConfig.serviceKey)
  : null
const mapLocations = env.GOOGLE_MAPS_STORAGE_APPROVED === 'true' && (env.GOOGLE_MAPS_OAUTH_PROJECT || env.GOOGLE_MAPS_SERVER_API_KEY) && env.SEARCH_LOCATION_SIGNING_KEY
  ? createGoogleSearchLocations({ apiKey: env.GOOGLE_MAPS_SERVER_API_KEY, oauthProject: env.GOOGLE_MAPS_OAUTH_PROJECT, signingKey: env.SEARCH_LOCATION_SIGNING_KEY })
  : null
app.use('/api/matchmaking', boundedMatchingBodyError, createMatchmakingRouter(ownerTransport, datingScoring, friendsScoring, activeWorker, mapLocations, env.GOOGLE_MAPS_REQUESTS_PER_DAY))
app.use('/api/connections', boundedMatchingBodyError, createSocialRouter(ownerTransport, 'connections'))
app.use('/api/conversations', boundedMatchingBodyError, createSocialRouter(ownerTransport, 'conversations'))
// Read-only suggestions, refreshed periodically while a direct chat is open.
const eventPicksLimiter = rateLimit({ windowMs: 15 * 60 * 1000, max: 120, standardHeaders: true, legacyHeaders: false, message: { error: 'Too many requests. Try again later.' } })
app.use('/api/event-picks', eventPicksLimiter, createEventPicksRouter(ownerTransport, matchingConfig ? createEventPoolTransport(matchingConfig.url, matchingConfig.serviceKey) : null))
app.use('/api/garden', createGardenRouter(ownerTransport))
app.use('/api/dining', createDiningRouter(eventsClient, ownerTransport))

app.get('/api/health', (_request, response) => {
  response.json(HealthResponseSchema.parse({ status: 'ok', run: process.env.PEBBLE_RUN_ID }))
})

app.get('/api/hello', (request, response) => {
  const result = HelloRequestSchema.safeParse(request.query)

  if (!result.success) {
    response.status(400).json({ error: 'Invalid request.' })
    return
  }

  response.json(HelloResponseSchema.parse({ message: result.data.name ? `Hello ${result.data.name}!` : 'Hello world!' }))
})
