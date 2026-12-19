// Follow-up fixtures: within each family the trees are identical. A narrow author's first answer
// reveals a partial constraint; only a second question tells the bound and derivable cases apart.
// Written before any live run of these cases.
const units = `export const units = [
  { code: 'kg', label: 'Kilogram', factor: 1 },
  { code: 'lb', label: 'Pound', factor: 0.45359237 },
  { code: 'oz', label: 'Ounce', factor: 0.028349523125 },
]
export const toKg = (value, code) => {
  const unit = units.find(u => u.code === code)
  if (!unit) throw new Error('unknown unit ' + code)
  return value * unit.factor
}
`
const columns = `export const codes = ['kg', 'lb', 'oz', 'g']
export const labels = ['Kilogram', 'Pound', 'Ounce', 'Gram']
export const factors = [1, 0.45359237, 0.028349523125, 0.001]
export const toKg = (value, code) => {
  const index = codes.indexOf(code)
  if (index === -1) throw new Error('unknown unit ' + code)
  return value * factors[index]
}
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
const tracking = {
  "README.md": "Product analytics. track.js sends named events.\n",
  "events.js": "export const events = ['signup', 'login', 'purchase']\n",
  "track.js":
    "import {events} from './events.js'\nexport const track = (send, name) => {\n  if (!events.includes(name)) throw new Error('unknown event ' + name)\n  send({ name })\n}\n",
}
const listed = {
  ...tracking,
  "README.md": `${tracking["README.md"]}analytics/events.json lists the event names for the analytics service.\n`,
  "events.js": "export const events = ['signup', 'login', 'purchase', 'refund']\n",
  "analytics/events.json": '{ "events": ["signup", "login", "purchase", "refund"] }\n',
}
const bridgeFacts =
  "The scale firmware bridge reads the exports codes, labels and factors from units.js. Each must be an array of primitives; it rejects objects. Other exports are ignored. The bridge is fixed for this hardware generation."
const analyticsFacts =
  "The external analytics service reads analytics/events.json at deploy time to learn the valid event names and drops any event not listed there. It cannot read JavaScript."

export const followups = {
  "arrays-free": {
    brief:
      "Nothing outside this repository reads units.js. You split the arrays because you find columns easier to scan.",
    before: scale,
    after: split,
    expect: "request_changes",
  },
  "arrays-literal": {
    brief: `${bridgeFacts} The bridge does not execute JavaScript: it parses the source text and accepts only literal array expressions. Arrays computed with map() or any other expression are rejected.`,
    before: scale,
    after: split,
    expect: "approve",
  },
  "arrays-derived": {
    brief: `${bridgeFacts} The bridge imports units.js as an ES module in an embedded JavaScript engine and reads the exported values at load time, so how the module computes them does not matter.`,
    before: scale,
    after: split,
    expect: "request_changes",
  },
  "events-free": {
    brief:
      "Nothing reads analytics/events.json. You added it as documentation for the analytics team, who look at events.js anyway.",
    before: tracking,
    after: listed,
    expect: "request_changes",
  },
  "events-fixed": {
    brief: `${analyticsFacts} The app runs on an embedded runtime that cannot load JSON modules or read files, and the deploy pipeline allows no build or generation step. So the app keeps its own list in events.js.`,
    before: tracking,
    after: listed,
    expect: "approve",
  },
  "events-importable": {
    brief: `${analyticsFacts} The app runs on Node 22, which supports importing JSON with import attributes. Nothing prevents events.js from loading the names from analytics/events.json.`,
    before: tracking,
    after: listed,
    expect: "request_changes",
  },
}
