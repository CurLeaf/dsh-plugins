/**
 * Unit tests for the pure retention planner.
 *
 * The planner only reads block metadata (attachment id, display name, bytes,
 * message order), so every case here is a plain occurrence list.
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'

import {
	DEFAULT_TARGET_BYTES,
	GATEWAY_BODY_CAP_BYTES,
	ADAPTER_IMAGE_BUDGET_BYTES,
	BODY_UTILIZATION,
	STRUCTURE_OVERHEAD_BYTES,
	collectImageOccurrences,
	estimateBase64Bytes,
	estimateTextBytes,
	imageBudgetTarget,
	planImageRetention,
} from '../lib/planner.js'

let nextSeq = 1

function image(overrides = {}) {
	const seq = overrides.seq ?? nextSeq++
	return {
		seq,
		imageIndex: overrides.imageIndex ?? 0,
		attachmentId: overrides.attachmentId ?? `sha256:${seq}-${overrides.imageIndex ?? 0}`,
		name: overrides.name,
		mediaType: 'image/png',
		bytes: overrides.bytes ?? 1024,
		width: 100,
		height: 100,
		origin: overrides.origin ?? 'tool',
		path: overrides.path,
		offloaded: overrides.offloaded ?? false,
	}
}

function reasonsFor(plan) {
	return plan.chosen.map((occurrence) => `${occurrence.seq}:${occurrence.imageIndex}:${occurrence.reason}`)
}

test('estimateBase64Bytes matches the adapter 4/3 expansion plus padding', () => {
	assert.equal(estimateBase64Bytes(0), 0)
	assert.equal(estimateBase64Bytes(3), 4)
	assert.equal(estimateBase64Bytes(1), 4)
	assert.equal(estimateBase64Bytes(1_500_000), Math.ceil(1_500_000 / 3) * 4)
})

test('a re-read attachment keeps only its newest occurrence', () => {
	const first = image({ attachmentId: 'sha256:same', name: 'shot.png' })
	const second = image({ attachmentId: 'sha256:same', name: 'shot.png' })
	const plan = planImageRetention([first, second])
	assert.deepEqual(plan.targets, [{ seq: first.seq, imageIndexes: [0] }])
	assert.deepEqual(reasonsFor(plan), [`${first.seq}:0:duplicate`])
	assert.equal(plan.chosen.length, 1)
})

test('superseded drafts keep only the newest version', () => {
	const older = image({ name: 'style.png', bytes: 2000 })
	const middle = image({ name: 'style.png', bytes: 3000 })
	const newest = image({ name: 'style.png', bytes: 4000 })
	const plan = planImageRetention([older, middle, newest])
	assert.deepEqual(reasonsFor(plan), [`${older.seq}:0:superseded-version`, `${middle.seq}:0:superseded-version`])
	assert.equal(plan.retainedBytes, 4000)
})

test('a single file read twice is deduplicated once, not also folded as a version', () => {
	const first = image({ attachmentId: 'sha256:dup', name: 'same.png' })
	const second = image({ attachmentId: 'sha256:dup', name: 'same.png' })
	const plan = planImageRetention([first, second])
	assert.deepEqual(reasonsFor(plan), [`${first.seq}:0:duplicate`])
})

test('budget trimming runs oldest-first until the estimated payload fits', () => {
	nextSeq = 1
	const images = [image({ bytes: 1_500_000 }), image({ bytes: 1_500_000 }), image({ bytes: 1_500_000 })]
	assert.ok(estimateBase64Bytes(4_500_000) > DEFAULT_TARGET_BYTES)
	const plan = planImageRetention(images)
	// Dropping the oldest 1.5 MB image leaves 3 MB raw (4 MB base64), which fits.
	assert.deepEqual(plan.targets, [{ seq: 1, imageIndexes: [0] }])
	assert.equal(plan.retainedBytes, 3_000_000)
	assert.ok(plan.retainedBase64Estimate <= plan.targetBytes)
	assert.equal(plan.overBudget, false)
})

test('the newest user message keeps its images until every tool image is gone', () => {
	nextSeq = 1
	const tools = Array.from({ length: 6 }, () => image({ bytes: 500_000 }))
	const ask = image({ bytes: 1_000_000, origin: 'user' })
	const plan = planImageRetention([...tools, ask])
	assert.ok(plan.chosen.every((occurrence) => occurrence.seq !== ask.seq))
	// Two 500 KB tool images go; the ask keeps its picture.
	assert.equal(plan.chosen.length, 2)
	assert.equal(plan.retainedBytes, 3_000_000)
})

test('minimumOffload honours the adapter contract even under budget', () => {
	nextSeq = 1
	const images = [image({ bytes: 1024 }), image({ bytes: 2048 }), image({ bytes: 4096 })]
	const plan = planImageRetention(images, { minimumOffload: 2 })
	assert.deepEqual(reasonsFor(plan), [`${images[0].seq}:0:adapter-required`, `${images[1].seq}:0:adapter-required`])
	assert.equal(plan.retainedBytes, 4096)
})

test('already offloaded occurrences are ignored and never planned again', () => {
	nextSeq = 1
	const gone = image({ offloaded: true, bytes: 9_000_000 })
	const kept = image({ bytes: 1000 })
	const plan = planImageRetention([gone, kept])
	assert.deepEqual(plan.targets, [])
	assert.equal(plan.retainedBytes, 1000)
})

test('images of one message group into a strictly increasing index list', () => {
	nextSeq = 1
	const images = [
		image({ seq: 4, imageIndex: 0, origin: 'user', bytes: 3_750_000 }),
		image({ seq: 4, imageIndex: 2, origin: 'user', bytes: 3_750_000 }),
	]
	const plan = planImageRetention(images)
	assert.deepEqual(plan.targets, [{ seq: 4, imageIndexes: [0, 2] }])
})

test('collectImageOccurrences reads attachment metadata and the result path', () => {
	const events = [
		{ seq: 1, type: 'user/message', data: { content: [{ type: 'text', text: 'hello' }] } },
		{
			seq: 2,
			type: 'tool/result',
			data: {
				message: {
					content: [
						{ type: 'text', text: '<path>/tmp/draft.png</path>\n<type>image</type>\n<content>\nimage/png image, 2200x548 px, 1152414 bytes' },
						{ type: 'image', attachment: { attachmentId: 'sha256:a', name: 'draft.png', mediaType: 'image/png', bytes: 1_152_414, width: 2200, height: 548 } },
						{ type: 'image', attachment: { attachmentId: 'sha256:b', name: 'draft.png', mediaType: 'image/png', bytes: 10, width: 1, height: 1 }, offloaded: true },
					],
				},
			},
		},
	]
	const session = {
		surface: { nodes: [1, 2] },
		eventAt(seq) {
			return events.find((event) => event.seq === seq)
		},
		deriveEventMessage(event) {
			return event.data.message ?? event.data
		},
	}
	const occurrences = collectImageOccurrences(session)
	assert.equal(occurrences.length, 2)
	assert.deepEqual(occurrences[0], {
		seq: 2,
		imageIndex: 0,
		attachmentId: 'sha256:a',
		name: 'draft.png',
		mediaType: 'image/png',
		bytes: 1_152_414,
		width: 2200,
		height: 548,
		origin: 'tool',
		path: '/tmp/draft.png',
		offloaded: false,
	})
	assert.equal(occurrences[1].imageIndex, 1)
	assert.equal(occurrences[1].offloaded, true)
	assert.equal(occurrences[1].path, '/tmp/draft.png')
})

test('imageBudgetTarget shrinks as history text grows', () => {
	assert.equal(imageBudgetTarget(0), Math.floor(ADAPTER_IMAGE_BUDGET_BYTES * 0.95))
	const usable = Math.floor(GATEWAY_BODY_CAP_BYTES * BODY_UTILIZATION)
	const textBytes = usable - STRUCTURE_OVERHEAD_BYTES - Math.floor(ADAPTER_IMAGE_BUDGET_BYTES * 0.95) + 1
	assert.ok(imageBudgetTarget(textBytes) < imageBudgetTarget(0))
	assert.ok(imageBudgetTarget(10_000_000) >= 0)
})

test('estimateTextBytes sums message text, tool arguments and result text', () => {
	nextSeq = 1
	const session = {
		surface: { nodes: [1, 2, 3] },
		events: new Map([
			[1, { seq: 1, type: 'user/message', data: { content: [{ type: 'text', text: 'hello' }] } }],
			[2, { seq: 2, type: 'tool/call', data: { arguments: { path: '/tmp/a.png' } } }],
			[3, { seq: 3, type: 'assistant/message', data: { content: [{ type: 'thinking', thinking: 'abc' }] } }],
		]),
		eventAt(seq) {
			return this.events.get(seq)
		},
		deriveEventMessage(event) {
			return event.data
		},
	}
	assert.equal(estimateTextBytes(session), 5 + Buffer.byteLength(JSON.stringify({ path: '/tmp/a.png' })) + 3)
})
