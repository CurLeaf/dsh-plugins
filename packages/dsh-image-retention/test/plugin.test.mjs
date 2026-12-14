/**
 * Host-side behaviour tests: the planner is wired into `agent/pre-step`
 * (proactive, before the request is built) and into the two error waterfalls
 * (reactive fallback). The base projection is replaced, so replay must apply
 * the same durable `image/offload` marks.
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'

import { apply, imageRetentionProjection } from '../lib/index.js'

const IMAGE_OFFLOAD = 'image/offload'

function createContext() {
	const handlers = new Map()
	const projections = []
	const warnings = []
	const ctx = {
		sessions: {
			registerMessageProjection(projection) {
				projections.push(projection)
			},
		},
		on(event, listener) {
			handlers.set(event, listener)
		},
		logger: {
			debug() {},
			warn(...args) {
				warnings.push(args.join(' '))
			},
		},
	}
	return { ctx, handlers, projections, warnings }
}

let nextSeq = 100

function attachment(id, name, bytes) {
	return { attachmentId: id, name, bytes, mediaType: 'image/png', width: 10, height: 10 }
}

function toolEvent({ id = `sha256:tool-${nextSeq}`, name = `shot-${nextSeq}.png`, bytes = 1024, path = `/tmp/${name}` } = {}) {
	const seq = nextSeq++
	return {
		seq,
		type: 'tool/result',
		data: {
			message: {
				toolCallId: `call-${seq}`,
				content: [
					{ type: 'text', text: `<path>${path}</path>\n<type>image</type>\n<content>\nimage/png image, 10x10 px, ${bytes} bytes` },
					{ type: 'image', attachment: attachment(id, name, bytes) },
				],
			},
		},
	}
}

function userEvent({ images = [] } = {}) {
	const seq = nextSeq++
	return {
		seq,
		type: 'user/message',
		data: {
			content: [{ type: 'text', text: 'look at these' }, ...images.map((image) => ({ type: 'image', attachment: attachment(image.id, image.name, image.bytes) }))],
		},
	}
}

class FakeSession {
	constructor(events) {
		this.events = events
		this.appended = []
		this.surface = { nodes: events.map((event) => event.seq) }
	}

	eventAt(seq) {
		return this.events.find((event) => event.seq === seq)
	}

	deriveEventMessage(event) {
		return event.type === 'tool/result' ? event.data.message : event.data
	}

	contentOf(event) {
		return event.type === 'tool/result' ? event.data.message.content : event.data.content
	}

	append(type, data) {
		this.appended.push({ type, data })
		for (const target of data.targets ?? []) {
			const event = this.eventAt(target.seq)
			let imageIndex = 0
			for (const block of this.contentOf(event)) {
				if (block.type !== 'image') continue
				if (target.imageIndexes.includes(imageIndex)) block.offloaded = true
				imageIndex += 1
			}
		}
	}
}

test('pre-step prunes the request before it is built', () => {
	nextSeq = 100
	const big = toolEvent({ bytes: 4_000_000, name: 'big.png' })
	const small = toolEvent({ bytes: 200_000, name: 'small.png' })
	const session = new FakeSession([big, small])
	const { ctx, handlers } = createContext()
	apply(ctx)
	const result = handlers.get('agent/pre-step')({ agent: { session }, signal: {} }, () => 'entered')
	assert.equal(result, 'entered')
	assert.equal(session.appended.length, 1)
	assert.equal(session.appended[0].type, IMAGE_OFFLOAD)
	assert.deepEqual(session.appended[0].data.targets, [{ seq: big.seq, imageIndexes: [0] }])
})

test('the next pre-step is a no-op once the decision is recorded', () => {
	nextSeq = 100
	const first = toolEvent({ bytes: 4_000_000, name: 'a.png' })
	const second = toolEvent({ bytes: 200_000, name: 'b.png' })
	const session = new FakeSession([first, second])
	const { ctx, handlers } = createContext()
	apply(ctx)
	const preStep = handlers.get('agent/pre-step')
	preStep({ agent: { session }, signal: {} }, () => 'entered')
	preStep({ agent: { session }, signal: {} }, () => 'entered')
	assert.equal(session.appended.length, 1)
})

test('a re-read image is offloaded at its older occurrence', () => {
	nextSeq = 100
	const first = toolEvent({ id: 'sha256:same', name: 'same.png', bytes: 10 })
	const second = toolEvent({ id: 'sha256:same', name: 'same.png', bytes: 10 })
	const session = new FakeSession([first, second])
	const { ctx, handlers } = createContext()
	apply(ctx)
	handlers.get('agent/pre-step')({ agent: { session }, signal: {} }, () => 'entered')
	assert.deepEqual(session.appended[0].data.targets, [{ seq: first.seq, imageIndexes: [0] }])
})

test('request-error offloads and asks for a retry', async () => {
	nextSeq = 100
	const first = toolEvent({ bytes: 100, name: 'one.png' })
	const second = toolEvent({ bytes: 100, name: 'two.png' })
	const session = new FakeSession([first, second])
	const { ctx, handlers } = createContext()
	apply(ctx)
	const action = await handlers.get('agent/request-error')(
		{ agent: { session }, failure: { code: 'IMAGE_OFFLOAD_REQUIRED', offloadImages: 1 }, signal: { aborted: false } },
		() => undefined,
	)
	assert.deepEqual(action, { kind: 'retry' })
	assert.equal(session.appended.length, 1)
})

test('request-error passes unrelated failures through', () => {
	nextSeq = 100
	const session = new FakeSession([toolEvent({ bytes: 100, name: 'one.png' })])
	const { ctx, handlers } = createContext()
	apply(ctx)
	let continued = false
	handlers.get('agent/request-error')({ agent: { session }, failure: { code: 'INVALID_REQUEST' }, signal: { aborted: false } }, () => {
		continued = true
	})
	assert.equal(continued, true)
	assert.equal(session.appended.length, 0)
})

test('summary-error offloads the summarized range and swallows the failure', () => {
	nextSeq = 100
	const first = toolEvent({ bytes: 100, name: 'one.png' })
	const second = toolEvent({ bytes: 100, name: 'two.png' })
	const session = new FakeSession([first, second])
	const { ctx, handlers } = createContext()
	apply(ctx)
	const handled = handlers.get('compaction/summary-error')(
		{
			session,
			sourceEventSeqs: [first.seq, second.seq],
			error: { code: 'IMAGE_OFFLOAD_REQUIRED', failure: { offloadImages: 1 } },
			signal: { throwIfAborted() {} },
		},
		() => false,
	)
	assert.equal(handled, true)
	assert.equal(session.appended.length, 1)
	assert.deepEqual(session.appended[0].data.targets, [{ seq: first.seq, imageIndexes: [0] }])
})

test('the projection applies a durable decision on replay', () => {
	nextSeq = 100
	const source = toolEvent({ bytes: 100, name: 'one.png' })
	const context = {
		nodes: [source.seq],
		baseSeq: source.seq,
		events: [source],
		messages: new Map(),
	}
	const projected = imageRetentionProjection.project({ type: IMAGE_OFFLOAD, data: { targets: [{ seq: source.seq, imageIndexes: [0] }] } }, context)
	assert.equal(projected.get(source.seq).content[1].offloaded, true)
	assert.throws(
		() => imageRetentionProjection.project({ type: IMAGE_OFFLOAD, data: { targets: [{ seq: source.seq, imageIndexes: [0] }, { seq: source.seq, imageIndexes: [0] }] } }, context),
		/duplicate target seq/,
	)
})

test('a foreign projection owner falls back to appending the shared event', () => {
	nextSeq = 100
	const first = toolEvent({ id: 'sha256:same', name: 'same.png', bytes: 10 })
	const second = toolEvent({ id: 'sha256:same', name: 'same.png', bytes: 10 })
	const session = new FakeSession([first, second])
	const { ctx, handlers, warnings } = createContext()
	ctx.sessions.registerMessageProjection = () => {
		throw new Error('session message projection "image/offload" is already registered')
	}
	apply(ctx)
	assert.equal(warnings.length, 1)
	handlers.get('agent/pre-step')({ agent: { session }, signal: {} }, () => 'entered')
	assert.deepEqual(session.appended[0].data.targets, [{ seq: first.seq, imageIndexes: [0] }])
})

test('newest user-message images are only trimmed as a last resort', () => {
	nextSeq = 100
	const tools = Array.from({ length: 6 }, (_, index) => toolEvent({ bytes: 500_000, name: `tool-${index}.png` }))
	const ask = userEvent({ images: [{ id: 'sha256:ask', name: 'ask.png', bytes: 1_000_000 }] })
	const session = new FakeSession([...tools, ask])
	const { ctx, handlers } = createContext()
	apply(ctx)
	handlers.get('agent/pre-step')({ agent: { session }, signal: {} }, () => 'entered')
	const offloadedSeqs = new Set(session.appended[0].data.targets.map((target) => target.seq))
	assert.equal(offloadedSeqs.has(ask.seq), false)
	assert.equal(offloadedSeqs.size, 1)
})
