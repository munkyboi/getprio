// Run against an isolated Customer Vite port with the API origin intercepted.
async function verifyInitialFailureRecovery(page, origin) {
  const requestTimes = []
  const requests = []
  const errors = []
  let responseMode = 'unavailable'
  page.on('request', request => requests.push(request.url()))
  page.on('pageerror', error => errors.push(error.message))
  await page.unroute('**/api/**')
  await page.route('**/api/**', async route => {
    const path = new URL(route.request().url()).pathname
    if (!path.startsWith('/api/')) { await route.continue(); return }
    const headers = { 'Access-Control-Allow-Origin': origin, 'Access-Control-Allow-Credentials': 'true', 'Access-Control-Allow-Headers': 'Content-Type', 'Access-Control-Expose-Headers': 'Retry-After' }
    if (path.endsWith('/public/maintenance')) {
      requestTimes.push(Date.now())
      const status = { unavailable: 503, limited: 429, available: 200 }[responseMode]
      const body = responseMode === 'available'
        ? { revision: '1', enabled: false, forceScreen: false, message: 'Scheduled maintenance' }
        : { message: responseMode === 'limited' ? 'Too many requests' : 'Unavailable' }
      await route.fulfill({ status, contentType: 'application/json', headers: { ...headers, ...(status === 429 ? { 'Retry-After': '3' } : {}) }, body: JSON.stringify(body) })
    } else if (route.request().method() === 'OPTIONS') {
      await route.fulfill({ status: 200, headers })
    } else {
      await route.fulfill({ status: 401, contentType: 'application/json', headers, body: JSON.stringify({ message: 'Not signed in' }) })
    }
  })
  await page.reload()
  await page.getByText('Checking service availability…').waitFor({ state: 'hidden', timeout: 6_000 })
  await page.evaluate(() => {
    window.__maintenanceLoaderFlashes = 0
    new MutationObserver(() => {
      if (document.body.textContent.includes('Checking service availability…')) window.__maintenanceLoaderFlashes += 1
    }).observe(document.body, { childList: true, subtree: true, characterData: true })
  })
  await page.waitForTimeout(8_500)
  if (requestTimes.length < 3) throw new Error(`Recovery did not retry after initial failure: ${requestTimes.length} reads; ${JSON.stringify({ requests: requests.filter(url => url.includes('/api/')), errors, body: await page.locator('body').innerText() })}`)
  const gaps = requestTimes.slice(1).map((time, index) => time - requestTimes[index]).filter(gap => gap >= 800)
  if (gaps.length < 2 || gaps[0] < 1_700 || gaps[1] < 3_500) throw new Error(`Recovery lost progressive backoff: ${JSON.stringify(gaps)}`)
  if (await page.evaluate(() => window.__maintenanceLoaderFlashes) !== 0) throw new Error('Recovery refetch remounted the initial availability loader')
  responseMode = 'limited'
  await page.reload()
  await page.getByText('Checking service availability…').waitFor({ state: 'hidden', timeout: 6_000 })
  const beforeReconnect = requestTimes.length
  await page.evaluate(() => { window.dispatchEvent(new Event('offline')); window.dispatchEvent(new Event('online')) })
  await page.waitForTimeout(500)
  if (requestTimes.length !== beforeReconnect) throw new Error('Reconnect refetched maintenance status inside Retry-After')
  responseMode = 'available'
  try {
    await page.waitForFunction(() => window.__maintenanceStreams.some(stream => !stream.closed), undefined, { timeout: 6_000 })
  } catch {
    throw new Error(`Recovery did not resume after reconnect cooldown: ${JSON.stringify({ count: requestTimes.length, beforeReconnect, gaps: requestTimes.slice(1).map((time, index) => time - requestTimes[index]), streams: await page.evaluate(() => window.__maintenanceStreams.map(stream => ({ closed: stream.closed, url: stream.url }))), body: await page.locator('body').innerText() })}`)
  }
  if (requestTimes.length <= beforeReconnect) throw new Error('Recovery did not resume after reconnect cooldown')
}

export default async function verify(page, origin = 'http://127.0.0.1:5219', longWindow = true) {
  const requireCondition = (condition, message) => { if (!condition) throw new Error(message) }
  let getCount = 0
  let response = { revision: '1', enabled: false, forceScreen: false, message: 'Scheduled maintenance' }
  let limited = false
  let slowGet = false
  const requests = []
  const errors = []
  page.on('request', request => requests.push(request.url()))
  page.on('pageerror', error => errors.push(error.message))
  await page.addInitScript(() => {
    window.__maintenanceStreams = []
    window.EventSource = class {
      constructor(url) { this.url = url; this.handlers = {}; this.closed = false; window.__maintenanceStreams.push(this) }
      addEventListener(name, handler) { this.handlers[name] = handler }
      close() { this.closed = true }
      emit(name, data) { this.handlers[name]?.({ data: JSON.stringify(data) }) }
      fail() { this.onerror?.(new Event('error')) }
    }
  })
  await page.route('**/api/**', async route => {
    const path = new URL(route.request().url()).pathname
    if (!path.startsWith('/api/')) { await route.continue(); return }
    const headers = { 'Access-Control-Allow-Origin': origin, 'Access-Control-Allow-Credentials': 'true', 'Access-Control-Allow-Headers': 'Content-Type', 'Cache-Control': 'no-store' }
    if (path.endsWith('/public/maintenance')) {
      getCount += 1
      const snapshot = response
      if (slowGet) await new Promise(resolve => setTimeout(resolve, 6_000))
      await route.fulfill({ status: limited ? 429 : 200, contentType: 'application/json', headers: { ...headers, ...(limited ? { 'Retry-After': '3' } : {}) }, body: JSON.stringify(limited ? { message: 'Too many requests', retryAt: Date.now() + 3_000 } : snapshot) })
    } else if (route.request().method() === 'OPTIONS') {
      await route.fulfill({ status: 200, headers })
    } else {
      await route.fulfill({ status: 401, contentType: 'application/json', headers, body: JSON.stringify({ message: 'Not signed in' }) })
    }
  })
  await page.setViewportSize({ width: 390, height: 844 })
  await page.goto(origin)
  try {
    await page.waitForFunction(() => window.__maintenanceStreams?.some(stream => !stream.closed), undefined, { timeout: 5_000 })
  } catch {
    const state = await page.evaluate(() => ({ streams: window.__maintenanceStreams?.map(stream => ({ url: stream.url, closed: stream.closed })), text: document.body.innerText.slice(0, 240), url: location.href, ready: document.readyState }))
    throw new Error(`No maintenance stream after GET count ${getCount}: ${JSON.stringify({ state, apiRequests: requests.filter(url => url.includes('/api/')), errors })}`)
  }
  const first = await page.evaluate(() => window.__maintenanceStreams.findLast(stream => !stream.closed).url)
  requireCondition(first.endsWith('/public/maintenance/stream'), 'Maintenance stream is not scoped to the public endpoint')
  const initialGets = getCount
  await page.waitForTimeout(2500)
  requireCondition(getCount === initialGets, 'A healthy maintenance stream must not poll the GET endpoint')
  // The backend sends a heartbeat every 25s. Cover a full former 60s poll window.
  if (longWindow) {
    const heartbeatAfter = async () => {
      await page.waitForTimeout(20_500)
      await page.evaluate(() => window.__maintenanceStreams.findLast(stream => !stream.closed).emit('heartbeat', Date.now()))
    }
    await heartbeatAfter()
    await heartbeatAfter()
    await heartbeatAfter()
    requireCondition(getCount === initialGets, 'A healthy maintenance stream polled during the former 60s interval')
  }
  await page.evaluate(() => { window.__testVisibility = 'hidden'; Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => window.__testVisibility }); document.dispatchEvent(new Event('visibilitychange')) })
  if (!await page.evaluate(() => window.__maintenanceStreams.findLast(stream => stream.url.endsWith('/public/maintenance/stream')).closed)) throw new Error('Hidden page kept maintenance stream open')
  await page.evaluate(() => { window.__testVisibility = 'visible'; document.dispatchEvent(new Event('visibilitychange')) })
  await page.waitForFunction(() => window.__maintenanceStreams.filter(stream => stream.url.endsWith('/public/maintenance/stream')).length > 1)
  if (getCount <= initialGets) throw new Error('Visible page did not catch up before reopening the stream')
  await page.evaluate(() => window.__maintenanceStreams.findLast(stream => !stream.closed).emit('maintenance', { revision: '2', enabled: true, forceScreen: true, message: 'Maintenance now' }))
  await page.getByRole('heading', { name: 'GetPrio is undergoing maintenance' }).waitFor()
  await page.evaluate(() => window.__maintenanceStreams.findLast(stream => !stream.closed).emit('maintenance', { revision: '1', enabled: false, forceScreen: false, message: 'Old status' }))
  if (!await page.getByRole('heading', { name: 'GetPrio is undergoing maintenance' }).isVisible()) throw new Error('A stale revision cleared a forced screen')
  slowGet = true
  const beforeManual = getCount
  const manualRequest = page.waitForRequest(request => new URL(request.url()).pathname.endsWith('/public/maintenance') && request.method() === 'GET')
  await page.getByRole('button', { name: 'Check again' }).click()
  await manualRequest
  if (getCount === beforeManual) throw new Error('Manual maintenance read did not start')
  await page.evaluate(() => window.__maintenanceStreams.findLast(stream => !stream.closed).emit('maintenance', { revision: '3', enabled: false, forceScreen: false, message: 'Maintenance ended' }))
  await page.getByRole('heading', { name: 'GetPrio is undergoing maintenance' }).waitFor({ state: 'hidden', timeout: 2_000 })
  await page.waitForTimeout(6_200)
  if (await page.getByRole('heading', { name: 'GetPrio is undergoing maintenance' }).count()) throw new Error('Late stale GET overrode a newer stream snapshot')
  slowGet = false
  await page.evaluate(() => window.__maintenanceStreams.findLast(stream => !stream.closed).emit('maintenance', { revision: '4', enabled: true, forceScreen: true, message: 'Maintenance again' }))
  await page.getByRole('heading', { name: 'GetPrio is undergoing maintenance' }).waitFor()
  await page.evaluate(() => window.__maintenanceStreams.findLast(stream => !stream.closed).emit('maintenance', { revision: '5', enabled: false, forceScreen: true, message: 'Invalid status' }))
  await page.waitForFunction(() => window.__maintenanceStreams.filter(stream => stream.url.endsWith('/public/maintenance/stream')).every(stream => stream.closed), undefined, { timeout: 5_000 })
  limited = true
  await page.waitForTimeout(2200)
  const at429 = getCount
  await page.waitForTimeout(1500)
  if (getCount !== at429) throw new Error('Maintenance recovery retried inside Retry-After')
  if (!await page.getByRole('heading', { name: 'GetPrio is undergoing maintenance' }).isVisible()) throw new Error('429 cleared last known forced status')
  limited = false
  response = { revision: '6', enabled: false, forceScreen: false, message: 'Maintenance ended' }
  await page.getByRole('heading', { name: 'GetPrio is undergoing maintenance' }).waitFor({ state: 'hidden', timeout: 12_000 })
  await page.evaluate(() => window.__maintenanceStreams.findLast(stream => !stream.closed).emit('maintenance', { revision: '7', enabled: true, forceScreen: true, message: 'Maintenance again' }))
  await page.getByRole('heading', { name: 'GetPrio is undergoing maintenance' }).waitFor()
  limited = true
  const beforeManual429 = getCount
  await page.getByRole('button', { name: 'Check again' }).click()
  await page.getByText('Could not check the latest status', { exact: true }).waitFor()
  if (getCount !== beforeManual429 + 1) throw new Error(`Expected one manual 429 request, observed ${getCount - beforeManual429}`)
  await page.getByRole('button', { name: 'Check again' }).click()
  await page.waitForTimeout(300)
  if (getCount !== beforeManual429 + 1) throw new Error('Manual refresh bypassed the 429 cooldown')
  if (!await page.evaluate(() => window.__maintenanceStreams.findLast(stream => stream.url.endsWith('/public/maintenance/stream')).closed === false)) throw new Error('Manual 429 closed the healthy maintenance stream')
  await page.evaluate(() => window.__maintenanceStreams.findLast(stream => !stream.closed).emit('maintenance', { revision: '8', enabled: true, forceScreen: true, message: 'Updated maintenance' }))
  await page.getByText('Updated maintenance', { exact: true }).waitFor()
  await page.getByRole('button', { name: 'Check again' }).click()
  await page.waitForTimeout(300)
  if (getCount !== beforeManual429 + 1) throw new Error('A valid stream update erased the HTTP 429 cooldown')
  await page.evaluate(() => { window.__testVisibility = 'hidden'; document.dispatchEvent(new Event('visibilitychange')) })
  await page.evaluate(() => { window.__testVisibility = 'visible'; document.dispatchEvent(new Event('visibilitychange')) })
  await page.waitForTimeout(300)
  if (getCount !== beforeManual429 + 1) throw new Error('Visibility recovery ignored HTTP cooldown after a valid stream update')
  limited = false
  await page.waitForTimeout(3_100)
  await page.waitForFunction(() => window.__maintenanceStreams.some(stream => !stream.closed), undefined, { timeout: 5_000 })
  // A read triggered by visibility must preserve Retry-After just like a manual read.
  limited = true
  const beforeVisible429 = getCount
  const visible429 = page.waitForResponse(response => new URL(response.url()).pathname.endsWith('/public/maintenance') && response.status() === 429)
  await page.evaluate(() => { window.__testVisibility = 'hidden'; document.dispatchEvent(new Event('visibilitychange')); window.__testVisibility = 'visible'; document.dispatchEvent(new Event('visibilitychange')) })
  await visible429
  await page.waitForTimeout(100)
  await page.evaluate(() => { window.__testVisibility = 'hidden'; document.dispatchEvent(new Event('visibilitychange')); window.__testVisibility = 'visible'; document.dispatchEvent(new Event('visibilitychange')) })
  await page.getByRole('button', { name: 'Check again' }).click()
  await page.waitForTimeout(300)
  if (getCount !== beforeVisible429 + 1) throw new Error('A visibility-triggered 429 did not preserve Retry-After')
  limited = false
  await page.waitForTimeout(3_100)
  await page.waitForFunction(() => window.__maintenanceStreams.some(stream => !stream.closed), undefined, { timeout: 5_000 })
  limited = true
  slowGet = true
  const delayed429 = page.waitForRequest(request => new URL(request.url()).pathname.endsWith('/public/maintenance') && request.method() === 'GET')
  await page.evaluate(() => window.__maintenanceStreams.findLast(stream => !stream.closed).emit('maintenance', { revision: '9', enabled: false, forceScreen: true, message: 'Invalid status' }))
  await delayed429
  await page.evaluate(() => { window.__testVisibility = 'hidden'; document.dispatchEvent(new Event('visibilitychange')) })
  await page.waitForTimeout(6_200)
  const hiddenGets = getCount
  await page.evaluate(() => { window.__testVisibility = 'visible'; document.dispatchEvent(new Event('visibilitychange')) })
  await page.waitForTimeout(1_000)
  requireCondition(getCount === hiddenGets, 'Visible resume ignored a 429 received while hidden')
  limited = false
  slowGet = false
  response = { revision: '10', enabled: false, forceScreen: false, message: 'Maintenance ended' }
  await page.getByRole('heading', { name: 'GetPrio is undergoing maintenance' }).waitFor({ state: 'hidden', timeout: 15_000 })
  await verifyInitialFailureRecovery(page, origin)
}
