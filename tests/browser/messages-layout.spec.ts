import { expect, test } from '@playwright/test'
import { conversationId, peer, wiringFixture } from './wiring-fixture'

for (const width of [320, 390, 630]) {
  test(`Messages matches the mobile demo and keeps its composer reachable at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 844 })
    await wiringFixture(page)
    await page.goto('/messages')
    await expect(page.getByRole('heading', { name: 'Messages', exact: true })).toBeVisible()
    await expect(page.getByRole('button', { name: 'Find a group', exact: true })).toHaveCSS('background-color', 'rgb(255, 255, 255)')
    await expect(page.getByLabel('Search conversations')).toHaveCSS('background-color', 'rgb(255, 255, 255)')
    await expect(page.locator('.contact-row')).toHaveCount(1)
    await expect(page.locator('.contact-row time')).not.toBeEmpty()
    await page.getByLabel('Search conversations').fill('nobody with this name')
    await expect(page.getByText('No conversations match', { exact: false })).toBeVisible()
    await expect(page.locator('.contact-row')).toHaveCount(0)
    await page.getByLabel('Search conversations').fill('Taylor')
    await page.locator('.contact-row').click()
    await expect(page).toHaveURL(new RegExp(conversationId))
    await expect(page.locator('.live-inbox')).toBeHidden()
    await expect(page.getByLabel('Message', { exact: true })).toBeVisible()
    // A conversation uses the full height; Back returns to the tabs.
    await page.locator('main').evaluate(element => Promise.all(element.getAnimations().map(animation => animation.finished)))
    await expect(page.getByRole('navigation', { name: 'Main navigation' })).toBeHidden()
    const composer = (await page.locator('.live-composer').boundingBox())!
    const chat = (await page.locator('.live-messages').boundingBox())!
    expect(chat.x).toBe(0)
    expect(chat.width).toBe(width)
    expect(Math.abs(composer.y + composer.height - 844)).toBeLessThanOrEqual(1)
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true)
    await page.getByRole('link', { name: 'Back to conversations' }).click()
    await expect(page.getByLabel('Search conversations')).toBeVisible()
  })
}

test('Messages requests count comes from the activity API', async ({ page }) => {
  await wiringFixture(page)
  await page.route('**/api/conversations/activity', route => route.fulfill({ json: { incomingRequests: 2, unreadConversations: 1 } }))
  await page.goto('/messages')
  await expect(page.locator('.requests-link .request-count')).toHaveText('2')
  await page.locator('.requests-link').click()
  await expect(page).toHaveURL(/\/messages\/requests$/)
})

test('removing a connection requires confirmation and Cancel does not write', async ({ page }) => {
  const fixture = await wiringFixture(page)
  await page.goto(`/messages/chat?conversation=${conversationId}`)
  await page.getByLabel('Message', { exact: true }).waitFor()
  await page.getByLabel('Conversation options and safety').click()
  await page.getByRole('button', { name: 'Remove connection', exact: true }).click()
  const dialog = page.getByRole('dialog', { name: 'Remove connection?' })
  await dialog.getByRole('button', { name: 'Cancel', exact: true }).click()
  expect(fixture.calls.some(call => call.path === `/api/connections/${peer}` && call.method === 'DELETE')).toBe(false)
})

test('an unsent draft survives returning to the inbox and reopening its conversation', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 })
  await wiringFixture(page)
  await page.goto('/messages')
  await page.locator('.contact-row').click()
  await page.getByLabel('Message', { exact: true }).fill('Unsent local draft')
  await page.getByRole('link', { name: 'Back to conversations' }).click()
  await page.locator('.contact-row').click()
  await expect(page.getByLabel('Message', { exact: true })).toHaveValue('Unsent local draft')
})

for (const mode of ['friends', 'dating', null] as const) {
  test(`inbox uses recorded ${mode ?? 'unknown'} mode without guessing`, async ({ page }) => {
    await wiringFixture(page, { conversationMode: mode })
    await page.goto('/messages')
    const row = page.locator('.contact-row').first()
    await expect(row).toBeVisible()
    if (mode) await expect(row.locator('.connection-kind')).toHaveText(mode === 'friends' ? 'Friends' : 'Dating')
    else await expect(row.locator('.connection-kind')).toHaveCount(0)
    await expect(row).not.toContainText('Connection')
  })
}

test('an active peer named Unavailable account retains safety actions everywhere', async ({ page }) => {
  await wiringFixture(page, { peerDisplayName: 'Unavailable account' })
  await page.goto('/messages')
  await expect(page.locator('.swipe-reveal-action button[aria-label="Block or report"]')).toHaveCount(1)
  await page.locator('.contact-row').click()
  await page.getByLabel('Conversation options and safety').click()
  await expect(page.getByRole('button', { name: 'Block or report' })).toBeVisible()
  await page.getByLabel('Conversation options and safety').click()
  await page.getByRole('button', { name: 'View conversation members' }).click()
  await expect(page.getByRole('dialog').getByRole('button', { name: 'Block or report' })).toBeVisible()
})

test('tapping the portrait opens a shared profile from the inbox and conversation', async ({ page }) => {
  await wiringFixture(page)
  await page.setViewportSize({ width: 390, height: 844 })
  await page.goto('/messages')
  for (const region of ['.live-inbox', '.chat-header']) {
    await page.locator(region).getByRole('button', { name: 'View Taylor’s profile' }).click()
    const profile = page.getByRole('dialog', { name: 'Taylor', exact: true })
    await expect(profile.getByText('I enjoy coffee walks.')).toBeVisible()
    await expect(profile.getByText('Coffee', { exact: true })).toBeVisible()
    await profile.getByRole('button', { name: /close/i }).click()
    if (region === '.live-inbox') await page.locator('.contact-copy').click()
  }
})

test('inbox search paginates matches independently of the unfiltered inbox', async ({ page }) => {
  await wiringFixture(page)
  const searchedPages: string[] = []
  await page.route('**/api/conversations?*', route => {
    const params = new URL(route.request().url()).searchParams
    const searching = params.get('q') === 'Jordan'
    const pageNumber = params.get('page')!
    if (searching) searchedPages.push(pageNumber)
    const name = searching ? (pageNumber === '1' ? 'Jordan Lee' : 'Jordan Kim') : 'Taylor'
    return route.fulfill({ json: {hasMore: pageNumber === '1', conversations: [{
      id: pageNumber === '2' ? conversationId : 'c0000000-0000-4000-8000-000000000002',
      kind: 'direct', mode: 'friends', created_at: '2026-10-27T12:00:00Z',
      participants: [{id: peer, display_name: name, avatar_url: null, last_read_seq: 0}],
      latest_message: null, unread_count: 0,
    }]}})
  })
  await page.goto('/messages')
  await expect(page.locator('.contact-copy')).toContainText('Taylor')
  await page.getByLabel('Search conversations').fill('Jordan')
  await expect(page.locator('.contact-copy')).toContainText('Jordan Lee')
  await page.getByRole('button', { name: 'Next', exact: true }).click()
  await expect(page.locator('.contact-copy')).toContainText('Jordan Kim')
  expect(searchedPages).toEqual(['1', '2'])
  await page.getByLabel('Search conversations').fill('')
  await expect(page.locator('.contact-copy')).toContainText('Taylor')
})
