import { strict as assert } from 'node:assert'
import { promises as dns } from 'node:dns'
import { test } from 'node:test'
import { getAllDnsRecords, getDnsRecords, parseDnsRecord } from './index.js'

const domain = 'example.com'
const options = { resolver: 'google-dns', commonSubdomainsCheck: false } as const
const ns = { name: domain, TTL: 60, type: 2, data: 'ns.example.net.' }
const address = { name: domain, TTL: 60, type: 1, data: '192.0.2.1' }
const answer = (...Answer: typeof ns[]) => Response.json({ Status: 0, Answer })

for (const resolver of ['google-dns', 'cloudflare-dns']) {
	test(`${resolver} separates negative answers from resolver errors`, async t => {
		let Status = 0
		t.mock.method(globalThis, 'fetch', async () => Response.json({
			Status, Authority: [{ ...ns, type: 6 }],
		}))
		const lookup = () => getDnsRecords(domain, 'TXT', resolver)
		assert.deepEqual(await lookup(), [])
		Status = 3
		assert.deepEqual(await lookup(), [])
		Status = 2
		await assert.rejects(lookup(), /RCODE 2/)
		Status = 5
		await assert.rejects(lookup(), /RCODE 5/)
	})
}

test('initial resolver failure rejects discovery', { timeout: 1000 }, async t => {
	t.mock.method(globalThis, 'fetch', async () => new Response(null, { status: 503 }))
	await assert.rejects(getAllDnsRecords(domain, options), /503/)
})

test('failed apex and subdomain lookups still allow other records to finish', { timeout: 1000 }, async t => {
	t.mock.method(globalThis, 'fetch', async (url: URL) => {
		switch (url.searchParams.get('type')) {
			case 'NS': return answer(ns)
			case 'A': return answer(address)
			default: throw new Error('offline')
		}
	})
	const records = await getAllDnsRecords(domain, { ...options, subdomains: ['www'] })
	assert.deepEqual(records.map(record => record.type), ['NS', 'A'])
})

test('follows the last CNAME, stops cycles and excludes unrelated suffixes', { timeout: 1000 }, async t => {
	const queries: string[] = []
	t.mock.method(globalThis, 'fetch', async (url: URL) => {
		if (url.searchParams.get('type') === 'NS') return answer(ns)
		if (url.searchParams.has('type')) return answer()
		const name = url.searchParams.get('name')!
		queries.push(name)
		if (name === 'www.example.com') {
			return answer({ name, TTL: 60, type: 5, data: 'Next.Example.Com.' }, { ...address, name: 'notexample.com.' })
		}
		return answer({ name: 'Next.Example.Com.', TTL: 60, type: 5, data: 'WWW.example.com.' })
	})
	const records = await getAllDnsRecords(domain, { ...options, subdomains: ['www', 'WWW'] })
	assert.deepEqual(queries, ['www.example.com', 'next.example.com'])
	assert.deepEqual(records.map(record => record.name), [domain, ...queries])
})

test('TXT chunks preserve existing whitespace without adding separators', async t => {
	t.mock.method(dns, 'resolveTxt', async () => [['abc', 'def'], ['one ', 'two']])
	const records = await getDnsRecords(domain, 'TXT', 'node-dns')
	assert.deepEqual(records.map(record => record.data), ['abcdef', 'one two'])
	assert.equal(parseDnsRecord('example.com\t60\tIN\tTXT\tone\ttwo').data, 'one\ttwo')
})
