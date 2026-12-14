/**
 * Image retention planner for the compaction seam.
 *
 * The base profile mounts `@deepseek-ai/dsh-compaction-image-offload` to recover
 * *after* an image-capable route rejects a request (`IMAGE_OFFLOAD_REQUIRED`,
 * and — behind a body-limited gateway — a bare HTTP 413 that never reaches the
 * model at all). Recovery only ever trims the oldest images, once, reactively.
 *
 * This module replaces that executor with planning that runs *before* every
 * request is built:
 *
 * - a re-read attachment is offloaded once (duplicates);
 * - a superseded draft keeps only its newest version (same display name);
 * - the rest is trimmed oldest-first to the inline image budget, protecting the
 *   newest user message.
 *
 * Every decision is the durable `image/offload` event the base executor wrote,
 * so sessions replay identically and the model keeps a placeholder with the
 * source path. A session projection may be registered only once per type, so
 * this bundle disables the base row and re-registers the projection here.
 *
 * @module @qzsy/dsh-image-retention
 */
import {
	collectImageOccurrences,
	planImageRetention,
	estimateBase64Bytes,
	estimateTextBytes,
	imageBudgetTarget,
} from './planner.js'

/** Durable event type shared with the base executor; replays on every build. */
const IMAGE_OFFLOAD = 'image/offload'

/** Failure code the Messages adapter raises when a request exceeds its inline image budget. */
const IMAGE_OFFLOAD_REQUIRED = 'IMAGE_OFFLOAD_REQUIRED'

/** Deep-freeze a projected message so the retained chain stays immutable. */
function deepFreeze(value) {
	if (value === null || typeof value !== 'object' || Object.isFrozen(value)) return value
	Object.freeze(value)
	if (Array.isArray(value)) {
		for (const entry of value) deepFreeze(entry)
	} else {
		for (const entry of Object.values(value)) deepFreeze(entry)
	}
	return value
}

/** Whether a durable value is a JSON object. */
function isRecord(value) {
	return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Whether a durable occurrence index or sequence is canonical. */
function isIndex(value) {
	return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 && !Object.is(value, -0)
}

/** Apply the selected image indexes of one message, mirroring the base projection. */
function offloadMessageImages(message, indexes) {
	let imageIndex = 0
	let selected = 0
	const visit = (blocks) => {
		let next
		for (const [index, block] of blocks.entries()) {
			let projected = block
			if (block.type === 'image') {
				if (imageIndex === indexes[selected]) {
					if (block.offloaded === true) throw new Error(`image/offload: image index ${imageIndex} is already offloaded`)
					projected = { ...block, offloaded: true }
					selected += 1
				}
				imageIndex += 1
			}
			if (projected !== block) next ??= blocks.slice(0, index)
			next?.push(projected)
		}
		return next ?? blocks
	}
	const content = visit(message.content)
	if (selected !== indexes.length) throw new Error(`image/offload: image index ${indexes[selected]} does not exist`)
	return deepFreeze({ ...message, content })
}

/**
 * Durable image-selection declaration and pure replay definition.
 *
 * Structurally identical to the base projection: replay applies the same
 * `offloaded` marks, and validation keeps malformed decisions out of history.
 */
export const imageRetentionProjection = {
	type: IMAGE_OFFLOAD,
	project(event, context) {
		const data = event.data
		if (!isRecord(data) || Object.keys(data).length !== 1 || !Array.isArray(data.targets) || data.targets.length === 0) {
			throw new Error('image/offload: data must contain a nonempty targets array')
		}
		const messages = new Map()
		const nodes = new Set(context.nodes)
		for (const target of data.targets) {
			if (!isRecord(target) || Object.keys(target).length !== 2 || !isIndex(target.seq) || !Array.isArray(target.imageIndexes) || target.imageIndexes.length === 0) {
				throw new Error('image/offload: each target must contain a seq and nonempty imageIndexes')
			}
			const seq = target.seq
			if (messages.has(seq)) throw new Error(`image/offload: duplicate target seq ${seq}`)
			if (!nodes.has(seq)) throw new Error(`image/offload: target seq ${seq} is not a current surface node`)
			const source = context.events[seq - context.baseSeq]
			if (source?.type !== 'user/message' && source?.type !== 'tool/result') {
				throw new Error(`image/offload: target seq ${seq} must be user/message or tool/result`)
			}
			let previous = -1
			for (const index of target.imageIndexes) {
				if (!isIndex(index) || index <= previous) throw new Error('image/offload: imageIndexes must be strictly increasing non-negative safe integers')
				previous = index
			}
			const message = context.messages.get(seq) ?? (source.type === 'user/message' ? source.data : source.data.message)
			messages.set(seq, offloadMessageImages(message, target.imageIndexes))
		}
		return messages
	},
}

export const name = 'image-retention'
export const inject = ['agents', 'sessions']

/** Report plugin failures without letting them fail the agent step. */
function warn(ctx, message, error) {
	const detail = error instanceof Error ? error.message : String(error)
	if (typeof ctx.logger?.warn === 'function') ctx.logger.warn(`[image-retention] ${message}: ${detail}`)
}

/**
 * Plan and record one decision for a surface.
 *
 * @returns whether any occurrence was offloaded.
 */
function prune(ctx, agentOrSession, { seqs, minimumOffload = 0 } = {}) {
	const session = agentOrSession?.session ?? agentOrSession
	if (session === undefined || session === null) return false
	const sourceSeqs = seqs ?? session.surface?.nodes
	if (!Array.isArray(sourceSeqs) || sourceSeqs.length === 0) return false
	const occurrences = collectImageOccurrences(session, sourceSeqs)
	if (occurrences.length === 0) return false
	// The budget depends on how much text rides with the images: a long history
	// leaves less room for base64, so the images are trimmed further, not less.
	const targetBytes = imageBudgetTarget(estimateTextBytes(session))
	const plan = planImageRetention(occurrences, { minimumOffload, targetBytes })
	if (plan.targets.length === 0) return false
	session.append(IMAGE_OFFLOAD, { targets: plan.targets })
	if (typeof ctx.logger?.debug === 'function') {
		ctx.logger.debug(`[image-retention] offloaded ${plan.chosen.length} occurrence(s); retained ~${estimateBase64Bytes(plan.retainedBytes)} B base64`)
	}
	return true
}

/**
 * Mount proactive retention and the reactive fallbacks.
 *
 * Pruning inside `agent/pre-step` runs before the step builds its request, so a
 * request never grows past the configured image budget in the first place. The
 * request-error and summary-error listeners keep the base executor's recovery
 * contract for any adapter-level rejection that still happens.
 *
 * @param ctx - the plugin context.
 */
export function apply(ctx) {
	try {
		ctx.sessions.registerMessageProjection(imageRetentionProjection)
	} catch (error) {
		// Another bundle already owns the type (base row not disabled): keep the
		// planner, which appends the same event the existing projection applies.
		warn(ctx, 'projection already registered; using the existing one', error)
	}

	ctx.on(
		'agent/pre-step',
		({ agent, signal }, next) => {
			try {
				if (signal?.aborted !== true) prune(ctx, agent)
			} catch (error) {
				warn(ctx, 'pre-step pruning failed', error)
			}
			return next()
		},
		{ prepend: true },
	)

	ctx.on(
		'agent/request-error',
		({ agent, failure, signal }, next) => {
			try {
				if (failure?.code !== IMAGE_OFFLOAD_REQUIRED || failure.offloadImages === undefined || signal?.aborted === true) return next()
				if (prune(ctx, agent, { minimumOffload: failure.offloadImages })) return Promise.resolve({ kind: 'retry' })
			} catch (error) {
				warn(ctx, 'request-error pruning failed', error)
			}
			return next()
		},
		{ prepend: true },
	)

	ctx.on(
		'compaction/summary-error',
		({ session, sourceEventSeqs, error, signal }, next) => {
			try {
				if (error?.code !== IMAGE_OFFLOAD_REQUIRED || error.failure?.offloadImages === undefined) return next()
				signal?.throwIfAborted?.()
				if (prune(ctx, session, { seqs: sourceEventSeqs, minimumOffload: error.failure.offloadImages })) return true
			} catch (failure) {
				warn(ctx, 'summary-error pruning failed', failure)
			}
			return next()
		},
		{ prepend: true },
	)
}
