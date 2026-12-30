/**
 * csv.js — CSV input adapter.
 *
 * Turns raw CSV text into DiscountRule[] / CartItem[] using the shared
 * validators in engine/models.js. Bad rows are reported and skipped; good rows
 * still load.
 *
 * rules.csv: rule_id, scope, applies_to, type, value, stackable, min_cart_value, brand, cart_operator
 *            (brand is only needed for product rules; files without the column still load)
 *            (cart_operator is optional, for cart rules: >, >=, < or <=. Blank means >=)
 * cart.csv:  item_id, product, brand, platform, base_price
 */

import Papa from 'papaparse'
import { validateRule, validateCartItem } from '../engine/models.js'

function parseRows(csvText) {
  const { data, errors } = Papa.parse(csvText.trim(), {
    header: true,
    skipEmptyLines: true,
    transformHeader: (h) => h.trim().toLowerCase().replace(/\s+/g, '_'),
  })
  // Field-count mismatches are reported per row below; only fatal errors stop the parse.
  const fatal = errors.filter((e) => e.type !== 'FieldMismatch')
  return { rows: data, fatal: fatal.map((e) => e.message) }
}

function collect(csvText, validate, key, idKey) {
  const { rows, fatal } = parseRows(csvText)
  if (fatal.length) return { data: [], errors: fatal }
  const data = []
  const errors = []
  const seen = new Set()
  rows.forEach((row, i) => {
    const result = validate(row)
    const id = result[key]?.[idKey]?.toUpperCase()
    if (result[key] && seen.has(id)) {
      // Two rows with one ID would make "remove RULE-02" or an applied-rule list ambiguous.
      errors.push(`Row ${i + 2} skipped: duplicate ID ${result[key][idKey]}`)
    } else if (result[key]) {
      seen.add(id)
      data.push(result[key])
    } else errors.push(`Row ${i + 2} skipped: ${result.errors.join('; ')}`)
  })
  return { data, errors }
}

export function parseRulesCSV(csvText) {
  return collect(csvText, validateRule, 'rule', 'ruleId')
}

export function parseCartCSV(csvText) {
  return collect(csvText, validateCartItem, 'item', 'itemId')
}
