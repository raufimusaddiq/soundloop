import { gen, property } from "@anomaly/tear/pbt"
import { propTest } from "@anomaly/tear/pbt/bun"

// Fixed fixtures run in Tear's explicit-example phase only. Profile overrides
// must never repeat a stateful fixture (e.g. installing a pack or starting a host).
function register(run: typeof propTest | typeof propTest.skip) {
  return (name: string, check: () => unknown, timeout?: number) => {
    const fixture = property(gen.constant(name), async () => { await check() }).example([name])
    run(name, { maxRuns: 0, timeout, testId: `example:${name}`, env: {
      PBT_SEED: process.env.PBT_SEED,
      PBT_STATS: process.env.PBT_STATS,
    } }, fixture)
  }
}

const skip = register(propTest.skip)
const run = register(propTest)
export const exampleTest = Object.assign(run, { skip, skipIf: (condition: boolean) => condition ? skip : run })
