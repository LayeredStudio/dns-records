import { getDnsRecords } from './get-dns-records.js'
import { subdomainsRecords } from './subdomains.js'
import { validatedDomain } from './utils.js'

/** The type of a DnsRecord */
export type DnsRecordType = 'A' | 'NS' | 'CNAME' | 'SOA' | 'PTR' | 'MX' | 'TXT' | 'SIG' | 'KEY' | 'AAAA' | 'SRV' | 'NAPTR' | 'DS' | 'DNSKEY' | 'CAA'

/** DNS Record object, with type, ttl and value */
export interface DnsRecord {
	/** Fully qualified domain name (example.com, mail.google.com, analytics.x.com) */
	name: string
	/** Record type: A, AAAA, CNAME, MX, TXT, etc. */
	type: DnsRecordType
	/** Time to live (in seconds) for this record */
	ttl: number
	/** Record data: IP for A or AAAA, fqdn for CNAME, etc */
	data: string
}

/** Options for discovering DNS records. */
export type GetAllDnsRecordsOptions = {
	/** Which DNS resolver to use for DNS lookup. */
	resolver?: 'cloudflare-dns' | 'google-dns' | 'node-dns' | 'node-dig' | 'deno-dns'
	/** Check for common subdomains from built-in list. `true` by default */
	commonSubdomainsCheck?: boolean
	/** List of extra subdomains to check for */
	subdomains?: string[]
}

/**
 * Discover all DNS records for a domain name and stream each record as a text line.
 * 
 * @param domain Valid domain name, without subdomain or protocol.
 * @param options Options for DNS resolver, extra subdomains to check, etc.
 * @returns ReadableStream of DNS records.
 */
export function getAllDnsRecordsStream(domain: string, options?: GetAllDnsRecordsOptions): ReadableStream {
	domain = validatedDomain(domain)

	const encoder = new TextEncoder()
	const { readable, writable } = new TransformStream<Uint8Array, Uint8Array>()
	const writer = writable.getWriter()
	const emitted = new Set<string>()
	const scheduled = new Set<string>()
	const pending: string[] = []
	let cancelled = false
	writer.closed.catch(() => { cancelled = true })

	const schedule = (value: string) => {
		const name = value.toLowerCase().replace(/\.$/, '')
		if (name.endsWith(`.${domain}`) && !scheduled.has(name)) {
			scheduled.add(name)
			pending.push(name)
		}
	}

	for (const label of options?.subdomains ?? []) {
		if (label) schedule(`${label}.${domain}`)
	}
	if (options?.commonSubdomainsCheck ?? true) {
		for (const label of subdomainsRecords) schedule(`${label}.${domain}`)
	}

	const sendRecords = async (records: DnsRecord[]) => {
		for (const record of records) {
			const name = record.name.toLowerCase().replace(/\.$/, '')
			if (name !== domain && !name.endsWith(`.${domain}`)) continue

			const hash = JSON.stringify([name, record.type, record.data])
			if (emitted.has(hash)) continue
			emitted.add(hash)

			if (record.type === 'NS' || record.type === 'CNAME') {
				schedule(record.data)
			} else if (record.type === 'MX') {
				const exchange = record.data.split(/\s+/)[1]
				if (exchange) schedule(exchange)
			} else if (record.type === 'TXT' && record.data.includes('v=spf1')) {
				for (const term of record.data.split(/\s+/)) {
					if (/^(include|a|mx):/.test(term)) schedule(term.slice(term.indexOf(':') + 1))
				}
			}

			await writer.write(encoder.encode([name, record.ttl, 'IN', record.type, record.data].join('\t')))
		}
	}

	const lookup = async (name: string, type?: DnsRecordType) => {
		// Optional lookups can fail independently. Keep the successful answers.
		const records = await getDnsRecords(name, type, options?.resolver).catch(() => [])
		if (!cancelled) await sendRecords(records)
	}

	const discover = async () => {
		const ns = await getDnsRecords(domain, 'NS', options?.resolver)
		if (cancelled || !ns.length) return
		await sendRecords(ns)

		const types: DnsRecordType[] = ['SOA', 'A', 'AAAA', 'MX', 'TXT']
		await Promise.all(types.map(type => lookup(domain, type)))

		// Each batch finishes scheduling its CNAME targets before we check for more work.
		while (!cancelled && pending.length) {
			await Promise.all(pending.splice(0).map(name => lookup(name)))
		}
	}

	void discover()
		.then(() => writer.close())
		.catch(error => writer.abort(error))

	return readable
}

/**
 * Discover all DNS records for a domain name and return an array of records.
 * 
 * @param domain Valid domain name.
 * @param options Options for DNS resolver, extra subdomains to check, etc.
 * @returns Array of all `DnsRecord` discovered for the domain, with wildcard record added.
 * 
 * @example Get all DNS records for example.com with best-for-runtime DNS resolver
 * ```js
 * import { getAllDnsRecords } from '@layered/dns-records'
 * 
 * const records = await getAllDnsRecords('example.com')
 * ```
 * 
 * @example Get all DNS records from `cloudflare-dns` DNS resolver
 * ```js
 * import { getAllDnsRecords } from '@layered/dns-records'
 * 
 * const records = await getAllDnsRecords('example.com', {
 *   resolver: 'cloudflare-dns',
 * })
 * ```
 */
export async function getAllDnsRecords(domain: string, options?: GetAllDnsRecordsOptions): Promise<DnsRecord[]> {
	const records: DnsRecord[] = []
	const dnsRecordsStream = getAllDnsRecordsStream(domain, options)

	const reader = dnsRecordsStream.getReader();

	return new Promise((resolve, reject) => {
		const read = () => {
			reader.read().then(({done, value}) => {
				if (done) {
					resolve(detectWildcardRecords(domain, records))
				} else {
					records.push(parseDnsRecord(value))
					read()
				}
			}).catch(reject)
		}
	
		read();
	})
}

/**
 * Parse a DNS record string into a DnsRecord object.
 * 
 * @param record DNS record string.
 * @returns `DnsRecord` object.
 */
export function parseDnsRecord(record: string|Uint8Array): DnsRecord {
	if (record instanceof Uint8Array) {
		record = new TextDecoder().decode(record)
	}

	const parts = record.split('\t')

	if (parts.length < 5 || parts[2] !== 'IN') {
		throw new Error(`Invalid DNS record: ${record}`)
	}

	return {
		name: String(parts[0]),
		ttl: Number(parts[1]),
		type: String(parts[3]) as DnsRecordType,
		data: parts.slice(4).join('\t'),
	}
}

/**
 * Detect wildcard DNS records and return a new array with the wildcard record added.
 * 
 * @param domain Domain name.
 * @param records Array of DNS records.
 * @param percent Percentage of records with the same data to consider a wildcard.
 * @returns Array of DNS records with wildcard records grouped as `*.domain`.
 */
export function detectWildcardRecords(domain: string, records: DnsRecord[], percent = 0.15): DnsRecord[] {
	const sameDataGroup: { [key: string]: number } = {}
	const wildcardsFound: string[] = []

	records.forEach(record => {
		if (['A', 'AAAA', 'CNAME'].includes(record.type)) {
			const key = `${record.type}-${record.data}`
			sameDataGroup[key] ||= 0
			sameDataGroup[key]++
		}
	})

	const recordsWithWildcard: DnsRecord[] = []

	records.forEach(record => {
		if (['A', 'AAAA', 'CNAME'].includes(record.type)) {
			const key = `${record.type}-${record.data}`
			const sameData = sameDataGroup[key] || 0
			const recordTypeLength = records.filter(r => r.type === record.type).length

			// ?? make the formula easier to understand, already don't know how it works
			if (sameData / recordTypeLength < percent || recordTypeLength < subdomainsRecords.length / 2) {
				recordsWithWildcard.push(record)
			} else if (!wildcardsFound.includes(key)) {
				wildcardsFound.push(key)
				recordsWithWildcard.push({
					...record,
					name: `*.${domain}`,
				})
			}
		} else {
			recordsWithWildcard.push(record)
		}
	})

	return recordsWithWildcard
}

export { getDnsRecords }
