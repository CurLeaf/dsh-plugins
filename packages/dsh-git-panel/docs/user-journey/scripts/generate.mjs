#!/usr/bin/env node
/**
 * Local-only helper: generate one illustration through Magpie's image MCP.
 *
 * Usage:
 *   node generate.mjs <prompt.md> <out-base> [size=16:9] [resolution=2K]
 *                     [model] [reference-image,...]
 *
 * Writes <out-base>.jpg|png and <out-base>.json (metadata without image bytes).
 * The script never prints image base64. It is not part of the plugin runtime;
 * it documents how this series was produced.
 */
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs'
import { dirname, resolve } from 'node:path'

const [promptFile, outBase, size = '16:9', resolution = '2K', model = 'qzsy/gemini-nano-banana-3-c', refs = ''] =
	process.argv.slice(2)
if (promptFile === undefined || outBase === undefined) {
	console.error('usage: node generate.mjs <prompt.md> <out-base> [size] [resolution] [model] [ref,...]')
	process.exit(2)
}
const prompt = readFileSync(promptFile, 'utf8').trim()
const base = 'http://127.0.0.1:3425/mcp/magpie/image'
const headers = { 'content-type': 'application/json', accept: 'application/json, text/event-stream' }

async function post(body, expectId = true) {
	const response = await fetch(base, { method: 'POST', headers, body: JSON.stringify(body) })
	const text = await response.text()
	if (!text.trim()) return undefined
	try {
		return JSON.parse(text)
	} catch {
		// Some MCP servers answer with one SSE data frame per line.
		const lines = text.split('\n').filter((line) => line.startsWith('data:'))
		for (const line of lines) {
			try {
				return JSON.parse(line.slice(5).trim())
			} catch {}
		}
		if (expectId) throw new Error(`non-JSON MCP response: ${text.slice(0, 200)}`)
		return undefined
	}
}

{
	const response = await fetch(base, {
		method: 'POST',
		headers,
		body: JSON.stringify({
			jsonrpc: '2.0',
			id: 1,
			method: 'initialize',
			params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'dsh-git-panel-journey', version: '1' } },
		}),
	})
	const sid = response.headers.get('mcp-session-id')
	if (sid !== null) headers['mcp-session-id'] = sid
	await response.text()
}
await post({ jsonrpc: '2.0', method: 'notifications/initialized' }, false)

const referenceImages = refs.split(',').map((entry) => entry.trim()).filter(Boolean).map((entry) => resolve(entry))
const args = { prompt, size, resolution, model, n: 1 }
if (referenceImages.length > 0) args.reference_images = referenceImages

const started = Date.now()
const call = async (name, toolArgs) =>
	post({ jsonrpc: '2.0', id: 9, method: 'tools/call', params: { name, arguments: toolArgs } })
const content = (res) => res?.result?.content ?? []
const textOf = (res) =>
	content(res).filter((part) => part.type === 'text').map((part) => part.text).join('\n')
const imageOf = (res) => content(res).find((part) => part.type === 'image' && typeof part.data === 'string')

let res = await call('generate_image', args)
let image = imageOf(res)
let id = undefined
for (let attempt = 0; attempt < 120 && image === undefined; attempt += 1) {
	const text = textOf(res)
	const found = /id "((?:img_)[a-z0-9]+)"/.exec(text) ?? /"id"\s*:\s*"((?:img_)[a-z0-9]+)"/.exec(text)
	if (found !== null) id = found[1]
	if (id === undefined) {
		const err = res?.error
		console.error('generate_image failed:', err === undefined ? text.slice(0, 500) : JSON.stringify(err))
		process.exit(1)
	}
	await new Promise((r) => setTimeout(r, 5000))
	res = await call('generation_result', { id })
	image = imageOf(res)
	if (image === undefined) {
		const status = textOf(res)
		if (/failed|error/i.test(status) && !/still being made/i.test(status)) {
			console.error('generation failed:', status.slice(0, 500))
			process.exit(1)
		}
		console.log(`waiting ${Math.round((Date.now() - started) / 1000)}s: ${status.slice(0, 160).replace(/\n/g, ' ')}`)
	}
}
if (image === undefined) {
	console.error('timed out waiting for the image; id =', id)
	process.exit(1)
}

const mime = image.mimeType ?? 'image/jpeg'
const extension = mime === 'image/png' ? 'png' : mime === 'image/webp' ? 'webp' : 'jpg'
const output = `${outBase}.${extension}`
mkdirSync(dirname(output), { recursive: true })
writeFileSync(output, Buffer.from(image.data, 'base64'))
const meta = {
	model,
	size,
	resolution,
	promptFile,
	referenceImages,
	output,
	mime,
	seconds: Math.round((Date.now() - started) / 1000),
	at: new Date().toISOString(),
	usage: res?.result?.usage ?? res?.usage,
}
writeFileSync(`${outBase}.json`, JSON.stringify(meta, null, 2))
console.log(JSON.stringify(meta, null, 2))
