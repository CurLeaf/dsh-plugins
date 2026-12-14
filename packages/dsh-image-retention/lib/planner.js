/**
 * Pure retention planning for request images.
 *
 * Every admitted image is re-serialized into every later request, so history
 * growth is images x turns: reading the same screenshot twice, or generating a
 * new draft under the same file name, permanently inflates both prompt tokens
 * and the request body. The planner decides, purely from block metadata, which
 * retained occurrences to omit:
 *
 * 1. duplicates — an attachment admitted more than once keeps its newest
 *    occurrence (re-reading a file re-admits identical bytes);
 * 2. superseded drafts — occurrences sharing a display name keep the newest
 *    one; a tool result placeholder carries the old path, so the model can
 *    still re-read a draft it actually needs;
 * 3. budget — whatever remains is trimmed oldest-first until the estimated
 *    base64 payload fits the inline image budget, with the newest user
 *    message's images trimmed last.
 *
 * The base64 estimate is `ceil(bytes / 3) * 4` (4/3 of raw bytes plus
 * padding), an upper bound: the adapter re-encodes each occurrence at or below
 * its admitted size.
 */

/** Hard ceiling the gateway enforces on the whole request body (measured with Expect: 100-continue). */
export const GATEWAY_BODY_CAP_BYTES = 6_291_456

/**
 * The `llm-deepseek` route's `maxInlineRequestImageBytes`, i.e. the base64 image
 * payload above which the adapter itself rejects the request. Keep in sync with
 * the profile patch; the planner must never plan past it, or the adapter fails
 * before the gateway does.
 */
export const ADAPTER_IMAGE_BUDGET_BYTES = 5 * 1024 * 1024

/** Fraction of the gateway body cap a planned request may occupy, leaving a 413 safety margin. */
export const BODY_UTILIZATION = 0.9

/** Room kept for tool schemas, system scaffolding and JSON framing on top of history text. */
export const STRUCTURE_OVERHEAD_BYTES = 256 * 1024

/** Conservative target when the caller cannot measure history text (adapter-error fallbacks). */
export const DEFAULT_TARGET_BYTES = Math.floor(ADAPTER_IMAGE_BUDGET_BYTES * 0.85)

/**
 * Compute the image base64 budget for one request: what the gateway still
 * accepts after the measured history text and the structural overhead, capped
 * by what the adapter accepts and by a small headroom below it.
 *
 * @param textBytes - measured UTF-8 bytes of the request's text content.
 */
export function imageBudgetTarget(textBytes = 0) {
	const usable = Math.floor(GATEWAY_BODY_CAP_BYTES * BODY_UTILIZATION)
	return Math.max(0, Math.min(usable - Math.max(0, textBytes) - STRUCTURE_OVERHEAD_BYTES, Math.floor(ADAPTER_IMAGE_BUDGET_BYTES * 0.95)))
}

/** Escape hatch: an occurrence marked offloaded by an earlier decision is never planned again. */
export function isRetained(occurrence) {
	return occurrence.offloaded !== true
}

/** Estimated base64 payload of one occurrence, matching the adapter's 4/3 expansion plus padding. */
export function estimateBase64Bytes(bytes) {
	return Math.ceil((bytes ?? 0) / 3) * 4
}

/** Compare occurrences in request order: oldest message first, then first image first. */
export function compareOccurrences(left, right) {
	return left.seq - right.seq || left.imageIndex - right.imageIndex
}

/**
 * Collect retained and offloaded image occurrences from a surface.
 *
 * @param session - live session; `eventAt`, `deriveEventMessage` and `surface` are used.
 * @param seqs - surface node seqs in request order (`session.surface.nodes` by default).
 * @returns occurrences carrying message identity, attachment metadata and the `<path>` the
 *          tool result introduced, in request order.
 */
export function collectImageOccurrences(session, seqs = session.surface.nodes) {
	const occurrences = []
	const pathPattern = /<path>([^<]*)<\/path>/g
	for (const seq of seqs) {
		const event = session.eventAt(seq)
		if (event === undefined || event === null) continue
		if (event.type !== 'user/message' && event.type !== 'tool/result') continue
		const message = session.deriveEventMessage(event)
		if (message === undefined || message === null || !Array.isArray(message.content)) continue
		let currentPath
		let imageIndex = 0
		for (const block of message.content) {
			if (block.type === 'text') {
				const text = String(block.text ?? '')
				pathPattern.lastIndex = 0
				let match
				let last
				while ((match = pathPattern.exec(text)) !== null) last = match[1]
				if (last !== undefined) currentPath = last
				continue
			}
			if (block.type !== 'image') continue
			const attachment = block.attachment
			occurrences.push({
				seq,
				imageIndex: imageIndex++,
				attachmentId: attachment?.attachmentId,
				name: attachment?.name,
				mediaType: attachment?.mediaType,
				bytes: attachment?.bytes ?? 0,
				width: attachment?.width,
				height: attachment?.height,
				origin: event.type === 'user/message' ? 'user' : 'tool',
				path: currentPath,
				offloaded: block.offloaded === true,
			})
		}
	}
	return occurrences
}

/**
 * Measure the UTF-8 size of the history text that rides along with the images:
 * message text, thinking, tool-call arguments and tool-result text.
 *
 * @param session - live session; `surface.nodes`, `eventAt` and `deriveEventMessage` are used.
 */
export function estimateTextBytes(session) {
	let total = 0
	for (const seq of session.surface.nodes) {
		const event = session.eventAt(seq)
		if (event === undefined || event === null) continue
		if (event.type === 'tool/call') {
			total += Buffer.byteLength(JSON.stringify(event.data?.arguments ?? null) ?? '', 'utf8')
			continue
		}
		if (event.type !== 'user/message' && event.type !== 'tool/result' && event.type !== 'assistant/message') continue
		const message = event.type === 'assistant/message' ? event.data : session.deriveEventMessage(event)
		if (message === undefined || message === null || !Array.isArray(message.content)) continue
		for (const block of message.content) {
			if (block.type === 'text') total += Buffer.byteLength(String(block.text ?? ''), 'utf8')
			else if (block.type === 'thinking') total += Buffer.byteLength(String(block.thinking ?? ''), 'utf8')
			else if (block.type === 'tool_use') total += Buffer.byteLength(JSON.stringify(block.input ?? null) ?? '', 'utf8')
		}
	}
	return total
}

/**
 * Order occurrences for budget trimming: oldest tool evidence first, then the
 * user's own older uploads, then the newest user message last so the current
 * ask keeps its pictures as long as possible.
 */
export function budgetTrimOrder(occurrences) {
	const latestUserSeq = occurrences.reduce((newest, occurrence) => (occurrence.origin === 'user' ? Math.max(newest, occurrence.seq) : newest), -1)
	return occurrences
		.filter(isRetained)
		.map((occurrence) => (occurrence.origin === 'user' && occurrence.seq === latestUserSeq ? { occurrence, deferred: 1 } : { occurrence, deferred: 0 }))
		.sort((left, right) => left.deferred - right.deferred || compareOccurrences(left.occurrence, right.occurrence))
		.map((entry) => entry.occurrence)
}

/**
 * Decide which retained occurrences to omit.
 *
 * @param occurrences - collected occurrences (request order); offloaded ones are ignored.
 * @param options - planning knobs; see the exported defaults.
 * @returns `targets` for the `image/offload` event, the per-occurrence decisions, and the
 *          estimated retained payload for tests and logging.
 */
export function planImageRetention(occurrences, options = {}) {
	const targetBytes = options.targetBytes ?? (options.maxRequestImageBytes === undefined ? DEFAULT_TARGET_BYTES : Math.floor(options.maxRequestImageBytes * (options.safetyRatio ?? 0.85)))
	const foldDuplicates = options.foldDuplicates ?? true
	const foldSupersededVersions = options.foldSupersededVersions ?? true
	const minimumOffload = options.minimumOffload ?? 0

	const decisions = new Map()
	const decide = (occurrence, reason) => {
		if (decisions.has(occurrence)) return
		decisions.set(occurrence, reason)
	}

	const retained = occurrences.filter(isRetained)

	if (foldDuplicates) {
		const byAttachment = new Map()
		for (const occurrence of retained) {
			const bucket = byAttachment.get(occurrence.attachmentId)
			if (bucket === undefined) byAttachment.set(occurrence.attachmentId, [occurrence])
			else bucket.push(occurrence)
		}
		for (const bucket of byAttachment.values()) {
			for (const older of bucket.slice(0, -1)) decide(older, 'duplicate')
		}
	}

	if (foldSupersededVersions) {
		const byName = new Map()
		for (const occurrence of retained) {
			if (decisions.has(occurrence)) continue
			if (typeof occurrence.name !== 'string' || occurrence.name === '') continue
			const key = occurrence.name.toLowerCase()
			const bucket = byName.get(key)
			if (bucket === undefined) byName.set(key, [occurrence])
			else bucket.push(occurrence)
		}
		// Only a family of distinct attachments under one name is a version chain;
		// a single file read twice is already covered by the duplicate rule.
		for (const bucket of byName.values()) {
			if (new Set(bucket.map((occurrence) => occurrence.attachmentId)).size < 2) continue
			for (const older of bucket.slice(0, -1)) decide(older, 'superseded-version')
		}
	}

	let retainedBytes = 0
	for (const occurrence of retained) {
		if (!decisions.has(occurrence)) retainedBytes += occurrence.bytes
	}
	const overBudget = () => estimateBase64Bytes(retainedBytes) > targetBytes

	const trimOrder = budgetTrimOrder(occurrences)
	for (const occurrence of trimOrder) {
		if (!overBudget()) break
		if (decisions.has(occurrence)) continue
		decide(occurrence, 'over-budget')
		retainedBytes -= occurrence.bytes
	}

	// The adapter's failure names how many additional occurrences must go before
	// it can retry; honour that even when the byte budget alone would be met.
	if (decisions.size < minimumOffload) {
		for (const occurrence of trimOrder) {
			if (decisions.size >= minimumOffload) break
			if (decisions.has(occurrence)) continue
			decide(occurrence, 'adapter-required')
			retainedBytes -= occurrence.bytes
		}
	}

	const chosen = [...decisions.entries()].map(([occurrence, reason]) => ({ ...occurrence, reason }))
	const grouped = new Map()
	for (const occurrence of chosen) {
		const bucket = grouped.get(occurrence.seq)
		if (bucket === undefined) grouped.set(occurrence.seq, [occurrence.imageIndex])
		else bucket.push(occurrence.imageIndex)
	}
	const targets = [...grouped.entries()]
		.sort((left, right) => left[0] - right[0])
		.map(([seq, indexes]) => ({ seq, imageIndexes: [...new Set(indexes)].sort((left, right) => left - right) }))

	let retainedBase64Estimate = 0
	for (const occurrence of retained) {
		if (!decisions.has(occurrence)) retainedBase64Estimate += estimateBase64Bytes(occurrence.bytes)
	}
	return {
		targets,
		chosen,
		retainedBytes,
		retainedBase64Estimate,
		targetBytes,
		overBudget: overBudget(),
	}
}
