import { expect, test } from 'vitest';
import { getCatalogue } from '../src/catalogue.js';
import { statusAt } from '../src/orders.js';
import { normaliseAllergens, tighten, whyBlocked } from '../src/rules.js';
import type { Dish } from '../src/types.js';
import { isYes, replyLanguage, understand } from '../src/understand.js';

const dish = (changes: Partial<Dish>): Dish => ({
  id: 'D1', restaurant_id: 'R1', name: 'Idli', veg_type: 'veg', jain_friendly: true, spice_level: 1, allergens: [], price: 100, prep_minutes: 10, rating: 4, ...changes });

test('finds an allergen even when the tag is missing', () => {
  expect(whyBlocked(dish({ name: 'Peanut Chikki' }), { diet: 'veg', allergens: ['peanut'] })?.kind).toBe('allergen');
  expect(whyBlocked(dish({ veg_type: 'egg' }), { diet: 'nonveg', allergens: ['egg'] })?.kind).toBe('allergen');
});

test('each diet allows only its own dishes', () => {
  const egg = dish({ veg_type: 'egg' });
  expect(whyBlocked(egg, { diet: 'eggetarian', allergens: [] })).toBeNull();
  expect(whyBlocked(egg, { diet: 'veg', allergens: [] })?.kind).toBe('diet');
  expect(whyBlocked(dish({ jain_friendly: false }), { diet: 'jain', allergens: [] })?.kind).toBe('diet');
});

test('everyday allergy words are understood and unknown ones are refused', () => {
  expect(normaliseAllergens(['Milk', 'nuts']).sort()).toEqual(['dairy', 'peanut', 'tree_nut']);
  expect(() => normaliseAllergens(['mustard'])).toThrow(/can't check/);
});

test('chat can make the rules stricter but never looser', () => {
  const jain = { diet: 'jain' as const, allergens: ['peanut'], city: '', address: '', lat: 0, lng: 0, budget: null };
  expect(tighten(jain, { diet: 'nonveg', allergens: [] })).toMatchObject({ diet: 'jain', allergens: ['peanut'] });
});

test('only a plain agreement counts as yes', () => {
  for (const yes of ['yes', 'Yes please!', 'ok go ahead', 'haan ji', 'place the order', 'yes, order it']) expect(isYes(yes), yes).toBe(true);
  for (const no of ['yes but make it two', 'yes?', 'is it spicy?', 'yesterday', 'order biryani', 'no', 'ok under 300']) expect(isYes(no), no).toBe(false);
});

test('reads limits, allergies and quantities from English and Hinglish', async () => {
  const catalogue = await getCatalogue();
  expect(understand("order something spicy under ₹300 that arrives in 30 minutes, no peanuts, I'm vegetarian", catalogue)).toMatchObject({
    maxTotal: 300, maxEta: 30, avoid: ['peanut'], diet: 'veg', minSpice: 3, dishWords: [], action: 'order' });
  expect(understand('kuch teekha, 300 ke andar, bina mungfali', catalogue)).toMatchObject({ minSpice: 3, maxTotal: 300, avoid: ['peanut'] });
  expect(understand('order 10 paneer biryanis for the office', catalogue)).toMatchObject({ quantity: 10, dishWords: ['paneer', 'biryani'] });
  expect(understand('make it two', catalogue)).toMatchObject({ action: 'set_quantity', quantity: 2 });
});

test('picks the reply language from the message', () => {
  expect(['something spicy under 300, no peanuts', 'make it two', 'kuch teekha khana hai', 'मुझे बिरयानी चाहिए'].map(replyLanguage))
    .toEqual(['English', 'English', 'Hinglish', 'Hindi']);
});

test('order status follows the simulator and cancelling stops it', () => {
  const placed = new Date(0);
  const after = (seconds: number) => statusAt(placed, null, new Date(seconds * 1000));
  expect([0, 25, 60, 130, 300].map(after)).toEqual(['PLACED', 'ACCEPTED', 'PREPARING', 'OUT_FOR_DELIVERY', 'DELIVERED']);
  expect(statusAt(placed, new Date(1000), new Date(999_000))).toBe('CANCELLED');
});
