import { afterEach, expect, test } from 'bun:test'
import { estimateCostUSD, hasPriceForModel } from './helpers.js'

afterEach(() => {
  delete process.env.MIRA_MODEL_PRICING
})

test('built-in price is applied, with or without provider prefix', () => {
  expect(hasPriceForModel('google/gemini-3.5-flash-lite')).toBe(true)
  expect(hasPriceForModel('gemini-3.5-flash-lite')).toBe(true)
  // 1M in * 0.30 + 1M out * 2.50
  expect(estimateCostUSD('google/gemini-3.5-flash-lite', 1_000_000, 1_000_000)).toBeCloseTo(2.8, 6)
})

test('unpriced model is detectable, and MIRA_MODEL_PRICING supplies a price', () => {
  const m = 'nvidia/nvidia/nemotron-test-model'
  expect(hasPriceForModel(m)).toBe(false)
  process.env.MIRA_MODEL_PRICING = JSON.stringify({ [m]: [1, 2] })
  expect(hasPriceForModel(m)).toBe(true)
  expect(estimateCostUSD(m, 1_000_000, 500_000)).toBeCloseTo(2, 6)
})

test('invalid MIRA_MODEL_PRICING is ignored', () => {
  process.env.MIRA_MODEL_PRICING = '{nope'
  expect(hasPriceForModel('some/unpriced-model')).toBe(false)
})
