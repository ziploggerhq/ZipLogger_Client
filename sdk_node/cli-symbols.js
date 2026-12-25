'use strict'

/**
 * `ziplogger symbols upload` (docs: https://ziplogger.ai/docs.html#symbol-files): ProGuard/R8 mappings, ELF libraries
 * and dSYMs. Files go in parts named by their SHA-1, so a retry, or the next build with the same file, sends only what
 * the server does not have. A file is read a part at a time: a 500 MB library does not have to fit in memory.
 */

const nodePath = require('node:path')
const { createHash } = require('node:crypto')
const { gzipSync, gunzipSync } = require('node:zlib')

const RETRYABLE = new Set([408, 429, 500, 502, 503, 504, 507, 524])
const ATTEMPTS = 6
const ASSEMBLE_BATCH = 100
const MAX_GUNZIP = 512 * 1024 * 1024

/** What the first bytes say the file is: proguard, elf, macho, dsym, or null. */
function detect(head) {
  if (head.length < 4) return null
  const magic = head.readUInt32BE(0)
  if (magic === 0x7f454c46) return 'elf'
  if (magic === 0xcffaedfe || magic === 0xcefaedfe) return head.length >= 16 && head.readUInt32LE(12) === 0xa ? 'dsym' : 'macho'
  // A Java class starts with the same four bytes as a fat Mach-O; its next number is a version, 45 or more.
  if ((magic === 0xcafebabe || magic === 0xcafebabf) && head.length >= 8 && head.readUInt32BE(4) > 0 && head.readUInt32BE(4) < 40) return 'macho'
  if (/^(?:# (?:compiler|pg_map_id|\{)|[^\s#][^\n]* -> [^\n]+:\s*$)/m.test(head.toString('latin1'))) return 'proguard'
  return null
}

function readHead(fs, path, size) {
  const fd = fs.openSync(path, 'r')
  try {
    const buffer = Buffer.alloc(Math.min(size, 65536))
    return buffer.subarray(0, fs.readSync(fd, buffer, 0, buffer.length, 0))
  } finally { fs.closeSync(fd) }
}

/**
 * The files to send. A file named on the command line is always taken; in a directory, symbol files are recognised by
 * content: mappings (mapping.txt), ELF files, and the DWARF files of dSYM bundles, not the app's own executables.
 */
function collectSymbolFiles(fs, paths) {
  const files = [], seen = new Set()
  const add = (path, explicit, size) => {
    const full = nodePath.resolve(path)
    if (!seen.has(full)) { seen.add(full); files.push({ path, name: nodePath.basename(path), size, explicit }) }
  }
  const walk = (dir) => {
    for (const name of fs.readdirSync(dir).sort()) {
      if (name === 'node_modules' || name === '.git') continue
      const path = nodePath.join(dir, name)
      const st = fs.lstatSync(path)       // links are not followed: they can lead in circles
      if (st.isDirectory()) { walk(path); continue }
      if (!st.isFile() || st.size < 16) continue
      const inDsym = /\.dSYM[\\/]Contents[\\/]Resources[\\/]DWARF[\\/]/.test(path)
      if (!inDsym && !/(?:mapping[^\\/]*\.txt|\.so|\.sym|\.dbg|\.debug)$/i.test(name) && /\.[A-Za-z]\w*$/.test(name)) continue
      const kind = detect(readHead(fs, path, st.size))
      if (kind === 'elf' || kind === 'dsym' || (kind === 'macho' && inDsym) || (kind === 'proguard' && /mapping[^\\/]*\.txt$/i.test(name))) add(path, false, st.size)
    }
  }
  for (const path of paths) {
    const st = fs.statSync(path)
    if (st.isDirectory()) walk(path)
    else add(path, true, st.size)
  }
  return files
}

/** SHA-1 of the file and of each of its parts. A .gz file named on the command line is unpacked first. */
function describe(fs, file, chunkSize) {
  if (/\.gz$/i.test(file.name)) {
    file = { ...file, name: file.name.slice(0, -3), content: gunzipSync(fs.readFileSync(file.path), { maxOutputLength: MAX_GUNZIP }) }
    file.size = file.content.length
  }
  const whole = createHash('sha1'), chunks = []
  eachPart(fs, file, chunkSize, (part, offset) => {
    whole.update(part)
    chunks.push({ sha1: createHash('sha1').update(part).digest('hex'), offset, size: part.length })
  })
  return { ...file, sha1: whole.digest('hex'), chunks }
}

function eachPart(fs, file, chunkSize, visit) {
  if (file.content) {
    for (let at = 0; at < file.content.length; at += chunkSize) visit(file.content.subarray(at, at + chunkSize), at)
    return
  }
  const fd = fs.openSync(file.path, 'r')
  try {
    const buffer = Buffer.alloc(Math.min(chunkSize, Math.max(file.size, 1)))
    for (let at = 0; ;) {
      const read = fill(fs, fd, buffer, at)
      if (read === 0) return
      visit(buffer.subarray(0, read), at)
      at += read
    }
  } finally { fs.closeSync(fd) }
}

function fill(fs, fd, buffer, position) {
  let total = 0
  while (total < buffer.length) {
    const read = fs.readSync(fd, buffer, total, buffer.length - total, position + total)
    if (read === 0) break
    total += read
  }
  return total
}

function readPart(fs, file, chunk) {
  if (file.content) return file.content.subarray(chunk.offset, chunk.offset + chunk.size)
  const fd = fs.openSync(file.path, 'r')
  try {
    const buffer = Buffer.alloc(chunk.size)
    return buffer.subarray(0, fill(fs, fd, buffer, chunk.offset))
  } finally { fs.closeSync(fd) }
}

function createUploader(ctx, CliError) {
  const { client, sleep } = ctx

  /** One request, repeated while the server or the network is in trouble. makeForm is called again for each attempt. */
  async function send(method, path, body, makeForm) {
    for (let attempt = 1; ; attempt++) {
      let response = null, failure = null
      try { response = await client.call(method, path, body, makeForm?.()) } catch (e) {
        if (!(e instanceof CliError)) throw e
        failure = e
      }
      if (response?.ok) return response.json
      if (attempt >= ATTEMPTS || (response && !RETRYABLE.has(response.status))) {
        if (failure) throw failure
        const reason = response.json?.error ?? response.json?.detail ?? response.text.slice(0, 300)
        throw new CliError(response.status === 404 ? `${client.server} does not take symbol files (404). Is that the right server? It is set with --server or ZIPLOGGER_URL.` : `Upload failed (${response.status}): ${reason}`)
      }
      const asked = Number(response?.headers?.get?.('retry-after'))
      await sleep(asked > 0 ? Math.min(asked, 60) * 1000 : 500 * 2 ** attempt)
    }
  }

  async function sendParts(files, missing, options) {
    const wanted = new Set(missing)
    const maxBytes = Math.max(options.chunkSize, options.maxRequestSize)
    let batch = [], size = 0
    const flush = async () => {
      if (!batch.length) return
      const parts = batch
      batch = []; size = 0
      await send('POST', options.url, undefined, () => {
        const form = new FormData()
        for (const { chunk, data } of parts) form.append('file_gzip', new Blob([data]), chunk.sha1)
        return form
      })
    }
    for (const file of files)
      for (const chunk of file.chunks) {
        if (!wanted.delete(chunk.sha1)) continue
        if (batch.length && (size + chunk.size > maxBytes || batch.length >= options.chunksPerRequest)) await flush()
        const part = readPart(ctx.fs, file, chunk)
        if (createHash('sha1').update(part).digest('hex') !== chunk.sha1) throw new CliError(`${file.name} changed while it was uploaded.`)
        batch.push({ chunk, data: gzipSync(part) }); size += chunk.size
      }
    await flush()
  }

  return { send, sendParts }
}

async function symbolsUpload(ctx, paths, flags, CliError) {
  const { out, err, fs } = ctx
  if (!paths.length) throw new CliError('Name a file or a build directory, e.g. ziplogger symbols upload app/build/outputs/mapping/release/mapping.txt')
  for (const path of paths) if (!fs.existsSync(path)) throw new CliError(`${path} does not exist.`)
  const found = collectSymbolFiles(fs, paths)
  if (!found.length) throw new CliError(`No mapping.txt, .so or dSYM under ${paths.join(', ')}.`)
  const mappings = found.filter(f => detect(readHead(fs, f.path, f.size)) === 'proguard' || /\.gz$/i.test(f.name))
  if (flags.uuid && mappings.length !== 1) throw new CliError(`--uuid names one mapping, but ${mappings.length} were found. Name the file.`)
  const timeout = flags.timeout === undefined ? 300 : Number(flags.timeout)
  if (!(timeout >= 0)) throw new CliError('--timeout is a number of seconds.')

  const { send, sendParts } = createUploader(ctx, CliError)
  const options = await send('GET', '/api/v1/symbols/upload-options')
  const tooLarge = found.filter(f => f.size > options.maxFileSize)
  const results = tooLarge.map(f => ({ file: f, state: 'error', detail: `The file is larger than ${Math.floor(options.maxFileSize / 1048576)} MB.` }))
  const files = new Map()
  for (const f of found) {
    if (tooLarge.includes(f)) continue
    const described = describe(fs, f, options.chunkSize)
    if (!files.has(described.sha1)) files.set(described.sha1, described)
  }

  const deadline = ctx.now() + timeout * 1000
  const all = [...files.values()]
  for (let i = 0; i < all.length; i += ASSEMBLE_BATCH) {
    let open = all.slice(i, i + ASSEMBLE_BATCH)
    let sends = 0
    while (open.length) {
      const body = {
        project: flags.project,
        files: open.map(f => ({
          sha1: f.sha1, name: f.name, chunks: f.chunks.map(c => c.sha1), release: flags.release, dist: flags.dist,
          uuid: flags.uuid && mappings[0].path === f.path ? flags.uuid : undefined,
        })),
      }
      const answers = new Map((await send('POST', '/api/v1/symbols/assemble', body)).files.map(a => [a.sha1, a]))
      const missing = [], waiting = []
      for (const file of open) {
        const answer = answers.get(file.sha1) ?? { state: 'error', detail: 'The server did not answer for this file.' }
        if (answer.state === 'ok' || answer.state === 'error') { results.push({ file, ...answer }); continue }
        if (answer.state === 'not_found') missing.push(...answer.missingChunks)
        waiting.push(file)
      }
      open = waiting
      if (missing.length) {
        // Parts can expire or a disk can be emptied between two requests; more than a few rounds is a server that loses them.
        if (++sends > 3) throw new CliError('The server keeps asking for parts that were sent. Try again later.')
        await sendParts(open, missing, options)
        continue
      }
      if (!open.length) break
      if (flags['no-wait'] || ctx.now() >= deadline) { results.push(...open.map(file => ({ file, state: 'processing' }))); break }
      await ctx.sleep(1000)
    }
  }

  const stored = results.filter(r => r.state === 'ok'), refused = results.filter(r => r.state === 'error'), processing = results.filter(r => r.state === 'processing')
  for (const r of stored)
    out(`  stored: ${r.file.name} (${(r.files ?? []).map(f => [f.kind, f.arch, f.symbolId, f.hasLines ? null : 'no line numbers'].filter(Boolean).join(', ')).join('; ')})`)
  for (const r of processing) out(`  still being processed: ${r.file.name}`)
  for (const r of refused) err(`  not stored: ${r.file.name}: ${r.detail}`)
  out(`Symbol files: ${stored.length} stored, ${processing.length} still being processed, ${refused.length} not stored.`)
  if (processing.length && !flags['no-wait']) err(`The server did not finish in ${timeout} s. The result will be under Settings → Symbol files.`)

  // A directory can hold a third-party library without symbols, which is no reason to fail a build. A file named by hand is.
  const accepted = stored.length + (flags['no-wait'] ? processing.length : 0)
  if (!accepted || refused.some(r => r.file.explicit || flags.strict)) throw new CliError(accepted ? 'Some symbol files were not stored.' : 'No symbol file was stored.')
  return { stored: stored.length, processing: processing.length, refused: refused.length }
}

module.exports = { symbolsUpload, collectSymbolFiles, detect, describe }
