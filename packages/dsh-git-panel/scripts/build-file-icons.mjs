#!/usr/bin/env node
/**
 * Regenerates the file-type icon tables in `lib/client.js`.
 *
 * The client half is loaded as one bundle (the web module loader has no
 * relative `require`), so the icons cannot live in their own module. This
 * script instead writes a marked block into `lib/client.js`:
 *
 *   /* @file-icons:start … *\/ … /* @file-icons:end *\/
 *
 * Source of truth is VSCode Icons (vscode-icons) 13.0.0: the official
 * @vscode-icons/vscode-icons-api manifest decides every filename/extension
 * mapping and @iconify-json/vscode-icons supplies the optimized SVG bodies.
 * Both packages are pinned by version and tarball integrity. Run
 * `node scripts/build-file-icons.mjs` after editing the catalog below; commit
 * the resulting client.js block.
 *
 * The catalog is deliberately a subset: every icon becomes bytes in a bundle
 * that loads with the panel. Anything outside the catalog falls back to the
 * generic file icon.
 */
import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'

const run = promisify(execFile)

/** @iconify-json/vscode-icons pins the optimized SVG bodies. */
const ICONIFY_VERSION = '1.2.107'
const ICONIFY_ICON_SET_VERSION = '13.0.0'
const ICONIFY_TARBALL = `https://registry.npmjs.org/@iconify-json/vscode-icons/-/vscode-icons-${ICONIFY_VERSION}.tgz`
const ICONIFY_INTEGRITY = 'sha512-NGYwtHxluNQwrQb2jREKwDTPvwWD19fAz3F3o2va5wgC2NXy7/HJqkHHi9VThua9mUIywBUDZ/udgvKK/aXfjg=='

/** @vscode-icons/vscode-icons-api supplies the official filename/extension manifest. */
const API_VERSION = '1.0.4'
const API_TARBALL = `https://registry.npmjs.org/@vscode-icons/vscode-icons-api/-/vscode-icons-api-${API_VERSION}.tgz`
const API_INTEGRITY = 'sha512-OAc3vNUZQsbMj4NZgQ7Ptoj7i3ujXXDrIwD5AoUcNXt1mhzn9OD5Q97PVtPsPFSZLX3BJzZb9+CKce4kJfvfyQ=='

/** Extensions that get their own icon; longest dotted suffix wins at runtime. */
const EXTENSIONS = `
	js mjs cjs jsx ts tsx mts cts vue svelte astro html htm xhtml
	css scss sass less styl stylus
	json json5 jsonc yaml yml toml ini cfg conf env properties xml plist
	md mdx markdown txt rst adoc org tex csv tsv sql graphql gql proto prisma ipynb log lock diff patch
	py pyi rb php go rs java kt kts scala groovy clj cljs ex exs erl hs ml fs fsx cs swift m mm dart lua pl pm r zig nim jl
	c h cc cpp cxx hpp hxx asm s wasm cu sol v vb fsi
	sh bash zsh fish ps1 bat cmd
	png jpg jpeg gif webp svg ico bmp avif tiff tif heic psd ai sketch fig eps
	mp4 mov mkv avi webm mp3 wav flac ogg m4a aac opus woff woff2 ttf otf eot
	zip tar gz tgz bz2 xz 7z rar zst jar exe dll so bin dmg pkg deb rpm apk ipa iso
	pdf doc docx xls xlsx ppt pptx odt ods odp epub rtf
	db sqlite sqlite3
`.split(/\s+/u).filter(Boolean)

/** Exact file names that beat their extension (`package.json` is a Node icon). */
const FILE_NAMES = `
	package.json package-lock.json pnpm-lock.yaml yarn.lock bun.lockb npm-shrinkwrap.json
	.gitignore .gitattributes .gitmodules .gitkeep .npmrc .nvmrc .node-version .editorconfig
	.prettierrc .prettierignore .eslintrc .eslintignore .babelrc .browserslistrc .dockerignore .stylelintrc
	Dockerfile docker-compose.yml docker-compose.yaml compose.yaml compose.yml
	Makefile makefile GNUmakefile CMakeLists.txt Rakefile Gemfile Gemfile.lock Cargo.toml Cargo.lock
	go.mod go.sum requirements.txt pyproject.toml setup.py setup.cfg Pipfile poetry.lock pom.xml
	build.gradle build.gradle.kts settings.gradle gradlew mvnw
	LICENSE LICENSE.md README.md README CHANGELOG.md CONTRIBUTING.md CODE_OF_CONDUCT.md SECURITY.md
	tsconfig.json jsconfig.json vite.config.ts vite.config.js turbo.json nx.json lerna.json
	netlify.toml vercel.json firebase.json .env .env.local .env.example .env.development .env.production
	.ruby-version .python-version .babelrc.js .eslintrc.json .prettierrc.json
`.split(/\s+/u).filter(Boolean)

/**
 * Extensions and file names the official manifest has no entry for, mapped to
 * the closest VSCode Icons base name. Everything else comes from the manifest.
 */
const EXTENSION_ALIASES = {
	htm: 'html',
	xhtml: 'html',
	stylus: 'stylus',
	cfg: 'config',
	conf: 'config',
	graphql: 'graphql',
	kts: 'kotlin',
	clj: 'clojure',
	exs: 'elixir',
	fsx: 'fsharp',
	fsi: 'fsharp',
	pm: 'perl',
	cc: 'cpp',
	cxx: 'cpp',
	cmd: 'bat',
	tif: 'image',
	zst: 'zip',
	dmg: 'package',
	rpm: 'package',
	apk: 'package',
	ipa: 'package',
	iso: 'package',
	rtf: 'word',
}

const NAME_ALIASES = {
	makefile: 'gnu',
	gnumakefile: 'gnu',
	readme: 'markdown',
	gradlew: 'gradle',
	mvnw: 'maven',
	'.env.local': 'dotenv',
	'.env.example': 'dotenv',
	'.env.development': 'dotenv',
	'.env.production': 'dotenv',
}

const here = dirname(fileURLToPath(import.meta.url))
const packageRoot = join(here, '..')
const clientPath = join(packageRoot, 'lib', 'client.js')
const cacheRoot = join(packageRoot, '.cache')
const iconifyCache = join(cacheRoot, `iconify-vscode-icons-${ICONIFY_VERSION}`)
const iconifyRoot = join(iconifyCache, 'package')
const apiCache = join(cacheRoot, `vscode-icons-api-${API_VERSION}`)
const apiRoot = join(apiCache, 'package')

async function downloadTarball(cacheDir, root, marker, url, integrity) {
	if (existsSync(join(root, marker))) return
	await mkdir(cacheDir, { recursive: true })
	const tarball = join(cacheDir, 'package.tgz')
	await run('curl', ['-fL', '--retry', '3', '-o', tarball, url])
	const digest = createHash('sha512').update(await readFile(tarball)).digest('base64')
	if (`sha512-${digest}` !== integrity) throw new Error(`${new URL(url).pathname} integrity mismatch: ${digest}`)
	await run('tar', ['-xzf', tarball, '-C', cacheDir])
	await rm(tarball)
}

/** Strip the API path down to its VSCode Icons base name. */
function iconBaseFromPath(path) {
	const stem = path.slice(path.lastIndexOf('/') + 1).replace(/\.svg$/u, '')
	if (stem === 'default_file') return 'file'
	const raw = stem.startsWith('file_type_light_') ? stem.slice('file_type_light_'.length) : stem.slice('file_type_'.length)
	return raw.replaceAll('_', '-')
}

/** The Iconify entry, following its alias table when needed. */
function iconifyEntry(iconify, name) {
	let current = name
	for (let depth = 0; depth < 10; depth += 1) {
		const entry = iconify.icons?.[current]
		if (entry !== undefined) return entry
		const alias = iconify.aliases?.[current]
		if (alias === undefined) return undefined
		current = alias.parent
	}
	return undefined
}

/** The official API's filename lookup, with the default fallback omitted. */
function findFileIcon(name, table) {
	if (Object.hasOwn(table.filenames, name)) return table.filenames[name]
	const lower = name.toLowerCase()
	if (Object.hasOwn(table.filenames, lower)) return table.filenames[lower]
	let found
	let foundLength = 0
	for (const [extension, path] of Object.entries(table.extensions)) {
		const lowerExtension = extension.toLowerCase()
		if (name.toLowerCase().endsWith(`.${lowerExtension}`) && extension.length > foundLength) {
			found = path
			foundLength = extension.length
		}
	}
	return found
}

/** Namespace an SVG body's ids so inline copies never collide with each other. */
function namespaceBody(body, prefix) {
	let inner = body.replace(/\s+/gu, ' ').trim()
	const ids = new Set([...inner.matchAll(/\bid="([^"]+)"/gu)].map((match) => match[1]))
	for (const id of ids) {
		const next = `${prefix}-${id}`
		inner = inner.split(`id="${id}"`).join(`id="${next}"`)
		inner = inner.split(`url(#${id})`).join(`url(#${next})`)
		inner = inner.split(`href="#${id}"`).join(`href="#${next}"`)
	}
	return inner
}

function readIcon(iconify, entry, prefix) {
	const width = entry.width ?? iconify.width ?? 32
	const height = entry.height ?? iconify.height ?? 32
	return [`0 0 ${width} ${height}`, namespaceBody(entry.body, prefix)]
}

function renderBlock(svgs, lightSvgs, byExtension, byName) {
	const indent = '\t\t'
	const line = (name, value) => `${indent}\t${JSON.stringify(name)}: ${JSON.stringify(value)},`
	const svgLines = Object.keys(svgs).sort().map((name) => line(name, svgs[name]))
	const lightLines = Object.keys(lightSvgs).sort().map((name) => line(name, lightSvgs[name]))
	const extensionLines = Object.keys(byExtension).sort().map((key) => line(key, byExtension[key]))
	const nameLines = Object.keys(byName).sort().map((key) => line(key, byName[key]))
	return [
		`${indent}/* @file-icons:start — generated by scripts/build-file-icons.mjs from`,
		`${indent}   VSCode Icons ${ICONIFY_ICON_SET_VERSION} (vscode-icons); icons via`,
		`${indent}   @iconify-json/vscode-icons ${ICONIFY_VERSION}, mapping via`,
		`${indent}   @vscode-icons/vscode-icons-api ${API_VERSION}. Regenerate instead of editing. */`,
		`${indent}const FILE_ICON_SVGS = {`,
		...svgLines,
		`${indent}}`,
		`${indent}const FILE_ICON_SVGS_LIGHT = {`,
		...lightLines,
		`${indent}}`,
		`${indent}const FILE_ICON_BY_EXTENSION = {`,
		...extensionLines,
		`${indent}}`,
		`${indent}const FILE_ICON_BY_NAME = {`,
		...nameLines,
		`${indent}}`,
		`${indent}/* @file-icons:end */`,
	].join('\n')
}

async function main() {
	await downloadTarball(iconifyCache, iconifyRoot, 'icons.json', ICONIFY_TARBALL, ICONIFY_INTEGRITY)
	await downloadTarball(apiCache, apiRoot, 'manifests/v1/vsicons-icon-api.json', API_TARBALL, API_INTEGRITY)

	const iconify = JSON.parse(await readFile(join(iconifyRoot, 'icons.json'), 'utf8'))
	const manifest = JSON.parse(await readFile(join(apiRoot, 'manifests', 'v1', 'vsicons-icon-api.json'), 'utf8'))
	const dark = manifest.files
	const light = manifest.light?.files
	if (dark?.extensions === undefined || dark?.filenames === undefined || light?.extensions === undefined || light?.filenames === undefined) {
		throw new Error('vscode-icons manifest is missing its file maps')
	}

	const byExtension = {}
	for (const extension of EXTENSIONS) {
		const path = dark.extensions[extension]
		const base = path === undefined ? EXTENSION_ALIASES[extension] : iconBaseFromPath(path)
		if (base === undefined) continue
		if (path !== undefined) {
			const lightPath = light.extensions[extension]
			if (lightPath !== undefined && iconBaseFromPath(lightPath) !== base) {
				throw new Error(`light/dark icon mismatch for extension .${extension}`)
			}
		}
		if (iconifyEntry(iconify, base === 'file' ? 'default-file' : `file-type-${base}`) === undefined) {
			throw new Error(`icon not found for extension .${extension}: ${base}`)
		}
		byExtension[extension] = base
	}

	const byName = {}
	for (const name of FILE_NAMES) {
		const path = findFileIcon(name, dark)
		const base = path === undefined ? NAME_ALIASES[name.toLowerCase()] : iconBaseFromPath(path)
		if (base === undefined) continue
		if (path !== undefined) {
			const lightPath = findFileIcon(name, light)
			if (lightPath !== undefined && iconBaseFromPath(lightPath) !== base) {
				throw new Error(`light/dark icon mismatch for file name ${name}`)
			}
		}
		if (iconifyEntry(iconify, base === 'file' ? 'default-file' : `file-type-${base}`) === undefined) {
			throw new Error(`icon not found for file name ${name}: ${base}`)
		}
		byName[name.toLowerCase()] = base
	}

	const bases = new Set(['file', ...Object.values(byExtension), ...Object.values(byName)])
	const darkSvgs = {}
	const lightSvgs = {}
	for (const base of [...bases].sort()) {
		const darkName = base === 'file' ? 'default-file' : `file-type-${base}`
		const darkEntry = iconifyEntry(iconify, darkName)
		if (darkEntry === undefined) throw new Error(`missing dark icon: ${base}`)
		darkSvgs[base] = readIcon(iconify, darkEntry, `gp-icon-${base}`)
		if (base === 'file') continue
		const lightEntry = iconifyEntry(iconify, `file-type-light-${base}`)
		if (lightEntry !== undefined) lightSvgs[base] = readIcon(iconify, lightEntry, `gp-icon-${base}-light`)
	}

	const client = await readFile(clientPath, 'utf8')
	const start = client.indexOf('\t\t/* @file-icons:start')
	const end = client.indexOf('\t\t/* @file-icons:end */')
	if (start === -1 || end === -1) throw new Error('lib/client.js has no @file-icons markers')
	const block = renderBlock(darkSvgs, lightSvgs, byExtension, byName)
	const next = `${client.slice(0, start)}${block}${client.slice(end + '\t\t/* @file-icons:end */'.length)}`
	await writeFile(clientPath, next)
	const bytes = Buffer.byteLength(next) - Buffer.byteLength(client)
	console.log(
		`file icons: ${Object.keys(darkSvgs).length} base icons, ${Object.keys(lightSvgs).length} light variants, `
		+ `${Object.keys(byExtension).length} extensions, ${Object.keys(byName).length} names (+${(bytes / 1024).toFixed(1)} KB)`,
	)
}

await main()
