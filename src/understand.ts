import { words, type Catalogue } from './catalogue.js';
import { ALLERGEN_WORDS } from './rules.js';
import type { Diet } from './types.js';

/**
 * Reads the parts of a message that must not depend on an AI model: yes/no, spending limits, allergies, quantities.
 * The agent uses it to enforce limits, and the planner uses it to answer when no model is available.
 */
export interface Understanding {
  yes: boolean;
  no: boolean;
  greeting: boolean;
  diet?: Diet;
  avoid: string[];
  maxTotal?: number;
  maxEta?: number;
  quantity?: number;
  minSpice?: number;
  maxSpice?: number;
  cuisine?: string;
  /** Words that appear in our dish names, e.g. ["paneer", "biryani"]. */
  dishWords: string[];
  restaurant?: string;
  action: 'order' | 'set_quantity' | 'swap' | 'remove' | 'clear' | 'usual' | 'track' | 'cancel' | 'show_cart' | 'ask_about_cart' | 'none';
}

const NUMBERS: Record<string, number> = {
  one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10, twelve: 12, dozen: 12,
  ek: 1, do: 2, teen: 3, char: 4, chaar: 4, paanch: 5,
};
const NUMBER = `(\\d{1,2}|${Object.keys(NUMBERS).join('|')})`;
const toNumber = (word: string) => NUMBERS[word] ?? Number(word);

const YES = new Set(['yes', 'y', 'yeah', 'yep', 'yup', 'sure', 'ok', 'okay', 'confirm', 'confirmed', 'haan', 'han', 'ha', 'ji', 'proceed', 'theek', 'thik', 'sahi']);
const YES_FILLER = new Set(['please', 'go', 'ahead', 'place', 'it', 'the', 'order', 'do', 'that', 'this', 'thanks', 'thank', 'you', 'hai', 'kar', 'karo', 'de', 'looks', 'good', 'all', 'fine', 'i', 'am', 'now', 'again']);
const YES_PHRASES = /^(go ahead|place (it|the order|order|my order)|order it|do it|kar do|order kar do|looks good)[\s.!]*(please)?[.!]*$/;

const CUISINES: [RegExp, string][] = [
  [/\bsouth indian\b/, 'South Indian'], [/\bnorth indian\b/, 'North Indian'], [/\b(chinese|indo[- ]?chinese)\b/, 'Chinese'],
  [/\b(street food|chaat|snacks?)\b/, 'Street Food'], [/\b(healthy|light|diet food|salads?)\b/, 'Healthy'], [/\bsea ?food\b/, 'Seafood'],
  [/\b(desserts?|sweets?|meetha|mithai)\b/, 'Desserts'],
];

// Words in dish names that say nothing about which dish is meant.
const GENERIC = new Set(['special', 'regular', 'combo', 'large', 'coastal', 'veg', 'fried', 'bowl', 'grilled']);

let vocabulary: Set<string> | undefined;
function dishVocabulary(catalogue: Catalogue) {
  vocabulary ??= new Set([...catalogue.dishes.values()].flatMap((d) => words(d.name)).filter((w) => !GENERIC.has(w)));
  return vocabulary;
}

/** True only when the whole message is an agreement. "Yes but make it two" is a change, not a yes. */
export function isYes(text: string) {
  const clean = text.toLowerCase().trim();
  if (YES_PHRASES.test(clean)) return true;
  const parts = clean.match(/[a-z']+/g) ?? [];
  return !/\d|\?/.test(clean) && parts.length > 0 && parts.length <= 7 && parts.some((p) => YES.has(p)) && parts.every((p) => YES.has(p) || YES_FILLER.has(p));
}

export function understand(message: string, catalogue: Catalogue): Understanding {
  let text = ` ${message.toLowerCase().replace(/[₹]/g, ' rs ').replace(/,(?=\d{3})/g, '')} `;
  const result: Understanding = { yes: isYes(message), no: false, greeting: false, avoid: [], dishWords: [], action: 'none' };
  result.no = /^\s*(no|nope|nahi|don'?t|do not|not now|stop|wait|mat karo)\b[^a-z]*((order|thanks|thank you|it|place|karo)\b[^a-z]*)*$/.test(text);
  result.greeting = /^\s*(hi+|hello|hey|namaste|good (morning|afternoon|evening))\b[\s!.a-z]{0,12}$/.test(text);

  // Allergies: "no peanuts", "without dairy", "allergic to soy", "gluten free", "bina mungfali".
  for (const [allergen, names] of Object.entries(ALLERGEN_WORDS)) {
    for (const name of [...names].sort((a, b) => b.length - a.length)) {
      const before = new RegExp(`\\b(no|without|avoid|allergic to|allergy to|bina|not any|zero)\\s+(any\\s+)?((\\w+)\\s*(,|and|or|aur)\\s+)?${name}\\b`, 'g');
      const after = new RegExp(`\\b${name}[- ]?(free|allergy|allergies|nahi|mat)\\b`, 'g');
      if (before.test(text) || after.test(text)) {
        if (!result.avoid.includes(allergen)) result.avoid.push(allergen);
      }
    }
  }
  if (/\bvegan\b/.test(text)) { result.diet = 'veg'; result.avoid.push(...['dairy', 'egg'].filter((a) => !result.avoid.includes(a))); }
  if (/\bjain\b/.test(text)) result.diet = 'jain';
  else if (/\beggetarian\b/.test(text)) result.diet = 'eggetarian';
  else if (/\b(vegetarian|pure veg|veg only|only veg|shakahari)\b/.test(text) && !/\bnon[- ]?veg/.test(text)) result.diet = 'veg';

  // Remove the parts already handled, so "no peanuts" is not read as a wish for peanuts.
  text = text.replace(/\b(no|without|avoid|allergic to|allergy to|bina)\s+(any\s+)?\w+(\s*(,|and|or|aur)\s+\w+)?/g, ' ').replace(/\b\w+[- ]free\b/g, ' ');

  const eta = text.match(/(\d{1,3})\s*(min|mins|minutes)\b/);
  if (eta) { result.maxEta = Number(eta[1]); text = text.replace(/\b(in|under|within|less than)?\s*\d{1,3}\s*(min|mins|minutes)\b/, ' '); }
  const limit =
    text.match(/\b(?:under|below|less than|within|upto|up to|max|maximum|not more than|budget(?: of| is)?)\s*(?:rs\.?|inr|rupees)?\s*(\d{2,5})\b/) ??
    text.match(/\b(?:rs\.?\s*)?(\d{2,5})\s*(?:rs|rupees|rupaye)?\s*(?:se kam|ke andar|tak|or less|max)\b/);
  if (limit) { result.maxTotal = Number(limit[1]); text = text.replace(limit[0], ' '); }

  if (/\b(less|not (so|too|very)|kam)\s+(spicy|teekha|hot)\b|\b(mild|milder)\b/.test(text)) result.maxSpice = 1;
  else if (/\b(spicy|spicier|teekha|tikha|very hot|extra hot)\b/.test(text)) result.minSpice = 3;

  result.cuisine = CUISINES.find(([pattern]) => pattern.test(text))?.[1];
  const known = dishVocabulary(catalogue);
  result.dishWords = [...new Set(words(text).filter((w) => known.has(w)))];
  const from = text.match(/\bfrom\s+(?:the\s+)?([a-z0-9' ]+?)(?=\s*(?:,|\.|$|please|for|under|whatever|and))/);
  if (from) {
    result.restaurant = from[1]!.trim();
    const inName = words(result.restaurant);
    result.dishWords = result.dishWords.filter((w) => !inName.includes(w));
  }

  const count = text.match(new RegExp(`\\b(?:for|make (?:it|them|that)|x)\\s*${NUMBER}\\b`)) ??
    text.match(new RegExp(`\\b${NUMBER}\\s+(?:x\\s+|plates?\\s+(?:of\\s+)?)?(?=[a-z])`));
  if (count) result.quantity = toNumber(count[1]!);

  if (/\b(is|are|does|how)\b[^?]*\b(it|this|that|they|them)\b[^?]*\?/.test(text)) result.action = 'ask_about_cart';
  else if (/\b(track|where is|where's|kahan|order status|status of)\b/.test(text)) result.action = 'track';
  else if (/\bcancel\b/.test(text)) result.action = 'cancel';
  else if (/\b(clear|empty)\b.*\bcart\b|\bstart over\b/.test(text)) result.action = 'clear';
  else if (/\b(show|view|what'?s in)\b.*\bcart\b/.test(text)) result.action = 'show_cart';
  else if (/\b(swap|replace|change|instead|badal)\b/.test(text)) result.action = 'swap';
  else if (/\b(remove|delete|hata)\b/.test(text)) result.action = 'remove';
  else if (/\bmake (it|them|that)\b|\bof (it|them|those|these)\b/.test(text) && result.quantity) result.action = 'set_quantity';
  else if (/\b(usual|same as (last|before)|order again|last order)\b/.test(text)) result.action = 'usual';
  else if (result.dishWords.length || result.cuisine || result.restaurant || result.minSpice || result.maxSpice !== undefined ||
    result.maxTotal || result.maxEta || result.diet || result.avoid.length) result.action = 'order';
  return result;
}

/**
 * Ask or act? Decided here, in code. Ask when the message changes a cart that is empty, or names nothing we could
 * search for. Everything else has at least one usable detail, so the agent acts and shows a preview.
 */
export function clarifyingQuestion(u: Understanding, message: string, cartIsEmpty: boolean, alreadyAsked: boolean): string | null {
  const needsCart = ['set_quantity', 'swap', 'remove', 'ask_about_cart'].includes(u.action);
  if (needsCart && cartIsEmpty && !u.dishWords.length) return 'Your cart is empty right now. Which dish would you like, and how many?';
  if (u.greeting) return 'Hi! What are you in the mood for: something spicy, a light meal, biryani, or a dessert?';
  if (u.action === 'none' && !message.includes('?') && !alreadyAsked) {
    return 'Happy to help. What kind of food would you like (a dish, a cuisine, or spicy or mild), and is there a price limit?';
  }
  return null;
}

const HINGLISH = /\b(kuch|mujhe|mujhko|chahiye|chaiye|hai|hain|nahi|nahin|mat|bhai|yaar|aur|karo|kardo|dedo|khana|khaana|bhook|bhookh|teekha|meetha|wala|wali|kya|kitna|kitne|haan|thoda|accha|achha|mangwa|mangao|bhejo)\b/i;

/** The model sometimes answers English in Hinglish, so code picks the language from the latest message. */
export function replyLanguage(text: string): 'Hindi' | 'Hinglish' | 'English' {
  if (/[\u0900-\u097F]/.test(text)) return 'Hindi';
  return HINGLISH.test(text) ? 'Hinglish' : 'English';
}
