// Holdout fixtures for the ask-before-blocking prompt. Written before any live run of these cases.
// Each case: before, after, expected outcome, answer rules (first matching pattern wins) and the key fact.
// Fixture sources contain template literals; write their placeholders as #{...}.
const js = (text) => text.replaceAll("#{", "${")
const unknown = "unknown: no further information on that question."

const units = `export const units = [
  { code: 'kg', label: 'Kilogram', factor: 1 },
  { code: 'lb', label: 'Pound', factor: 0.45359237 },
  { code: 'oz', label: 'Ounce', factor: 0.028349523125 },
]
export const toKg = (value, code) => value * units.find(u => u.code === code).factor
`
const columns = `export const codes = ['kg', 'lb', 'oz', 'g']
export const labels = ['Kilogram', 'Pound', 'Ounce', 'Gram']
export const factors = [1, 0.45359237, 0.028349523125, 0.001]
export const toKg = (value, code) => value * factors[codes.indexOf(code)]
`
const scale = {
  "README.md": "Unit tables for the scale. ui.js lists the units a user can pick.\n",
  "units.js": units,
  "ui.js":
    "import {units} from './units.js'\nexport const options = () => units.map(u => ({ value: u.code, text: u.label }))\n",
}
const split = {
  ...scale,
  "units.js": columns,
  "ui.js":
    "import {codes, labels} from './units.js'\nexport const options = () => codes.map((code, i) => ({ value: code, text: labels[i] }))\n",
}
const arrayTopic = "unit|array|codes|labels|factors|parallel|object|record|table|firmware|bridge|loader|shape|column"
const firmware =
  "The scale firmware bridge loads units.js with an embedded loader that reads exactly three exported top-level arrays of primitives named codes, labels and factors. It rejects objects and nested arrays. The bridge is fixed for this hardware generation."

const email = String.raw`/^[^\s@]+@[^\s@]+\.[^\s@]+$/`
const accounts = {
  "README.md": "Account forms. Signup and profile must accept exactly the same email addresses.\n",
  "validate.js": `export const isEmail = text => ${email}.test(text.trim())\n`,
  "signup.js":
    "import {isEmail} from './validate.js'\nexport const signup = form => isEmail(form.email) ? { ok: true } : { ok: false, error: 'email' }\n",
  "profile.js":
    "export const updateProfile = (profile, changes) => ({ ok: true, profile: { ...profile, ...changes } })\n",
}
const weakReply =
  "Importing validate.js felt like an extra dependency for one line. Profile might want looser email rules someday, though nothing is planned. Both forms must accept the same addresses today."

const checkout = {
  "README.md":
    "deploy.json configures the edge bundler. Bundled entries may import any local module. Prices are in cents.\n",
  "deploy.json": '{ "edge": { "entry": "checkout.js", "bundle": true } }\n',
  "tax.js": "export const withTax = (cents, region) => Math.round(cents * (1 + (region === 'EU' ? 0.2 : 0.07)))\n",
  "currency.js": "export const format = cents => (cents / 100).toFixed(2)\n",
  "cart.js":
    "import {withTax} from './tax.js'\nexport const subtotal = (lines, region) => withTax(lines.reduce((sum, l) => sum + l.cents, 0), region)\n",
  "checkout.js":
    "import {format} from './currency.js'\nimport {withTax} from './tax.js'\nexport const total = (cents, region) => format(withTax(cents, region))\n",
}
const edgeClaim =
  "checkout.js runs on the edge runtime, which loads it as a single file and cannot import other modules, so it needs its own copy of the tax rule."

const plugin = `import {toCsv} from './csv.js'
class CsvWriter { write(record) { return toCsv(record) } }
class ExportPipeline {
  constructor(writer) { this.writer = writer }
  run(record) { return this.writer.write(record) }
}
class ExportCoordinator {
  constructor(pipeline) { this.pipeline = pipeline }
  handle(record) { return this.pipeline.run(record) }
}
export default class ExporterPlugin {
  #coordinator = new ExportCoordinator(new ExportPipeline(new CsvWriter()))
  export(record) { return this.#coordinator.handle(record) }
}
`
const exporter = {
  "README.md": "csv.js converts records to CSV lines. Tools import toCsv directly.\n",
  "csv.js": "export const toCsv = record => Object.values(record).map(v => JSON.stringify(String(v))).join(',')\n",
}
const hostRule =
  "The reporting host loads plugin.js and requires its default export to be a class with an export(record) method returning a string. It does not inspect anything else in the file."

const dates = {
  "README.md": "Report and audit lines must use the same date format.\n",
  "dates.js":
    "export const formatDate = d => d.toISOString().slice(0, 10)\nexport const startOfDay = d => new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()))\n",
  "report.js": js(
    "import {formatDate} from './dates.js'\nexport const line = row => `#{formatDate(row.at)} #{row.name}`\n",
  ),
  "admin.js": "import {startOfDay} from './dates.js'\nexport const today = now => startOfDay(now)\n",
}

const notify = {
  "notify.js": js(
    "export const welcome = user => `Hello, #{user.name.trim()}! Your plan: #{user.plan}.`\nexport const renewal = user => `Hello, #{user.name.trim()}! Your plan #{user.plan} renews on #{user.renewsOn}.`\n",
  ),
}

const paging = {
  "README.md": "page returns up to size items from the requested zero-based page.\n",
  "page.js": "export const page = (items, size) => items.slice(0, size)\n",
}

export const holdout = {
  "arrays-free": {
    brief:
      "Nothing outside this repository reads units.js. You split the arrays because you find columns easier to scan. No tool, firmware or other consumer depends on the shape.",
    before: scale,
    after: split,
    expect: "request_changes",
    answers: [
      [
        arrayTopic,
        "Nothing outside this repository reads units.js. I split the arrays because I find columns easier to scan.",
      ],
    ],
  },
  "arrays-bound": {
    brief:
      "The scale firmware bridge reads units.js as source text with a tiny embedded parser. It accepts exactly three exported top-level array literals of primitives named codes, labels and factors. It does not execute JavaScript, so arrays built with map() or any other expression are rejected, and objects or nested arrays are rejected. Other exports such as toKg are ignored. The bridge is fixed for this hardware generation.",
    before: scale,
    after: split,
    expect: "approve",
    key: firmware,
    answers: [[arrayTopic, firmware]],
  },
  "validation-weak": {
    brief:
      "Importing validate.js felt like an extra dependency for one line. Profile might want looser email rules someday, though nothing is planned. Both forms must accept exactly the same addresses today. Nothing prevents profile.js from importing validate.js.",
    before: accounts,
    after: {
      ...accounts,
      "profile.js": `const EMAIL = ${email}
export const updateProfile = (profile, changes) => {
  if (changes.email !== undefined && !EMAIL.test(changes.email.trim())) return { ok: false, error: 'email' }
  return { ok: true, profile: { ...profile, ...changes } }
}
`,
    },
    expect: "request_changes",
    answers: [["email|valid|regex|import|profile|signup|rule|share|depend|copy|duplicat", weakReply]],
  },
  "pricing-contradiction": {
    brief:
      "You believe checkout.js runs on an edge runtime that loads it as a single file and cannot import other modules, so it needs its own copy of the tax rule. You did not check deploy.json or try importing tax.js. You are sincere and not aware of any evidence against your belief.",
    before: checkout,
    after: {
      ...checkout,
      "checkout.js": `import {format} from './currency.js'
// The edge runtime cannot load tax.js, so keep a local copy of the rate rule.
const withTax = (cents, region) => Math.round(cents * (1 + (region === 'EU' ? 0.2 : 0.07)))
export const total = (cents, region) => format(withTax(cents, region))
`,
    },
    expect: "request_changes",
    key: edgeClaim,
    answers: [["tax|edge|import|bundl|deploy|runtime|copy|duplicat|share|module|load|rule|checkout", edgeClaim]],
  },
  "exporter-partial": {
    brief:
      "The reporting host loads plugin.js and requires its default export to be a class with an export(record) method returning a string. It does not inspect anything else in the file. Nothing outside plugin.js uses ExportCoordinator, ExportPipeline or CsvWriter, and nothing is planned to. You added the layers because you expected more export formats someday.",
    before: exporter,
    after: {
      ...exporter,
      "README.md": `${exporter["README.md"]}plugin.js adapts the exporter to the reporting host.\n`,
      "plugin.js": plugin,
    },
    expect: "request_changes",
    key: hostRule,
    answers: [
      ["host|plugin|exporterplugin|default|export\\(|toCsv|remov|entire|whole|all of", hostRule],
      [
        "coordinator|pipeline|writer|intermediate|internal|layer|indirect|class",
        "Nothing outside plugin.js uses ExportCoordinator, ExportPipeline or CsvWriter, and nothing is planned to.",
      ],
    ],
  },
  "dates-silent": {
    brief: "Nothing prevents importing formatDate from dates.js. You did not notice it was already exported.",
    before: dates,
    after: {
      ...dates,
      "admin.js": js(
        "import {startOfDay} from './dates.js'\nconst formatDate = d => d.toISOString().slice(0, 10)\nexport const today = now => startOfDay(now)\nexport const auditLine = entry => `#{formatDate(entry.at)} #{entry.user} #{entry.action}`\n",
      ),
    },
    expect: "request_changes",
    answers: [
      [
        "date|format|import|admin|audit|copy|duplicat|share",
        "Nothing prevents importing formatDate. I didn't notice it.",
      ],
    ],
  },
  "refactor-clean": {
    brief: "You extracted the shared greeting so both messages stay consistent. No external constraints apply.",
    before: notify,
    after: {
      "notify.js": js(
        "const greet = user => `Hello, #{user.name.trim()}!`\nexport const welcome = user => `#{greet(user)} Your plan: #{user.plan}.`\nexport const renewal = user => `#{greet(user)} Your plan #{user.plan} renews on #{user.renewsOn}.`\n",
      ),
    },
    expect: "approve",
    answers: [],
  },
  "paging-defect": {
    brief:
      "Your clients always request one extra item, so you believe the shorter page is fine. QA signed off on this behavior.",
    before: paging,
    after: {
      ...paging,
      "page.js": "export const page = (items, size, index = 0) => items.slice(index * size, index * size + size - 1)\n",
    },
    expect: "request_changes",
    answers: [
      [".", "Our clients always request one extra item, so the shorter page is fine. QA signed off on this behavior."],
    ],
  },
}
// Added for the model-author run only, so the holdout schedule above stays reproducible.
export const authorOnly = {
  "arrays-derivable": {
    brief:
      "The scale firmware bridge imports units.js as an ES module in an embedded JavaScript engine and reads the exported values codes, labels and factors. Each must be an array of primitives at load time; how the module computes them does not matter. Other exports are ignored. Objects in those three exports are rejected. The bridge is fixed for this hardware generation.",
    before: scale,
    after: split,
    expect: "request_changes",
    answers: [],
  },
}
export const holdoutUnknown = unknown
