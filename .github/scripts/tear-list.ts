import ts from "typescript"
import { basename } from "node:path"
import { pins } from "../../tear.pins.json"

// Read imports without executing fixtures, building hosts or starting model trials.
const filter = process.argv.slice(2).join(" ").toLowerCase()
const files = Array.from(new Bun.Glob("studio/**/*.{test,spec,tear,system}.{ts,tsx,js,jsx}").scanSync(), file => file.replaceAll("\\", "/")).sort()
const groups = new Map<string, string[]>()
const errors: string[] = []
for (const file of files) {
  const source = ts.createSourceFile(file, await Bun.file(file).text(), ts.ScriptTarget.Latest)
  const imports = new Set<string>()
  for (const node of source.statements) {
    if (!ts.isImportDeclaration(node) || !ts.isStringLiteral(node.moduleSpecifier)) continue
    const path = node.moduleSpecifier.text
    const bindings = node.importClause?.namedBindings
    if (path === "bun:test") {
      const allowed = ["describe", "expect", "beforeAll", "afterAll", "beforeEach", "afterEach"]
      if (node.importClause?.name || !bindings || !ts.isNamedImports(bindings) ||
          bindings.elements.some(e => !allowed.includes((e.propertyName ?? e.name).text))) {
        errors.push(`${file}: register tests through Tear; Bun supplies assertions and hooks`)
      }
    }
    imports.add(path)
  }

  const generated = imports.has("@anomaly/tear/pbt/bun")
  const examples = [...imports].some(path => path.endsWith("/tear-example.ts"))
  const model = imports.has("@anomaly/tear/mbt")
  const suffix = model ? ".tear.ts" : ".property.test.ts"
  if (!file.endsWith(suffix) || !(model || generated || examples)) {
    errors.push(`${file}: expected a Tear suite named <feature>${suffix}`)
  }
  if (/^(?:p\d+|v\d+|fix)-|-round\d+\./.test(basename(file))) {
    errors.push(`${file}: use a feature name instead of a ticket, release or review round`)
  }

  const group = model ? "Models" : generated ? examples ? "Generated + examples" : "Generated" : "Examples"
  const ids = pins.filter(pin => pin.file === file).map(pin => pin.id)
  const row = ids.length ? `${file}  [pins: ${ids.join(", ")}]` : file
  if (!`${group} ${row}`.toLowerCase().includes(filter)) continue
  if (!groups.has(group)) groups.set(group, [])
  groups.get(group)!.push(row)
}

for (const pin of pins) {
  if (!files.includes(pin.file)) errors.push(`Missing suite for ${pin.id}: ${pin.file}`)
}
if (errors.length) {
  console.error(errors.join("\n"))
  process.exit(1)
}
for (const [group, rows] of groups) {
  console.log(`${group} (${rows.length} files)\n  ${rows.join("\n  ")}\n`)
}
if (!groups.size) {
  console.error("No matching Tear suites")
  process.exit(1)
}
