/**
 * naturalLanguageRule.js — plain-English rule input adapter.
 *
 * Sends the text to /api/parse-rule (which calls the LLM server-side), then
 * validates whatever comes back with the same validateRule() the CSV path
 * uses. Nothing reaches the engine until the user confirms the draft.
 *
 * Result shapes:
 *   { status: 'ok', rule, warnings[] }          → show the confirm/discard card
 *   { status: 'ambiguous', message }            → ask the user to be more specific
 *   { status: 'unsupported', message }          → a real offer the engine can't express (cap, exclusion, date…)
 *   { status: 'error', message }                → network / config / LLM failure
 */

import { validateRule, nextId, normalizeCartOperator, parseRupees } from '../engine/models.js'
import { ruleMatchesItem, formatRupees } from '../engine/discountEngine.js'

/** Product names are the one list that grows with the cart, so they get a size budget
 *  that keeps the request under the server's 8 KB body limit. */
const MAX_PRODUCT_BYTES = 3000
function withinBudget(names) {
  let left = MAX_PRODUCT_BYTES
  return names.filter((n) => (left -= new TextEncoder().encode(JSON.stringify(n)).length + 1) >= 0)
}

const unique = (xs) => [...new Set(xs.filter(Boolean))]

export function contextFrom(rules, cartItems) {
  return {
    brands: unique([...cartItems.map((i) => i.brand), ...rules.filter((r) => r.scope === 'brand').map((r) => r.appliesTo), ...rules.filter((r) => r.scope === 'product').map((r) => r.brand)]),
    platforms: unique([...cartItems.map((i) => i.platform), ...rules.filter((r) => r.scope === 'platform').map((r) => r.appliesTo)]),
    products: withinBudget(unique([...cartItems.map((i) => i.product), ...rules.filter((r) => r.scope === 'product').map((r) => r.appliesTo)])),
  }
}

/** Comparison symbols written right before an amount: "cart value>5000" → [">"]. */
function writtenOperators(text) {
  const found = String(text ?? '').matchAll(/([<>]\s*=|=\s*[<>]|[<>≥≤])\s*(?:rs\.?|inr|₹)?\s*\d/gi)
  return [...found].map((m) => normalizeCartOperator(m[1]))
}

/**
 * Pure step: LLM draft → validated rule or an ambiguity message.
 * Exported for tests; it never calls the network.
 */
export function draftToRule(draft, { rules = [], cartItems = [], text = '' } = {}) {
  if (!draft || typeof draft !== 'object') {
    return { status: 'error', message: 'The LLM response was empty. Please try again.' }
  }
  if (draft.status === 'unsupported') {
    return {
      status: 'unsupported',
      message: draft.clarification || "This offer has a condition the engine can't apply, so it wasn't turned into a rule.",
    }
  }
  if (draft.status === 'ambiguous') {
    return {
      status: 'ambiguous',
      message: draft.clarification || 'That description is missing details. Say how much off, and which brand, platform, product or cart value it applies to.',
    }
  }

  // The model always fills min_cart_value; for a cart rule, 0 almost always means
  // "no threshold was given", and that must not become a discount on every cart.
  if (draft.scope === 'cart' && !(Number(draft.min_cart_value ?? draft.minCartValue) > 0)) {
    return {
      status: 'ambiguous',
      message: 'Say the minimum cart value for this cart offer, for example "10% off carts of Rs.4,000 or more".',
    }
  }

  if (draft.scope === 'cart') {
    // ">" and ">=" differ for a cart of exactly that amount, so never assume one. When the
    // person typed a symbol, the model's reading also has to agree with it.
    const operator = normalizeCartOperator(draft.cart_operator ?? draft.cartOperator)
    const written = writtenOperators(text)
    if (!operator || written.length > 1 || (written.length === 1 && written[0] !== operator)) {
      const amount = formatRupees(parseRupees(draft.min_cart_value ?? draft.minCartValue))
      return {
        status: 'ambiguous',
        message: `Say how the cart value compares with one amount, for example "more than ${amount}", "${amount} or more", "less than ${amount}" or "${amount} or less".`,
      }
    }
  }

  const norm = (s) => s.trim().toLowerCase()
  const named = (v) => (v && norm(String(v)) !== 'unknown' ? String(v).trim() : '')
  if (draft.scope === 'product') {
    const product = named(draft.applies_to ?? draft.appliesTo)
    if (!product || !named(draft.brand)) {
      // Suggest the brand when the cart knows it, but let the person say it.
      const known = cartItems.find((i) => norm(i.product) === norm(product))
      const example = known ? `${known.product} from ${known.brand}` : 'Cushion Cover from Natura Casa'
      return {
        status: 'ambiguous',
        message: `Say which product and which brand it belongs to, for example "10% off ${example}".`,
      }
    }
    if (draft.stackable) {
      return {
        status: 'unsupported',
        message: "Product offers can't be stacked with other offers. Describe it without stacking, and the customer gets it whenever it is the best offer for that product.",
      }
    }
  }

  const { rule, errors } = validateRule({
    ...draft,
    brand: named(draft.brand),
    rule_id: nextId('RULE', rules.map((r) => r.ruleId)),
  })
  if (!rule) {
    // The model said "ok" but produced something the engine can't use. Surface it
    // as unresolvable rather than guessing a fix.
    return {
      status: 'ambiguous',
      message: `Couldn't turn that into a valid rule: ${errors.join('; ')}. Please be more specific.`,
    }
  }

  const warnings = []
  if (rule.scope === 'brand' && !cartItems.some((i) => norm(i.brand) === norm(rule.appliesTo))) {
    warnings.push(`No item in the current cart is from the brand "${rule.appliesTo}", so this rule won't change today's prices.`)
  }
  if (rule.scope === 'platform' && !cartItems.some((i) => norm(i.platform) === norm(rule.appliesTo))) {
    warnings.push(`No item in the current cart is sold on "${rule.appliesTo}", so this rule won't change today's prices.`)
  }
  if (rule.scope === 'product' && !cartItems.some((i) => ruleMatchesItem(i, rule))) {
    warnings.push(`No item in the current cart is "${rule.appliesTo}" from ${rule.brand}, so this rule won't change today's prices.`)
  }
  const sameTarget = rules.filter((r) => r.scope === rule.scope && norm(r.appliesTo) === norm(rule.appliesTo) &&
    norm(r.brand ?? '') === norm(rule.brand ?? ''))
  const duplicate = sameTarget.find((r) =>
    r.type === rule.type && r.value === rule.value && r.stackable === rule.stackable &&
    r.minCartValue === rule.minCartValue && r.cartOperator === rule.cartOperator)
  if (duplicate) warnings.push(`This looks the same as ${duplicate.ruleId}.`)
  else if (sameTarget.length) {
    const target = rule.scope === 'cart' ? 'The cart' : rule.appliesTo
    const list = sameTarget.map((r) => `${r.ruleId}: ${r.type === 'percentage' ? `${r.value}%` : `Rs.${r.value}`} off${r.stackable ? ', stackable' : ''}`).join('; ')
    warnings.push(`${target} already has an offer (${list}). Check whether this one should replace it.`)
  }

  return { status: 'ok', rule, warnings }
}

export async function parseRuleFromText(text, { rules = [], cartItems = [] } = {}, fetchImpl = fetch) {
  let res
  try {
    res = await fetchImpl('/api/parse-rule', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text, context: contextFrom(rules, cartItems) }),
    })
  } catch {
    return { status: 'error', message: 'Could not reach the rule parser. Check your connection and try again.' }
  }
  let body = null
  try { body = await res.json() } catch { /* handled below */ }
  if (!res.ok) {
    return { status: 'error', message: body?.error || `The rule parser failed (HTTP ${res.status}).` }
  }
  return draftToRule(body?.draft, { rules, cartItems, text })
}
