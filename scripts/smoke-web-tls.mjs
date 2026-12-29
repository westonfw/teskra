import { request } from 'node:https'
import { once } from 'node:events'
import assert from 'node:assert/strict'
import { runWebFixture } from './web-fixture.mjs'

await runWebFixture(
  undefined,
  async ({ host, origin, ca }) => {
    let cookie = ''
    async function post(method, data, headers = {}) {
      const req = request(origin + '/api/' + method, {
        ca,
        agent: false,
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Cookie: cookie,
          Origin: origin,
          'X-Teskra-Version': '1',
          ...headers,
        },
      })
      req.end(JSON.stringify(data))
      const [res] = await once(req, 'response')
      const done = once(res, 'end')
      res.resume()
      await done
      return res
    }
    const auth = await post('pair', { code: host.pair('read') })
    assert.equal(auth.statusCode, 200)
    const grant = auth.headers['set-cookie'][0]
    for (const flag of ['__Host-teskra=', 'HttpOnly', 'Secure', 'Path=/', 'SameSite=Strict'])
      assert.ok(grant.includes(flag))
    cookie = grant.split(';')[0]
    assert.equal((await post('state', {})).statusCode, 200)
    assert.equal((await post('state', {}, { Origin: 'https://untrusted.invalid' })).statusCode, 403)
    assert.equal((await post('state', {}, { 'X-Teskra-Version': '2' })).statusCode, 426)
    assert.equal(
      (
        await post('command', {
          sessionId: 's',
          epoch: 1,
          operationId: 'op',
          type: 'reply',
          turnId: 't',
          requestId: 'r',
          allow: true,
        })
      ).statusCode,
      403,
    )
    const stream = request(origin + '/api/events', {
      ca,
      agent: false,
      headers: { Origin: origin, Cookie: cookie },
    })
    stream.end()
    const [res] = await once(stream, 'response')
    assert.equal(res.statusCode, 200)
    res.resume()
    const done = once(res, 'end', { signal: globalThis.AbortSignal.timeout(5000) })
    host.revoke(host.devices()[0].id)
    await done
    assert.equal((await post('state', {})).statusCode, 401)
    const control = await post('pair', { code: host.pair('control') })
    assert.equal(control.statusCode, 200)
    cookie = control.headers['set-cookie'][0].split(';')[0]
    assert.equal((await post('projectPickDirectory', {})).statusCode, 403)
    assert.equal(
      (
        await post('projectGrant', {
          action: 'allow',
          path: '/example',
          remember: true,
          confirm: true,
        })
      ).statusCode,
      403,
    )
    console.log('HTTPS pairing, role, version, origin and SSE revocation passed.')
  },
  true,
)
