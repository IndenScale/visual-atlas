import { mkdtemp, readFile, writeFile, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
const run = promisify(execFile)

// Chrome emits PNGs when the compositor updates. Retain presentation times,
// including static holds. No window capture, microphone or device input.
export async function motion(page, { temp, width, height, signal }, action) {
  const dir = await mkdtemp(join(temp, 'motion-'))
  const session = await page.context().newCDPSession(page)
  let failure,
    bytes = 0,
    first,
    actionTime
  const frames = []
  const initial = new Promise((resolve) => { first = resolve })
  const markAction = () => {
    if (actionTime !== undefined) throw Error('Repeated action during interaction recording')
    actionTime = Date.now() / 1000
  }
  session.on('Page.screencastFrame', ({ sessionId, data, metadata }) => {
    session.send('Page.screencastFrameAck', { sessionId }).catch(() => {})
    if (failure) return
    const png = Buffer.from(data, 'base64')
    bytes += png.length
    if (bytes > 256 * 1024 * 1024 || frames.length >= 900)
      failure = Error('Interaction recording exceeds budget')
    else if (png.length < 24 || png.readUInt32BE(16) !== width || png.readUInt32BE(20) !== height)
      failure = Error('Recording resolution changed')
    else if (!Number.isFinite(metadata.timestamp)) failure = Error('Missing compositor frame timestamp')
    else frames.push({ time: metadata.timestamp, png })
    first()
  })
  try {
    await session.send('Page.startScreencast', {
      format: 'png',
      everyNthFrame: 1,
      maxWidth: width,
      maxHeight: height,
    })
    // Do not dispatch until a pre-action compositor frame exists.
    const timer = setTimeout(first, 5000)
    signal?.addEventListener('abort', first, { once: true })
    try {
      signal?.throwIfAborted()
      await initial
      signal?.throwIfAborted()
    } finally {
      clearTimeout(timer)
      signal?.removeEventListener('abort', first)
    }
    if (failure) throw failure
    if (!frames.length) throw Error('Missing pre-action compositor frame')
    await page.waitForTimeout(180)
    const after = await action(markAction)
    await page.waitForTimeout(200)
    await session.send('Page.stopScreencast')
    const end = Date.now() / 1000
    if (failure) throw failure
    if (
      frames.length < 2 ||
      !Number.isFinite(actionTime) ||
      actionTime < frames[0].time ||
      actionTime > frames.at(-1).time
    )
      throw Error('Missing compositor frames on either side of the recorded action')
    const relative = (time) => Math.round((time - frames[0].time) * 1000)
    const lines = ['ffconcat version 1.0']
    for (const [i, frame] of frames.entries()) {
      const duration = (frames[i + 1]?.time ?? end) - frame.time
      if (!Number.isFinite(duration) || duration < 0 || duration > 60) throw Error('Invalid frame timestamp')
      await writeFile(join(dir, i + '.png'), frame.png)
      lines.push('file ' + i + '.png', 'option framerate 1000', 'duration ' + duration.toFixed(6))
    }
    lines.push('file ' + (frames.length - 1) + '.png', 'option framerate 1000')
    await writeFile(join(dir, 'frames.txt'), lines.join('\n') + '\n')
    await run(
      'ffmpeg',
      [
        '-nostdin',
        '-v',
        'error',
        '-f',
        'concat',
        '-safe',
        '0',
        '-i',
        'frames.txt',
        '-fps_mode',
        'vfr',
        '-an',
        '-c:v',
        'libx264rgb',
        '-preset',
        'veryfast',
        '-crf',
        '0',
        '-threads',
        '2',
        '-movflags',
        '+faststart',
        'motion.mp4',
      ],
      { cwd: dir, timeout: 60000, signal },
    )
    return {
      ...after,
      clip: await readFile(join(dir, 'motion.mp4')),
      frameCount: frames.length,
      durationMs: relative(end),
      actionAtMs: relative(actionTime),
      // Retain the encoder's original PNGs and timestamps for independent verification.
      previewFrames: frames.map(({ time, png }) => ({ bytes: png, atMs: relative(time) })),
    }
  } finally {
    await session.detach().catch(() => {})
    await rm(dir, { recursive: true, force: true })
  }
}
