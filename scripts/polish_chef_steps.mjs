import fs from 'node:fs';
import path from 'node:path';

const API_KEY = process.env.GEMINI_API_KEY;
if (!API_KEY) {
  console.error('Set GEMINI_API_KEY first, e.g.: $env:GEMINI_API_KEY="AIza..."; node scripts/polish_chef_steps.mjs');
  process.exit(1);
}

const MODEL = process.env.GEMINI_MODEL || 'gemini-3.5-flash-lite';
const ROOT = path.resolve('countries');
const CACHE_PATH = path.resolve('scripts/.chef_steps_cache.json');
const COUNTRIES = ['US', 'GB', 'CA', 'AU', 'DE', 'ZA'];
const BATCH_SIZE = 10;

const cache = fs.existsSync(CACHE_PATH) ? JSON.parse(fs.readFileSync(CACHE_PATH, 'utf8')) : {};

// Collect all unique dishes across all 6 countries
const uniqueByTitle = new Map();
for (const c of COUNTRIES) {
  const data = JSON.parse(fs.readFileSync(path.join(ROOT, c, 'dishes.json'), 'utf8'));
  for (const dish of data.dishes) {
    if (!uniqueByTitle.has(dish.title)) {
      uniqueByTitle.set(dish.title, {
        title: dish.title,
        description: dish.description || '',
        totalMinutes: (dish.prepTimeMinutes || 5) + (dish.cookTimeMinutes || 15),
        ingredients: (dish.ingredients || []).map(i => i.displayName || i.normalizedName).join(', ')
      });
    }
  }
}

const pending = [...uniqueByTitle.values()].filter(d => !Array.isArray(cache[d.title]) || cache[d.title].length < 4);
console.log(`Total unique dishes: ${uniqueByTitle.size} | Already cached: ${uniqueByTitle.size - pending.length} | Pending: ${pending.length}`);

async function polishBatch(batch, attempt = 1) {
  const prompt = [
    'You are an expert home-cooking chef writing beginner-friendly, step-by-step recipes for the Food Pilot app.',
    'Write 5 to 7 crystal-clear, realistic, dish-specific chef steps for each dish below so even someone who does NOT know how to cook can follow along easily and get great results.',
    'Strict Rules:',
    '- Use the TRUE authentic cooking method for each dish (e.g. bake or fry fries for Poutine then top with room-temp cheese curds and hot gravy; blend smoothies without heat; assemble cold salads/wraps/sandwiches without cooking raw veggies; simmer soups/curries; sear meat properly).',
    '- NEVER say "according to package directions" or "cook as directed". Always explain how to cook rice, pasta, oats, lentils, noodles, or potatoes directly.',
    '- NEVER add black pepper or savory seasoning to sweet dishes (oats, pancakes, smoothies, French toast, yogurt bowls, desserts).',
    '- NEVER cook fresh raw toppings (cucumber, lettuce, fresh herbs, avocado, yogurt, cheese curds) unless the dish genuinely cooks them.',
    '- Include explicit oven temperatures in both °C and °F (e.g. "200°C / 400°F"), clear stove heat levels (low, medium-low, medium, medium-high, high), and realistic durations in minutes (e.g. "for 4 minutes", "for 12 minutes") so the in-app step timer detects them.',
    '- For meat, poultry, or fish dishes, include safe internal doneness temperatures in both °C and °F (chicken/turkey 74°C / 165°F, ground beef/pork 71°C / 160°F, steaks/pork chops/salmon 63°C / 145°F) along with visual cues.',
    '- Include beginner-friendly visual or sensory cues so the cook knows when each step is done (e.g. "until onion is soft and translucent", "until chicken is golden and no longer pink inside", "until sauce thickens enough to coat the back of a spoon").',
    '- Mention the actual ingredients from the dish naturally in the exact order a real chef uses them.',
    '- Keep each step clear and scannable (1 to 2 short sentences), written in friendly, direct imperative voice.',
    '- Return JSON object: { "recipes": [ { "title": "<exact input title>", "steps": ["step 1", "step 2", ...] } ] }',
    '',
    'Dishes:',
    ...batch.map((d, idx) => `${idx + 1}. Title: ${d.title} | Total time: ~${d.totalMinutes} min | Ingredients: ${d.ingredients}`)
  ].join('\n');

  try {
    const res = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(MODEL)}:generateContent`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-goog-api-key': API_KEY },
      body: JSON.stringify({
        contents: [{ role: 'user', parts: [{ text: prompt }] }],
        generationConfig: {
          temperature: 0.35,
          responseMimeType: 'application/json',
          responseSchema: {
            type: 'OBJECT',
            required: ['recipes'],
            properties: {
              recipes: {
                type: 'ARRAY',
                items: {
                  type: 'OBJECT',
                  required: ['title', 'steps'],
                  properties: {
                    title: { type: 'STRING' },
                    steps: { type: 'ARRAY', items: { type: 'STRING' } }
                  }
                }
              }
            }
          }
        }
      })
    });
    if (!res.ok) throw new Error(`Gemini HTTP ${res.status}: ${await res.text()}`);
    const data = await res.json();
    const text = data.candidates?.[0]?.content?.parts?.map(p => p.text ?? '').join('') || '';
    const parsed = JSON.parse(text);
    return parsed.recipes || [];
  } catch (err) {
    if (attempt < 3) {
      const waitMs = attempt * 3000;
      console.warn(`Batch failed (attempt ${attempt}/3): ${err.message}. Retrying in ${waitMs / 1000}s...`);
      await new Promise(r => setTimeout(r, waitMs));
      return polishBatch(batch, attempt + 1);
    }
    throw err;
  }
}

for (let i = 0; i < pending.length; i += BATCH_SIZE) {
  const batch = pending.slice(i, i + BATCH_SIZE);
  console.log(`Polishing batch ${Math.floor(i / BATCH_SIZE) + 1}/${Math.ceil(pending.length / BATCH_SIZE)} (${batch.length} dishes)...`);
  const results = await polishBatch(batch);
  for (const r of results) {
    if (r?.title && Array.isArray(r.steps) && r.steps.length >= 4) {
      cache[r.title] = r.steps.map(s => String(s).trim()).filter(Boolean);
    }
  }
  fs.writeFileSync(CACHE_PATH, JSON.stringify(cache, null, 2), 'utf8');
}

// Apply upgraded chef steps across all 6 countries
let updatedDishes = 0;
let missedDishes = 0;
let pkgDirectionsCount = 0;
let sweetPepperCount = 0;
const sweetTitleRe = /(oat|pancake|waffle|smoothie|french toast|yogurt|berry|banana bread|pudding|parfait|muffin|crepe)/i;

for (const c of COUNTRIES) {
  const file = path.join(ROOT, c, 'dishes.json');
  const data = JSON.parse(fs.readFileSync(file, 'utf8'));
  for (const dish of data.dishes) {
    if (Array.isArray(cache[dish.title]) && cache[dish.title].length >= 4) {
      dish.instructions = cache[dish.title];
      updatedDishes++;
    } else {
      missedDishes++;
    }
    if ((dish.instructions || []).some(s => /package directions/i.test(s))) pkgDirectionsCount++;
    if (sweetTitleRe.test(dish.title) && (dish.instructions || []).some(s => /\bpepper\b/i.test(s))) sweetPepperCount++;
  }
  data.dataVersion = '2026-11.8';
  fs.writeFileSync(file, JSON.stringify(data, null, 2) + '\n', 'utf8');
}

const idxPath = path.join(ROOT, 'index.json');
fs.writeFileSync(idxPath, fs.readFileSync(idxPath, 'utf8').replace(/2026-11\.\d+/g, '2026-11.8'), 'utf8');

console.log(`\nDone! Upgraded ${updatedDishes} dishes across all 6 countries to dataVersion 2026-11.8 (missed: ${missedDishes}).`);
console.log(`Quality Audit -> packageDirectionsLeft: ${pkgDirectionsCount} | sweetDishesWithPepper: ${sweetPepperCount}`);

for (const sampleTitle of ['Poutine', 'Cocoa Peanut Butter Oats', 'Greek Lemon Chicken & Rice Bowl']) {
  if (cache[sampleTitle]) {
    console.log(`\n=== Sample: ${sampleTitle} ===`);
    cache[sampleTitle].forEach((s, idx) => console.log(`${idx + 1}. ${s}`));
  }
}
