import { describe, expect, it } from 'vitest'
import { withCors } from '../src/cors'

describe('terms-of-service link header', () => {
  it('is added to responses, including ones with immutable headers', () => {
    const request = new Request('https://api.custosprotocol.com/stats')
    for (const response of [new Response('{}'), Response.redirect('https://custosprotocol.com/', 302)]) {
      const out = withCors(request, response)
      expect(out.headers.get('Link')).toBe('<https://custosprotocol.com/terms>; rel="terms-of-service"')
    }
  })
})
