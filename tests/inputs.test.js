import { describe, it, expect } from 'vitest'
import fs from 'fs'
import * as pdfjs from 'pdfjs-dist/legacy/build/pdf.mjs'
import { parseRulesCSV } from '../src/inputs/csv.js'
import { cartFromTextRuns, textRunsFromPdf } from '../src/inputs/pdfCart.js'
import { draftToRule, contextFrom } from '../src/inputs/naturalLanguageRule.js'
import { validateRule } from '../src/engine/models.js'

const pdf = async (path) => cartFromTextRuns(await textRunsFromPdf(new Uint8Array(fs.readFileSync(path)), pdfjs))

describe('CSV rules', () => {
  it('reports bad rows by number and keeps the good ones', () => {
    const { data, errors } = parseRulesCSV(
      'rule_id,scope,applies_to,type,value,stackable,min_cart_value\n' +
      'A,platform,Flipkart,percentage,10,true,\n' +
      'B,region,India,percentage,10,false,\n' +
      'C,cart,,percentage,abc,false,4000\n'
    )
    expect(data.map((r) => r.ruleId)).toEqual(['A'])
    expect(errors[0]).toMatch(/^Row 3 skipped: scope must be/)
    expect(errors[1]).toMatch(/^Row 4 skipped: value must be/)
  })

  it('rejects a cart rule with a blank threshold, but accepts an explicit 0', () => {
    const { data, errors } = parseRulesCSV(
      'rule_id,scope,applies_to,type,value,stackable,min_cart_value\n' +
      'A,cart,,percentage,10,false,\n' +
      'B,cart,,flat,50,false,0\n'
    )
    expect(data.map((r) => r.ruleId)).toEqual(['B'])
    expect(errors[0]).toMatch(/^Row 2 skipped: min_cart_value is missing/)
  })

  it('skips a second row with the same rule ID', () => {
    const { data, errors } = parseRulesCSV(
      'rule_id,scope,applies_to,type,value,stackable\n' +
      'RULE-01,brand,X,flat,100,false\n' +
      'rule-01,brand,Y,flat,50,false\n'
    )
    expect(data.map((r) => r.appliesTo)).toEqual(['X'])
    expect(errors).toEqual(['Row 3 skipped: duplicate ID rule-01'])
  })

  it('reads cart_operator, and treats a blank one as "at least"', () => {
    const load = (op, min = 5000) => parseRulesCSV(
      `rule_id,scope,applies_to,type,value,stackable,min_cart_value,cart_operator\nC1,cart,,percentage,10,false,${min},${op}`)
    for (const [written, op] of [['>', '>'], ['>=', '>='], ['≥', '>='], ['<', '<'], ['<=', '<='], ['', '>=']]) {
      expect(load(written).data[0].cartOperator).toBe(op)
    }
    expect(load('about').errors[0]).toContain('cart_operator must be >, >=, < or <= (got "about")')
    expect(load('', '>5000').errors[0]).toContain('put the comparison in the cart_operator column')
    expect(load('<', 0).errors[0]).toContain('must be above 0')
  })

  it('still reads the original 6-column rules.csv (no min_cart_value column)', () => {
    const { data, errors } = parseRulesCSV('rule_id,scope,applies_to,type,value,stackable\nA,brand,X,flat,100,false')
    expect(errors).toEqual([])
    expect(data[0]).toMatchObject({ minCartValue: 0 })
  })
})

describe('PDF cart', () => {
  it('reads the sample cart PDF into the same items as cart.csv', async () => {
    const { items, errors, meta } = await pdf('sample-data/cart.pdf')
    expect(errors).toEqual([])
    expect(meta.heading).toContain('OP-9921')
    expect(items).toHaveLength(6)
    expect(items[0]).toEqual({ itemId: 'ITEM-01', product: 'Cushion Cover', brand: 'Natura Casa', platform: 'Amazon India', basePrice: 1299 })
    expect(items[3]).toMatchObject({ product: 'Ceramic Vase', platform: 'Noon', basePrice: 2499 })
  })

  it('skips malformed rows with a reason and keeps the rest', async () => {
    const { items, errors } = await pdf('sample-data/cart-malformed.pdf')
    expect(items.map((i) => i.product)).toEqual(['Cushion Cover', 'Desk Organiser'])
    expect(items.map((i) => i.itemId)).toEqual(['ITEM-01', 'ITEM-02'])
    expect(errors).toHaveLength(3)
    expect(errors[0]).toMatch(/^Row 2 skipped \("Bed Sheet Set.*\): missing Base Price$/)
    expect(errors.join('\n')).toMatch(/Wall Shelf.*base price must be a positive rupee amount \(got "Rs.TBD"\)/)
    expect(errors[2]).toMatch(/^Row 4 skipped .*: missing Brand$/)
  })

  // PDFs printed from a browser (HTML tables), not made by our own generator.
  it.each([
    ['chrome-bordered.pdf', 6],
    ['chrome-rupee-symbol-total-row.pdf', 6], // "₹ 1,299", right-aligned prices, a Total row
  ])('reads %s', async (file, count) => {
    const { items, errors } = await pdf(`tests/fixtures/${file}`)
    expect(errors).toEqual([])
    expect(items).toHaveLength(count)
    expect(items.map((i) => i.basePrice)).toEqual([1299, 849, 599, 2499, 449, 899])
  })

  it('joins product, brand and platform names that wrap onto several lines', async () => {
    const { items, errors } = await pdf('tests/fixtures/chrome-wrapped-cells.pdf')
    expect(errors).toEqual([])
    expect(items[0]).toMatchObject({
      product: 'Premium Handwoven Cotton Cushion Cover Set', brand: 'Natura Casa', platform: 'Amazon India', basePrice: 1299,
    })
    expect(items[1]).toMatchObject({ product: 'Wall Shelf', basePrice: 599 })
  })

  it('falls back to splitting on wide gaps when a row is one text run', () => {
    const runs = [
      { str: 'Product   Brand   Platform   Base Price', x: 10, y: 700, page: 1 },
      { str: 'Wall Shelf    LivSpace Pro    Amazon India    Rs.599', x: 10, y: 680, page: 1 },
      { str: 'Vase | Nordic Basics | Noon | 1,250', x: 10, y: 660, page: 1 },
    ]
    const { items, errors } = cartFromTextRuns(runs)
    expect(errors).toEqual([])
    expect(items.map((i) => i.basePrice)).toEqual([599, 1250])
  })

  it('explains a PDF with no table header', () => {
    const { items, errors } = cartFromTextRuns([{ str: 'Hello world', x: 0, y: 0, page: 1 }])
    expect(items).toEqual([])
    expect(errors[0]).toMatch(/Product, Brand, Platform and Base Price/)
  })

  it('explains a PDF with no text layer', () => {
    expect(cartFromTextRuns([]).errors[0]).toMatch(/scanned image/)
  })
})

describe('LLM draft → rule', () => {
  const ctx = {
    rules: parseRulesCSV(fs.readFileSync('sample-data/rules.csv', 'utf8')).data,
    cartItems: [{ itemId: 'ITEM-01', product: 'Cushion Cover', brand: 'Natura Casa', platform: 'Amazon India', basePrice: 1299 }],
  }
  const ok = (o) => ({ status: 'ok', applies_to: '', stackable: false, min_cart_value: 0, clarification: '', ...o })

  it('turns the brief\'s first example into RULE-05', () => {
    const res = draftToRule(ok({ scope: 'brand', applies_to: 'Natura Casa', type: 'percentage', value: 20, stackable: true }), ctx)
    expect(res.rule).toEqual({ ruleId: 'RULE-05', scope: 'brand', appliesTo: 'Natura Casa', type: 'percentage', value: 20, stackable: true, minCartValue: 0 })
    // Natura Casa already has RULE-02, so the operator is told before confirming.
    expect(res.warnings).toEqual(['Natura Casa already has an offer (RULE-02: Rs.150 off). Check whether this one should replace it.'])
  })

  it('refuses a cart rule with no threshold instead of discounting every cart', () => {
    const res = draftToRule(ok({ scope: 'cart', type: 'percentage', value: 10, min_cart_value: 0 }), ctx)
    expect(res.status).toBe('ambiguous')
    expect(res.message).toMatch(/minimum cart value/)
  })

  it('passes an "unsupported" answer through without making a rule', () => {
    const res = draftToRule(ok({ status: 'unsupported', scope: 'platform', applies_to: 'Flipkart', type: 'percentage', value: 15, clarification: 'The engine cannot cap a discount at Rs.200.' }), ctx)
    expect(res).toEqual({ status: 'unsupported', message: 'The engine cannot cap a discount at Rs.200.' })
  })

  it('flags an exact duplicate', () => {
    const res = draftToRule(ok({ scope: 'platform', applies_to: 'flipkart', type: 'percentage', value: 10, stackable: true }), ctx)
    expect(res.warnings).toContain('This looks the same as RULE-03.')
  })

  it('cart rule keeps its threshold and drops applies_to', () => {
    const res = draftToRule(ok({ scope: 'cart', applies_to: 'everything', type: 'percentage', value: 10, min_cart_value: 5000, cart_operator: '>' }), ctx)
    expect(res.rule).toMatchObject({ scope: 'cart', appliesTo: '', minCartValue: 5000, cartOperator: '>' })
  })

  const cartDraft = (cart_operator) => ok({ scope: 'cart', type: 'percentage', value: 10, min_cart_value: 5000, cart_operator })

  it('asks instead of assuming when a cart rule has no comparison', () => {
    for (const op of [undefined, '', 'none', '=']) {
      const res = draftToRule(cartDraft(op), ctx)
      expect(res.status).toBe('ambiguous')
      expect(res.message).toContain('"more than Rs.5,000", "Rs.5,000 or more"')
    }
  })

  it('does not accept a comparison that contradicts the symbol the person typed', () => {
    const parse = (text, op) => draftToRule(cartDraft(op), { ...ctx, text })
    expect(parse('10% off on cart value>5000', '>').rule.cartOperator).toBe('>')
    expect(parse('10% off on cart value>5000', '>=').status).toBe('ambiguous')
    expect(parse('10% off on cart value > = Rs.5,000', '>=').rule.cartOperator).toBe('>=')
    expect(parse('10% off on cart value ≥ ₹5000', '>').status).toBe('ambiguous')
    expect(parse('10% off if 5000 < cart value', '>').rule.cartOperator).toBe('>')
    expect(parse('10% off if cart >2000 and <5000', '<').status).toBe('ambiguous')
    expect(parse('10% off if cart is more than 5000', '>').rule.cartOperator).toBe('>')
  })

  it('passes the model\'s clarification through for ambiguous input', () => {
    const res = draftToRule({ status: 'ambiguous', clarification: 'How much off, and from what cart value?' }, ctx)
    expect(res).toEqual({ status: 'ambiguous', message: 'How much off, and from what cart value?' })
  })

  it('treats an "ok" answer that fails validation as unresolvable, not as a rule', () => {
    const res = draftToRule(ok({ scope: 'unknown', type: 'percentage', value: 0 }), ctx)
    expect(res.status).toBe('ambiguous')
    expect(res.message).toMatch(/scope must be/)
    expect(res.message).toMatch(/value must be a positive number/)
  })

  it('rejects percentages of 100 or more', () => {
    expect(draftToRule(ok({ scope: 'platform', applies_to: 'Flipkart', type: 'percentage', value: 150 }), ctx).status).toBe('ambiguous')
  })

  it('warns when the rule matches nothing in the cart', () => {
    const res = draftToRule(ok({ scope: 'platform', applies_to: 'Myntra', type: 'flat', value: 100 }), ctx)
    expect(res.status).toBe('ok')
    expect(res.warnings[0]).toMatch(/Myntra/)
  })

  it('handles garbage from the API without throwing', () => {
    expect(draftToRule(null, ctx).status).toBe('error')
    expect(draftToRule('nope', ctx).status).toBe('error')
  })
})

describe('product rules from CSV and plain English', () => {
  const cartItems = [{ itemId: 'ITEM-01', product: 'Cushion Cover', brand: 'Natura Casa', platform: 'Amazon India', basePrice: 1299 }]
  const draft = (o) => ({ status: 'ok', scope: 'product', applies_to: 'Cushion Cover', brand: 'Natura Casa', type: 'percentage', value: 10, stackable: false, min_cart_value: 0, clarification: '', ...o })

  it('loads product rules from CSV and rejects ones with no brand or marked stackable', () => {
    const { data, errors } = parseRulesCSV(
      'rule_id,scope,applies_to,type,value,stackable,min_cart_value,brand\n' +
      'A,product,Cushion Cover,percentage,10,false,,Natura Casa\n' +
      'B,product,Cushion Cover,flat,100,false,,\n' +
      'C,product,Cushion Cover,flat,100,true,,Natura Casa\n' +
      'D,platform,Flipkart,percentage,10,false,,Natura Casa\n' +
      'E,brand,Natura Casa,percentage,10,false,,\n'
    )
    expect(data.map((r) => r.ruleId)).toEqual(['A', 'E'])
    expect(data[0]).toEqual({ ruleId: 'A', scope: 'product', appliesTo: 'Cushion Cover', brand: 'Natura Casa', type: 'percentage', value: 10, stackable: false, minCartValue: 0 })
    expect(errors[0]).toMatch(/Row 3 skipped: brand is missing/)
    expect(errors[1]).toMatch(/Row 4 skipped: a product rule cannot be stackable/)
    expect(errors[2]).toMatch(/Row 5 skipped: brand can only be set on a product rule/)
  })

  it('accepts percentage and flat drafts', () => {
    expect(draftToRule(draft(), { cartItems })).toMatchObject({ status: 'ok', warnings: [], rule: { scope: 'product', appliesTo: 'Cushion Cover', brand: 'Natura Casa', type: 'percentage', stackable: false } })
    expect(draftToRule(draft({ type: 'flat', value: 200 }), { cartItems }).rule).toMatchObject({ type: 'flat', value: 200 })
  })

  it.each(['', 'unknown', undefined])('asks for the brand when it is %j', (brand) => {
    const res = draftToRule(draft({ brand }), { cartItems })
    expect(res.status).toBe('ambiguous')
    expect(res.message).toContain('10% off Cushion Cover from Natura Casa')
  })

  it('refuses a stackable product offer instead of quietly dropping the stacking', () => {
    expect(draftToRule(draft({ stackable: true }), { cartItems })).toMatchObject({ status: 'unsupported', message: expect.stringMatching(/can't be stacked/) })
  })

  it('warns when that brand has no such product, and only compares offers on the same brand', () => {
    const other = { ruleId: 'RULE-01', scope: 'product', appliesTo: 'Cushion Cover', brand: 'LivSpace Pro', type: 'percentage', value: 10, stackable: false, minCartValue: 0 }
    expect(draftToRule(draft(), { rules: [other], cartItems }).warnings).toEqual([])
    const res = draftToRule(draft({ brand: 'LivSpace Pro' }), { rules: [other], cartItems })
    expect(res.warnings[0]).toMatch(/No item in the current cart is "Cushion Cover" from LivSpace Pro/)
    expect(res.warnings[1]).toBe('This looks the same as RULE-01.')
  })

  it('keeps the request under the server body limit for a very large cart', () => {
    const big = Array.from({ length: 500 }, (_, i) => ({ ...cartItems[0], product: `A fairly long product name number ${i}` }))
    const context = contextFrom([], big)
    expect(context.products[0]).toBe(big[0].product)
    expect(JSON.stringify({ text: 'x'.repeat(500), context }).length).toBeLessThan(8000)
  })
})

describe('validateRule', () => {
  it('accepts Rs-formatted strings from any source', () => {
    expect(validateRule({ rule_id: 'R', scope: 'cart', type: 'flat', value: 'Rs.250', stackable: 'no', min_cart_value: 'Rs.3,000' }).rule)
      .toMatchObject({ value: 250, minCartValue: 3000, stackable: false })
  })
})
