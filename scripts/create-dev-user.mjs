// Creates (or resets) an already-confirmed account, so you can sign in right away
// without the email verification step.
//
//   pnpm dev:user                          LOCAL Supabase   (dev@test.dev / Tester123)
//   pnpm dev:user:sandbox                  SANDBOX Supabase (asks you to confirm the project)
//   pnpm dev:user --email sam@test.dev --password "Tester123!" --profile --admin
//
// Re-running with an existing email resets that account's password and confirms it.
//
// Safety:
//  * Local mode refuses anything that is not localhost.
//  * Sandbox mode reads ONLY SANDBOX_SUPABASE_URL / SANDBOX_SUPABASE_SERVICE_ROLE_KEY
//    (never your normal SUPABASE_* variables), and makes you type the project name
//    before it writes anything, so it cannot silently hit the wrong project.
import { parseArgs } from 'node:util'
import { createInterface } from 'node:readline/promises'
import { createClient } from '@supabase/supabase-js'

const HELP = `Usage: pnpm dev:user [options]        (local Supabase)
       pnpm dev:user:sandbox [options]     (sandbox Supabase)

  --email <address>     default dev@test.dev
  --password <text>     default Tester123 (6+ characters; your project may require more)
  --profile             also create the account_profiles row, so the person shows up
                        in the usage dashboard (the app normally creates it in onboarding)
  --name <text>         display name for --profile (default: from the email)
  --username <text>     username for --profile (default: from the email)
  --admin               print the DASHBOARD_ADMIN_USER_IDS line to set on that API
  --sandbox             target the sandbox project instead of local
  --yes                 skip the "type the project name" confirmation (sandbox only)
  -h, --help            show this help

Local:   SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY (pnpm env:local writes them).
Sandbox: SANDBOX_SUPABASE_URL and SANDBOX_SUPABASE_SERVICE_ROLE_KEY, kept in
         .env.sandbox.local (never commit it).`

function fail(message) {
  console.error(`\n${message}\n`)
  process.exit(1)
}

// pnpm forwards a literal "--" before extra arguments; ignore it.
const args = process.argv.slice(2).filter((arg, index) => !(index === 0 && arg === '--'))
let values
try {
  ({ values } = parseArgs({
    args,
    options: {
      email: { type: 'string', default: 'dev@test.dev' },
      password: { type: 'string', default: 'Tester123' },
      name: { type: 'string' },
      username: { type: 'string' },
      profile: { type: 'boolean', default: false },
      admin: { type: 'boolean', default: false },
      sandbox: { type: 'boolean', default: false },
      yes: { type: 'boolean', default: false },
      help: { type: 'boolean', short: 'h', default: false },
    },
  }))
} catch (error) {
  fail(`${error.message}\n\n${HELP}`)
}
if (values.help) { console.log(HELP); process.exit(0) }

const email = values.email.trim().toLowerCase()
if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) fail(`"${values.email}" is not a valid email address.`)
if (values.password.length < 6) fail('The password needs at least 6 characters.')

const sandbox = values.sandbox
const url = sandbox ? process.env.SANDBOX_SUPABASE_URL : (process.env.SUPABASE_URL || process.env.VITE_SUPABASE_URL)
const serviceKey = sandbox ? process.env.SANDBOX_SUPABASE_SERVICE_ROLE_KEY : process.env.SUPABASE_SERVICE_ROLE_KEY
if (!url) {
  fail(sandbox
    ? 'SANDBOX_SUPABASE_URL is not set. Put it in .env.sandbox.local (see the setup notes), e.g.\n  SANDBOX_SUPABASE_URL=https://<project-ref>.supabase.co'
    : 'SUPABASE_URL is not set. Run `pnpm env:local` (and start Supabase with `pnpm supabase:start`).')
}
if (!serviceKey) {
  fail(sandbox
    ? 'SANDBOX_SUPABASE_SERVICE_ROLE_KEY is not set. Put the sandbox project\'s secret/service-role key in .env.sandbox.local.'
    : 'SUPABASE_SERVICE_ROLE_KEY is not set. Run `pnpm env:local`, or pass the local secret key from `pnpm supabase:start`:\n  SUPABASE_SERVICE_ROLE_KEY=<secret> pnpm dev:user')
}

let host
try { host = new URL(url).hostname } catch { fail(`The Supabase URL is not valid: ${url}`) }
const isLocal = ['localhost', '127.0.0.1', '::1', '[::1]', 'host.docker.internal'].includes(host)
if (!sandbox && !isLocal) {
  fail(`Refusing to run: SUPABASE_URL points at ${host}, which is not a local database.\nFor your sandbox project use \`pnpm dev:user:sandbox\`.`)
}
if (sandbox && !isLocal && new URL(url).protocol !== 'https:') fail('The sandbox URL must start with https://')

// Sandbox: make the person confirm the exact project before anything is written.
if (sandbox && !isLocal && !values.yes) {
  const ref = host.endsWith('.supabase.co') ? host.split('.')[0] : host
  if (!process.stdin.isTTY) fail('Sandbox mode needs a confirmation. Run it in a terminal, or add --yes.')
  console.log(`\nTarget: SANDBOX project "${ref}" (${host})\nThis will create ${email} as an already-confirmed account.`)
  const rl = createInterface({ input: process.stdin, output: process.stdout })
  const typed = (await rl.question(`Type the project name (${ref}) to continue: `)).trim()
  rl.close()
  if (typed !== ref) fail('Project name did not match. Nothing was changed.')
}

const admin = createClient(url, serviceKey, { auth: { persistSession: false, autoRefreshToken: false } })

let user
let action
const created = await admin.auth.admin.createUser({ email, password: values.password, email_confirm: true })
if (!created.error) {
  user = created.data.user
  action = 'Created'
} else if (/already|registered|exists/i.test(created.error.message)) {
  // Existing account: find it, reset the password and make sure it is confirmed.
  let existing
  for (let page = 1; !existing; page++) {
    const { data, error } = await admin.auth.admin.listUsers({ page, perPage: 200 })
    if (error) fail(`Could not look up the existing account: ${error.message}`)
    existing = data.users.find(candidate => candidate.email?.toLowerCase() === email)
    if (data.users.length < 200) break
  }
  if (!existing) fail(`${email} is reported as existing but could not be found.`)
  const updated = await admin.auth.admin.updateUserById(existing.id, { password: values.password, email_confirm: true })
  if (updated.error) fail(`Could not reset the existing account: ${updated.error.message}`)
  user = updated.data.user
  action = 'Reset'
} else {
  fail(`Could not create the account: ${created.error.message}`)
}

let profileNote = ''
if (values.profile) {
  const local = email.split('@')[0]
  const username = (values.username ?? local).toLowerCase().replace(/[^a-z0-9_-]/g, '').slice(0, 30)
  const displayName = values.name ?? (local.charAt(0).toUpperCase() + local.slice(1))
  const { error } = await admin.from('account_profiles')
    .upsert({ id: user.id, username, display_name: displayName }, { onConflict: 'id', ignoreDuplicates: true })
  profileNote = error
    ? `Profile row NOT created: ${error.message}\n  Try a different --username, or create it through the app's onboarding.`
    : `Profile row ready: @${username} (${displayName})`
}

console.log(`
${action} ${email}  [${sandbox ? `sandbox: ${host}` : 'local'}]
  id:        ${user.id}
  password:  ${values.password}
  confirmed: yes (no verification email needed)`)
if (profileNote) console.log(`  ${profileNote}`)
if (values.admin) console.log(`\nTo make this account a dashboard admin, set this on the ${sandbox ? 'sandbox' : 'local'} API and restart it:\n  DASHBOARD_ADMIN_USER_IDS=${user.id}`)
console.log('')
