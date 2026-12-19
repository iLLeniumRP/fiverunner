import { describe, expect, it } from 'vitest'

import { createResource } from './helpers.ts'

describe('json', () => {
  it('writes integers whole, as the 64-bit builds of FiveM do', async () => {
    const res = await createResource()
    res.run(`print(json.encode(1000000000000), json.encode(3000000000), json.encode(-3000000000))
print(json.encode({ id = math.maxinteger }), json.decode(json.encode(1000000000000)) == 1000000000000)`)
    expect(res.take()).toBe(
      '1000000000000\t3000000000\t-3000000000\n{"id":9223372036854775807}\ttrue\n',
    )
  })
})
