import { AppError, type Diet, type Dish, type Profile } from './types.js';

/** Orders above this amount (rupees) need a second confirmation. */
export const SECOND_CONFIRMATION_ABOVE = 2000;

export const ALLERGENS = ['peanut', 'tree_nut', 'dairy', 'gluten', 'soy', 'egg', 'shellfish'] as const;

/** Everyday words for each allergen, including common Hindi ones. */
export const ALLERGEN_WORDS: Record<string, string[]> = {
  peanut: ['peanut', 'peanuts', 'groundnut', 'groundnuts', 'mungfali', 'moongfali', 'nut', 'nuts'],
  tree_nut: ['tree nut', 'tree nuts', 'tree_nut', 'cashew', 'cashews', 'kaju', 'almond', 'almonds', 'badam', 'walnut', 'pistachio', 'nut', 'nuts'],
  dairy: ['dairy', 'milk', 'lactose', 'cheese', 'paneer', 'butter', 'ghee', 'curd', 'doodh', 'dahi'],
  gluten: ['gluten', 'wheat', 'maida', 'atta'],
  soy: ['soy', 'soya', 'soybean'],
  egg: ['egg', 'eggs', 'anda', 'ande'],
  shellfish: ['shellfish', 'prawn', 'prawns', 'shrimp', 'crab', 'lobster', 'jhinga'],
};

/** Turns "milk" or "Nuts" into our allergen names. Unknown ones are rejected, because we could not check them. */
export function normaliseAllergens(input: string[]): string[] {
  const found = new Set<string>();
  for (const raw of input) {
    const word = raw.trim().toLowerCase().replace(/-/g, '_');
    if (!word || word === 'none') continue;
    const matches = ALLERGENS.filter((a) => a === word || ALLERGEN_WORDS[a]!.includes(word.replace(/_/g, ' ')));
    if (!matches.length) {
      throw new AppError('UNKNOWN_ALLERGEN', `We can't check for "${raw}". Supported allergens: ${ALLERGENS.join(', ')}.`);
    }
    matches.forEach((m) => found.add(m));
  }
  return [...found];
}

export function normaliseDiet(input: string): Diet {
  const word = input.trim().toLowerCase().replace(/[\s_-]/g, '');
  const diets: Record<string, Diet> = {
    veg: 'veg', vegetarian: 'veg', jain: 'jain', eggetarian: 'eggetarian', egg: 'eggetarian',
    nonveg: 'nonveg', nonvegetarian: 'nonveg', any: 'nonveg',
  };
  const diet = diets[word];
  if (!diet) throw new AppError('UNKNOWN_DIET', `Diet must be veg, jain, eggetarian or nonveg, not "${input}".`);
  return diet;
}

/** What the dish contains: its tags, plus anything its type or name gives away if a tag is missing. */
export function allergensIn(dish: Dish): string[] {
  const found = new Set(dish.allergens);
  const name = dish.name.toLowerCase();
  if (dish.veg_type === 'egg' || /\begg\b/.test(name)) found.add('egg');
  if (/\bpeanut\b/.test(name)) found.add('peanut');
  if (/\b(prawn|crab|shrimp|lobster)\b/.test(name)) found.add('shellfish');
  if (/\b(paneer|butter|cheese)\b/.test(name)) found.add('dairy');
  if (/\b(soy|soya)\b/.test(name)) found.add('soy');
  return [...found];
}

export type Block = { kind: 'allergen' | 'diet'; reason: string };

/** The one safety check. Search, cart, preview and ordering all call it. Returns null when the dish is safe. */
export function whyBlocked(dish: Dish, profile: Pick<Profile, 'diet' | 'allergens'>): Block | null {
  const hits = allergensIn(dish).filter((a) => profile.allergens.includes(a));
  if (hits.length) return { kind: 'allergen', reason: `${dish.name} contains ${hits.join(' and ')}` };

  const allowed =
    profile.diet === 'nonveg' ||
    (profile.diet === 'eggetarian' && dish.veg_type !== 'nonveg') ||
    (profile.diet === 'veg' && dish.veg_type === 'veg') ||
    (profile.diet === 'jain' && dish.veg_type === 'veg' && dish.jain_friendly);
  if (!allowed) return { kind: 'diet', reason: `${dish.name} does not fit a ${profile.diet} diet` };
  return null;
}

const STRICTNESS: Diet[] = ['nonveg', 'eggetarian', 'veg', 'jain'];

/** Adds what the user said in chat to their profile. It can only make the rules stricter, never looser. */
export function tighten<P extends Profile>(profile: P, extra: { diet?: Diet; allergens?: string[] }): P {
  const diet = extra.diet && STRICTNESS.indexOf(extra.diet) > STRICTNESS.indexOf(profile.diet) ? extra.diet : profile.diet;
  return { ...profile, diet, allergens: [...new Set([...profile.allergens, ...(extra.allergens ?? [])])] };
}
