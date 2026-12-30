/**
 * models.js
 *
 * The engine's input contract. Every input mode (CSV, PDF, plain-English via
 * an LLM, or anything added later) produces loosely-typed "raw" objects and
 * passes them through these validators. Only objects that come back valid
 * ever reach the discount engine, so the engine never has to know where a rule
 * or cart item came from.
 *
 * DiscountRule {
 *   ruleId:      string
 *   scope:       "brand" | "platform" | "product" | "cart"
 *   appliesTo:   string          — brand/platform/product name; "" for cart rules
 *   brand:       string          — product rules only: the product's brand
 *   type:        "percentage" | "flat"
 *   value:       number          — 15 = 15%, or rupees for flat
 *   stackable:   boolean         — must be false for product rules
 *   minCartValue: number         — cart rules only: the amount the cart total is compared with; 0 for item rules
 *   cartOperator: ">" | ">=" | "<" | "<="  — cart rules only: how it is compared
 * }
 *
 * CartItem {
 *   itemId, product, brand, platform: string
 *   basePrice: number            — whole rupees
 * }
 */

export const SCOPES = ['brand', 'platform', 'product', 'cart']
export const TYPES = ['percentage', 'flat']
/** Every accepted spelling of a cart comparison → its canonical form. */
const CART_OPERATORS = { '>': '>', '>=': '>=', '=>': '>=', '≥': '>=', '<': '<', '<=': '<=', '=<': '<=', '≤': '<=' }
export const normalizeCartOperator = (v) => CART_OPERATORS[str(v).replace(/\s+/g, '')] ?? null
/** Upper bound for any rupee amount (Rs.1 crore): keeps arithmetic far from float trouble. */
export const MAX_RUPEES = 10_000_000

const str = (v) => (v === undefined || v === null ? '' : String(v).trim())

/** Parses "Rs.1,299", "₹ 1299", "1299.00", 1299 → 1299. Returns NaN when not a price. */
export function parseRupees(v) {
  if (typeof v === 'number') return v
  const cleaned = str(v).replace(/^(rs\.?|inr|₹)\s*/i, '').replace(/,/g, '').trim()
  if (!/^\d+(\.\d+)?$/.test(cleaned)) return NaN
  return parseFloat(cleaned)
}

function parseBool(v) {
  if (typeof v === 'boolean') return v
  const s = str(v).toLowerCase()
  if (['true', '1', 'yes', 'y'].includes(s)) return true
  if (['false', '0', 'no', 'n', ''].includes(s)) return false
  return null
}

/**
 * Validates a raw rule. Accepts camelCase or snake_case keys so CSV rows and
 * LLM JSON can both be passed straight in.
 * Returns { rule, errors }. `rule` is null when errors is non-empty.
 */
export function validateRule(raw) {
  const errors = []
  const ruleId = str(raw.ruleId ?? raw.rule_id)
  const scope = str(raw.scope).toLowerCase()
  const type = str(raw.type).toLowerCase()
  let appliesTo = str(raw.appliesTo ?? raw.applies_to)
  const brand = str(raw.brand)
  const value = typeof raw.value === 'number' ? raw.value : parseRupees(raw.value)
  const stackable = parseBool(raw.stackable)
  const minRaw = raw.minCartValue ?? raw.min_cart_value
  let minCartValue = str(minRaw) === '' ? 0 : parseRupees(minRaw)

  const operatorRaw = raw.cartOperator ?? raw.cart_operator
  // The column is called min_cart_value, so a file that gives no operator means "at least".
  const cartOperator = str(operatorRaw) === '' ? '>=' : normalizeCartOperator(operatorRaw)

  if (!ruleId) errors.push('rule_id is missing')
  if (!SCOPES.includes(scope)) {
    errors.push(`scope must be brand, platform, product or cart (got "${str(raw.scope) || 'nothing'}")`)
  }
  if (!TYPES.includes(type)) {
    errors.push(`type must be percentage or flat (got "${str(raw.type) || 'nothing'}")`)
  }
  if (!Number.isFinite(value) || value <= 0) {
    errors.push(`value must be a positive number (got "${str(raw.value) || 'nothing'}")`)
  } else if (type === 'percentage' && value >= 100) {
    // Policy choice: a 100% "discount" is a free item, which is a different
    // business decision from a promotion, so it isn't accepted as a rule.
    errors.push(`a percentage discount must be below 100% (got ${value}%)`)
  } else if (value > MAX_RUPEES) {
    errors.push(`value is too large (got ${value})`)
  }
  if (stackable === null) errors.push(`stackable must be true or false (got "${str(raw.stackable)}")`)

  if (scope === 'cart') {
    appliesTo = ''
    // A blank threshold must not quietly become "every cart qualifies". A cart
    // offer for every cart is allowed, but only when someone writes 0 on purpose.
    if (str(minRaw) === '') {
      errors.push('min_cart_value is missing (a cart offer needs a minimum cart value; write 0 to apply it to every cart)')
    } else if (!Number.isFinite(minCartValue) || minCartValue < 0) {
      errors.push(`min_cart_value must be a rupee amount (got "${str(minRaw)}")${/[<>=≥≤]/.test(str(minRaw)) ? '; put the comparison in the cart_operator column' : ''}`)
    } else if (minCartValue === 0 && cartOperator?.startsWith('<')) {
      errors.push(`min_cart_value must be above 0 when cart_operator is ${cartOperator}`)
    }
    if (!cartOperator) errors.push(`cart_operator must be >, >=, < or <= (got "${str(operatorRaw)}")`)
  } else if (SCOPES.includes(scope)) {
    if (!appliesTo) errors.push(`applies_to must name the ${scope} this rule is for`)
    minCartValue = 0
  }

  if (scope === 'product') {
    if (!brand) errors.push('brand is missing (a product rule must name the brand the product belongs to)')
    // Policy: a product offer competes with the other offers, it never adds to them.
    if (stackable) errors.push('a product rule cannot be stackable (set stackable to false)')
  } else if (SCOPES.includes(scope) && brand && !(scope === 'brand' && brand.toLowerCase() === appliesTo.toLowerCase())) {
    // Ignoring the brand here would quietly widen the offer, e.g. to all of Flipkart.
    errors.push(`brand can only be set on a product rule (got "${brand}" on a ${scope} rule)`)
  }

  if (errors.length) return { rule: null, errors }
  return {
    rule: { ruleId, scope, appliesTo, ...(scope === 'product' ? { brand } : {}), type, value, stackable, minCartValue, ...(scope === 'cart' ? { cartOperator } : {}) },
    errors,
  }
}

/** Validates a raw cart item. Returns { item, errors }. */
export function validateCartItem(raw) {
  const errors = []
  const itemId = str(raw.itemId ?? raw.item_id)
  const product = str(raw.product)
  const brand = str(raw.brand)
  const platform = str(raw.platform)
  const priceRaw = raw.basePrice ?? raw.base_price
  const basePrice = parseRupees(priceRaw)

  const missing = []
  if (!itemId) missing.push('item_id')
  if (!product) missing.push('product')
  if (!brand) missing.push('brand')
  if (!platform) missing.push('platform')
  if (str(priceRaw) === '') missing.push('base price')
  if (missing.length) errors.push(`missing ${missing.join(', ')}`)
  else if (!Number.isFinite(basePrice) || basePrice <= 0) {
    errors.push(`base price must be a positive rupee amount (got "${str(priceRaw)}")`)
  } else if (basePrice > MAX_RUPEES) {
    errors.push(`base price is too large (got "${str(priceRaw)}")`)
  }

  if (errors.length) return { item: null, errors }
  return { item: { itemId, product, brand, platform, basePrice: Math.round(basePrice) }, errors }
}

/** Next free id in a RULE-NN / ITEM-NN sequence. */
export function nextId(prefix, existingIds) {
  const re = new RegExp(`^${prefix}-(\\d+)$`, 'i')
  const max = existingIds.reduce((m, id) => {
    const match = re.exec(id)
    return match ? Math.max(m, parseInt(match[1], 10)) : m
  }, 0)
  return `${prefix}-${String(max + 1).padStart(2, '0')}`
}
