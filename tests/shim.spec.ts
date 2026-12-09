import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { request } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { WorkBuddyCredentialStore } from '../src/auth.ts'
import { WorkBuddyCatalog } from '../src/catalog.ts'
import { isFetchBlockedPort } from '../src/loopback.ts'
import { createWorkBuddyShim, type WorkBuddyShim } from '../src/shim.ts'
import type { WorkBuddyChatResult } from '../src/upstream.ts'

const CLEANUP: (() => Promise<void>)[] = []

afterEach(async () => {
  await Promise.all(CLEANUP.splice(0).map(clean => clean()))
})

interface Harness {
  shim: WorkBuddyShim
  store: WorkBuddyCredentialStore
  upstreamBodies: string[]
  upstreamResponse: () => WorkBuddyChatResult
}

/** Raw HTTP request with full header control (fetch forbids overriding Host). */
function rawRequest(options: {
  port: number
  method: string
  path: string
  headers: Record<string, string>
  body?: string
}): Promise<{ status: number, body: string }> {
  return new Promise((resolve, reject) => {
    const req = request({
      host: '127.0.0.1',
      port: options.port,
      method: options.method,
      path: options.path,
      headers: options.headers,
    }, (res) => {
      const chunks: Buffer[] = []
      res.on('data', (chunk: Buffer) => chunks.push(chunk))
      res.on('end', () => resolve({
        status: res.statusCode ?? 0,
        body: Buffer.concat(chunks).toString('utf8'),
      }))
    })
    req.on('error', reject)
    if (options.body !== undefined) req.write(options.body)
    req.end()
  })
}

async function startShim(upstreamResponse: () => WorkBuddyChatResult): Promise<Harness> {
  const dir = await mkdtemp(join(tmpdir(), 'wb-shim-'))
  CLEANUP.push(() => rm(dir, { recursive: true, force: true }))
  const desktop = join(dir, 'workbuddy-desktop.info')
  await writeFile(desktop, JSON.stringify({
    auth: { accessToken: 'at', refreshToken: 'rt', expiresAt: Date.now() + 3600_000, domain: 'www.codebuddy.cn' },
    account: { uid: 'uid-1' },
  }))
  const store = new WorkBuddyCredentialStore({
    desktopPath: desktop,
    ownPath: join(dir, 'own.json'),
    refresh: async () => ({ accessToken: 'unused' }),
  })
  const harness: Harness = {
    shim: undefined as unknown as WorkBuddyShim,
    store,
    upstreamBodies: [],
    upstreamResponse,
  }
  harness.shim = createWorkBuddyShim({
    store,
    catalog: new WorkBuddyCatalog(),
    client: {
      async chatStream(_credential, bodyJson): Promise<WorkBuddyChatResult> {
        harness.upstreamBodies.push(bodyJson)
        return harness.upstreamResponse()
      },
    },
  })
  await harness.shim.ready
  CLEANUP.push(() => harness.shim.close())
  return harness
}

describe('WorkBuddy shim', () => {
  it('lists the catalog on /v1/models', async () => {
    const harness = await startShim(() => ({ ok: false, status: 500, kind: 'server', message: 'unused' }))
    const response = await fetch(`${harness.shim.baseUrl()}/v1/models`, {
      headers: { authorization: `Bearer ${harness.shim.token()}` },
    })
    expect(response.status).toBe(200)
    const body = await response.json() as { data: { id: string }[] }
    const ids = body.data.map(model => model.id)
    expect(ids).toContain('hy3')
    expect(ids).toContain('deepseek-v4-pro')
    // The fallback roster tracks the live `cli` agent's 19 models.
    expect(ids.length).toBe(19)
    expect(ids).toContain('hy4-preview')
    expect(ids).toContain('glm-5.3')
  })

  it('streams a successful chat completion and normalizes the body', async () => {
    const harness = await startShim(() => ({
      ok: true,
      response: new Response('data: {"choices":[{"delta":{"content":"你好"}}]}\n\ndata: [DONE]\n\n', {
        status: 200,
        headers: { 'Content-Type': 'text/event-stream' },
      }),
    }))
    const response = await fetch(`${harness.shim.baseUrl()}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', authorization: `Bearer ${harness.shim.token()}` },
      body: JSON.stringify({
        model: 'hy3',
        stream: false,
        messages: [{ role: 'user', content: 'hi' }],
        tool_choice: { type: 'auto' },
      }),
    })
    expect(response.status).toBe(200)
    expect(response.headers.get('content-type')).toContain('text/event-stream')
    const text = await response.text()
    expect(text).toContain('你好')
    expect(text).toContain('[DONE]')
    expect(harness.upstreamBodies.length).toBe(1)
    const forwarded = JSON.parse(harness.upstreamBodies[0] ?? '') as Record<string, unknown>
    expect(forwarded['stream']).toBe(true)
    expect(forwarded['tool_choice']).toBe('auto')
  })

  it('forwards the reasoning_effort a model picker selection sends', async () => {
    const harness = await startShim(() => ({
      ok: true,
      response: new Response('data: {"choices":[{"delta":{"content":"ok"}}]}\n\ndata: [DONE]\n\n', {
        status: 200,
        headers: { 'Content-Type': 'text/event-stream' },
      }),
    }))
    const response = await fetch(`${harness.shim.baseUrl()}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', authorization: `Bearer ${harness.shim.token()}` },
      body: JSON.stringify({
        model: 'glm-5.3',
        messages: [{ role: 'user', content: 'hi' }],
        reasoning_effort: 'xhigh',
      }),
    })
    expect(response.status).toBe(200)
    const forwarded = JSON.parse(harness.upstreamBodies[0] ?? '') as Record<string, unknown>
    expect(forwarded['reasoning_effort']).toBe('xhigh')
    expect(forwarded['stream']).toBe(true)
  })

  it('maps an upstream credit failure onto HTTP 402', async () => {
    const harness = await startShim(() => ({
      ok: false,
      status: 402,
      kind: 'hard_credit',
      message: '积分不足',
    }))
    const response = await fetch(`${harness.shim.baseUrl()}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', authorization: `Bearer ${harness.shim.token()}` },
      body: JSON.stringify({ model: 'hy3', messages: [] }),
    })
    expect(response.status).toBe(402)
    const body = await response.json() as { error: { type: string, message: string } }
    expect(body.error.type).toBe('hard_credit')
    expect(body.error.message).toContain('积分不足')
  })

  it('answers unknown routes with 404', async () => {
    const harness = await startShim(() => ({ ok: false, status: 500, kind: 'server', message: 'unused' }))
    const response = await fetch(`${harness.shim.baseUrl()}/v1/nothing`, {
      headers: { authorization: `Bearer ${harness.shim.token()}` },
    })
    expect(response.status).toBe(404)
  })

  it('binds loopback only', async () => {
    const harness = await startShim(() => ({ ok: false, status: 500, kind: 'server', message: 'unused' }))
    expect(harness.shim.baseUrl()).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/)
  })

  it('binds a port fetch will connect to', async () => {
    // The OS picks the port, and fetch refuses a handful of the ports it can
    // pick (10080 and friends). Landing on one leaves the shim listening but
    // every pi-ai call failing with `TypeError: fetch failed`.
    const harness = await startShim(() => ({ ok: false, status: 500, kind: 'server', message: 'unused' }))
    const port = Number(new URL(harness.shim.baseUrl()).port)
    expect(isFetchBlockedPort(port), `shim bound fetch-blocked port ${port}`).toBe(false)
    // And prove it end to end: the same fetch that would have failed connects.
    const response = await fetch(`${harness.shim.baseUrl()}/v1/models`, {
      headers: { authorization: `Bearer ${harness.shim.token()}` },
    })
    expect(response.status).toBe(200)
  })

  it('rejects a non-loopback Host header (DNS rebinding)', async () => {
    const harness = await startShim(() => ({ ok: false, status: 500, kind: 'server', message: 'unused' }))
    const port = Number(new URL(harness.shim.baseUrl()).port)
    // A rebinding page resolves evil.com to 127.0.0.1; the browser then sends
    // Host: evil.com:<port>. fetch() forbids overriding Host, so use raw http.
    const res = await rawRequest({
      port,
      method: 'GET',
      path: '/healthz',
      headers: { host: 'evil.com' },
    })
    expect(res.status).toBe(403)
    expect(res.body).toContain('host_not_allowed')
  })

  it('accepts Host with a loopback name plus port', async () => {
    const harness = await startShim(() => ({ ok: false, status: 500, kind: 'server', message: 'unused' }))
    const port = Number(new URL(harness.shim.baseUrl()).port)
    const res = await rawRequest({
      port,
      method: 'GET',
      path: '/healthz',
      headers: { host: `127.0.0.1:${port}`, authorization: `Bearer ${harness.shim.token()}` },
    })
    expect(res.status).toBe(200)
  })

  it('rejects a browser Origin from a non-loopback site', async () => {
    const harness = await startShim(() => ({ ok: false, status: 500, kind: 'server', message: 'unused' }))
    const port = Number(new URL(harness.shim.baseUrl()).port)
    const res = await rawRequest({
      port,
      method: 'POST',
      path: '/v1/chat/completions',
      headers: {
        host: `127.0.0.1:${port}`,
        origin: 'https://evil.com',
        'content-type': 'application/json',
      },
      body: JSON.stringify({ model: 'hy3', messages: [] }),
    })
    expect(res.status).toBe(403)
    expect(res.body).toContain('origin_not_allowed')
    // Nothing reached the upstream.
    expect(harness.upstreamBodies).toHaveLength(0)
  })

  it('accepts a loopback browser Origin', async () => {
    const harness = await startShim(() => ({
      ok: true,
      response: new Response('data: [DONE]\n\n', { status: 200, headers: { 'Content-Type': 'text/event-stream' } }),
    }))
    const port = Number(new URL(harness.shim.baseUrl()).port)
    const res = await rawRequest({
      port,
      method: 'POST',
      path: '/v1/chat/completions',
      headers: {
        host: `127.0.0.1:${port}`,
        origin: 'http://127.0.0.1:3080',
        'content-type': 'application/json',
        authorization: `Bearer ${harness.shim.token()}`,
      },
      body: JSON.stringify({ model: 'hy3', messages: [] }),
    })
    expect(res.status).toBe(200)
  })

  it('rejects a chat POST with a non-JSON Content-Type (simple-request CSRF)', async () => {
    const harness = await startShim(() => ({ ok: false, status: 500, kind: 'server', message: 'unused' }))
    const port = Number(new URL(harness.shim.baseUrl()).port)
    const res = await rawRequest({
      port,
      method: 'POST',
      path: '/v1/chat/completions',
      headers: {
        host: `127.0.0.1:${port}`,
        'content-type': 'text/plain',
        authorization: `Bearer ${harness.shim.token()}`,
      },
      body: JSON.stringify({ model: 'hy3', messages: [] }),
    })
    expect(res.status).toBe(415)
    expect(res.body).toContain('unsupported_media_type')
    // Nothing reached the upstream.
    expect(harness.upstreamBodies).toHaveLength(0)
  })

  it('rejects a loopback request without a bearer (local process without the secret)', async () => {
    const harness = await startShim(() => ({ ok: false, status: 500, kind: 'server', message: 'unused' }))
    const port = Number(new URL(harness.shim.baseUrl()).port)
    // Everything else about this request is legitimate: loopback Host, no
    // Origin (a local process, not a browser), JSON body. Only the bearer is
    // missing — this is the shape a hostile local process would send.
    const res = await rawRequest({
      port,
      method: 'POST',
      path: '/v1/chat/completions',
      headers: {
        host: `127.0.0.1:${port}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ model: 'hy3', messages: [] }),
    })
    expect(res.status).toBe(401)
    expect(res.body).toContain('unauthorized')
    expect(harness.upstreamBodies).toHaveLength(0)
  })

  it('rejects a loopback request with a wrong bearer', async () => {
    const harness = await startShim(() => ({ ok: false, status: 500, kind: 'server', message: 'unused' }))
    const port = Number(new URL(harness.shim.baseUrl()).port)
    const res = await rawRequest({
      port,
      method: 'POST',
      path: '/v1/chat/completions',
      headers: {
        host: `127.0.0.1:${port}`,
        'content-type': 'application/json',
        authorization: 'Bearer not-the-real-secret',
      },
      body: JSON.stringify({ model: 'hy3', messages: [] }),
    })
    expect(res.status).toBe(401)
    expect(harness.upstreamBodies).toHaveLength(0)
  })
})

describe('error text policy against the host AUTH heuristic (PR #58)', () => {
  /**
   * The host adapter (dsh-llm-pi-ai's classifyPiAiError) treats any error
   * text matching /\b(?:401|403)\b/ as an auth failure and the UI replaces
   * the message with an invalid-API-key banner. This pin mirrors that regex
   * so the texts this shim emits stay compatible with it: business errors
   * must not match, session failures must. If the host ever changes its
   * heuristic, update this mirror with it.
   */
  const HOST_AUTH_HEURISTIC = /\b(?:401|403)\b/u

  async function shimErrorBody(upstream: () => WorkBuddyChatResult): Promise<string> {
    const harness = await startShim(upstream)
    const response = await fetch(`${harness.shim.baseUrl()}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', authorization: `Bearer ${harness.shim.token()}` },
      body: JSON.stringify({ model: 'hy3', messages: [] }),
    })
    expect(response.ok).toBe(false)
    return await response.text()
  }

  it('shows the display message of a review rejection without a bare 403', async () => {
    const text = await shimErrorBody(() => ({
      ok: false,
      status: 403,
      kind: 'client',
      message: JSON.stringify({
        code: 11140,
        msg: 'request illegal',
        displayMsg: { zh: '内容未通过安全审核，请调整后重试。', en: 'The content did not pass the safety review.' },
      }),
    }))
    const body = JSON.parse(text) as { error: { message: string } }
    expect(body.error.message).toBe('workbuddy upstream client: 内容未通过安全审核，请调整后重试。')
    expect(HOST_AUTH_HEURISTIC.test(body.error.message)).toBe(false)
  })

  it('falls back to msg and keeps the status note for non-401/403 statuses', async () => {
    const text = await shimErrorBody(() => ({
      ok: false,
      status: 400,
      kind: 'client',
      message: JSON.stringify({ code: 11128, msg: 'Illegal API invocation from an unapproved channel' }),
    }))
    const body = JSON.parse(text) as { error: { message: string } }
    expect(body.error.message).toBe('workbuddy upstream client (http 400): Illegal API invocation from an unapproved channel')
  })

  it('keeps the 401 note for a marked dead session', async () => {
    const text = await shimErrorBody(() => ({
      ok: false,
      status: 401,
      kind: 'session_dead',
      message: 'Offline user session not found',
    }))
    const body = JSON.parse(text) as { error: { message: string } }
    expect(body.error.message).toContain('(http 401)')
    expect(HOST_AUTH_HEURISTIC.test(body.error.message)).toBe(true)
  })

  it('keeps the 401 note for a markerless 401, which classifies as session_dead', async () => {
    const text = await shimErrorBody(() => ({
      ok: false,
      status: 401,
      kind: 'session_dead',
      message: 'unauthorized in some novel wording',
    }))
    const body = JSON.parse(text) as { error: { message: string } }
    expect(body.error.message).toBe('workbuddy upstream session_dead (http 401): unauthorized in some novel wording')
    expect(HOST_AUTH_HEURISTIC.test(body.error.message)).toBe(true)
  })

  it('keeps an extracted display text that itself names 403, accepting the residue', async () => {
    // Known residue, pinned on purpose: when the upstream display text
    // itself contains the number ("HTTP 403: 受限"), the real text wins over
    // hiding the digits, and the host heuristic will still read it as AUTH.
    // Rewriting the digits would destroy genuine information; the fix for
    // this class belongs in the host's classifier, not here.
    const text = await shimErrorBody(() => ({
      ok: false,
      status: 403,
      kind: 'client',
      message: JSON.stringify({ code: 11140, msg: 'request illegal', displayMsg: { zh: 'HTTP 403：访问受限，请稍后重试' } }),
    }))
    const body = JSON.parse(text) as { error: { message: string } }
    expect(body.error.message).toBe('workbuddy upstream client: HTTP 403：访问受限，请稍后重试')
    expect(HOST_AUTH_HEURISTIC.test(body.error.message)).toBe(true)
  })

  it('hides the bare 403 from a markerless 403 business error even in raw fallback', async () => {
    const text = await shimErrorBody(() => ({
      ok: false,
      status: 403,
      kind: 'client',
      message: 'plain text refusal without json',
    }))
    const body = JSON.parse(text) as { error: { message: string } }
    expect(body.error.message).toBe('workbuddy upstream client: plain text refusal without json')
    expect(HOST_AUTH_HEURISTIC.test(body.error.message)).toBe(false)
  })
})

describe('upstream review answer that asks for a resend', () => {
  /**
   * The CN gateway declines a request with `400` and the wording
   * `请求被拦截，请重新发送` ("request intercepted, please resend"). The wording
   * itself invites another attempt, and a resend often passes, so the shim
   * retries a bounded number of times before failing the turn.
   *
   * These tests pin both halves: the invite is followed, and nothing else is.
   * A retry that fires on an ordinary 4xx would resend a request the upstream
   * has already judged impossible (an unknown model, a malformed body) and add
   * a second of latency to a failure that will not change.
   */
  const REVIEW_BODY = JSON.stringify({ displayMsg: { zh: '请求被拦截，请重新发送' } })

  /** Post one chat turn and return the response plus how many upstream calls it took. */
  async function send(upstream: () => WorkBuddyChatResult): Promise<{ status: number, calls: number, text: string }> {
    const harness = await startShim(upstream)
    const response = await fetch(`${harness.shim.baseUrl()}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', authorization: `Bearer ${harness.shim.token()}` },
      body: JSON.stringify({ model: 'hy3', messages: [{ role: 'user', content: 'hi' }] }),
    })
    const status = response.status
    const text = await response.text()
    return { status, calls: harness.upstreamBodies.length, text }
  }

  it('resends after a review rejection and reports the answer that finally arrives', async () => {
    let attempt = 0
    const { status, calls } = await send(() => {
      attempt += 1
      if (attempt < 2) return { ok: false, status: 400, kind: 'client', message: REVIEW_BODY }
      return {
        ok: true,
        response: new Response('data: {"choices":[{"delta":{"content":"ok"}}]}\n\ndata: [DONE]\n\n', {
          status: 200,
          headers: { 'Content-Type': 'text/event-stream' },
        }),
      }
    })
    expect(calls).toBe(2)
    expect(status).toBe(200)
  }, 15_000)

  it('gives up after the bounded number of resends', async () => {
    // Two retries after the first attempt: the loop must terminate on its own
    // rather than resending until something changes.
    const { status, calls, text } = await send(() => ({ ok: false, status: 400, kind: 'client', message: REVIEW_BODY }))
    expect(calls).toBe(3)
    expect(status).toBe(400)
    // The count is visible to the caller. Without it a blocked-after-retrying
    // failure reads exactly like a blocked-on-first-try one, and there is no way
    // to tell from the outside whether the resend ever happened.
    expect(text).toContain('3 attempts')
  }, 15_000)

  it('omits the attempt note when nothing was retried', async () => {
    const { text } = await send(() => ({
      ok: false,
      status: 400,
      kind: 'client',
      message: JSON.stringify({ msg: 'unknown model: nope' }),
    }))
    expect(text).not.toContain('attempts')
  })

  it('does not resend a rejection the upstream named with a code', async () => {
    // 「请求被拦截，请重新发送」 is the display text of several different
    // rejections. When one carries a code it has named the condition — `11128`
    // is the gateway refusing the channel, whether as a missing
    // conversation-channel header (issue #139) or as the later
    // "Illegal API invocation from an unapproved channel" — and resending the
    // same bytes cannot satisfy it, so each attempt is latency spent before the
    // error the user has to see anyway.
    const coded = JSON.stringify({
      code: 11128,
      msg: 'Illegal API invocation from an unapproved channel',
      displayMsg: { zh: '请求被拦截，请重新发送' },
    })
    const { status, calls, text } = await send(() => ({ ok: false, status: 400, kind: 'client', message: coded }))
    expect(calls).toBe(1)
    expect(status).toBe(400)
    // The code is what makes the failure diagnosable: without it this sentence
    // looks identical to a review answer that genuinely invited a resend.
    expect(text).toContain('11128')
    expect(text).toContain('unapproved channel')
  })

  it('leaves other error texts free of the code note', async () => {
    // Only the ambiguous sentence grows the code; everything else stays
    // byte-identical, because the host classifies these strings by their text.
    const { text } = await send(() => ({
      ok: false,
      status: 403,
      kind: 'client',
      message: JSON.stringify({ code: 11140, msg: 'request illegal', displayMsg: { zh: 'HTTP 403：访问受限，请稍后重试' } }),
    }))
    expect(text).not.toContain('11140')
  })

  it('does not resend an ordinary 400 that the wording never invited', async () => {
    const { status, calls } = await send(() => ({
      ok: false,
      status: 400,
      kind: 'client',
      message: JSON.stringify({ msg: 'unknown model: nope' }),
    }))
    expect(calls).toBe(1)
    expect(status).toBe(400)
  })

  it('does not resend when the status is not a 400, even with the same wording', async () => {
    // A dead session or exhausted credit will answer identically however many
    // times it is asked, and each ask may cost the user a real request.
    const { status, calls } = await send(() => ({ ok: false, status: 401, kind: 'session_dead', message: REVIEW_BODY }))
    expect(calls).toBe(1)
    expect(status).toBe(401)
  })
})
