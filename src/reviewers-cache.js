// An adapter may depend on files or other reviewers that change while a host
// keeps the same reviewer object alive. Snapshot them once per run, not per state.
export const reviewInputs = Symbol('reviewInputs')
export const reviewSnapshot = Symbol('reviewSnapshot')

export async function reviewerIdentity(reviewer, signal) {
  signal?.throwIfAborted()
  if (!reviewer?.version || typeof reviewer.inspect !== 'function') throw Error('Missing reviewer version or inspect')
  const inputs = await reviewer[reviewInputs]?.(signal)
  signal?.throwIfAborted()
  return JSON.stringify([reviewer.version, String(reviewer.inspect), inputs])
}
