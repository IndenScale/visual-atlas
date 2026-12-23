// A single disposable viewport for replaying an ordered evidence contract.
export async function replay(cases, { open, save, fail, signal }) {
  let active
  for (const scenario of cases) {
    signal?.throwIfAborted()
    try {
      active = await open(scenario)
      const evidence = await active.capture()
      await save(scenario, evidence)
    } catch (error) {
      if (!fail) throw error
      await fail(scenario, error)
    } finally {
      await active?.dispose()
      active = undefined
    }
  }
}
