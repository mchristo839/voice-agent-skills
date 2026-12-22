#!/usr/bin/env node
// Find a business on Google Maps and print its "write a review" link.
// Dry run:  node find-place.mjs --query "Harbour Lane Plumbing Austin TX"
// Look up:  node find-place.mjs --query "Harbour Lane Plumbing Austin TX" --yes
// Needs GOOGLE_PLACES_API_KEY. Each lookup is one Places API Text Search request, which Google bills
// after the monthly free usage. No key? Copy the link from your Google Business Profile instead.
import { arg, loadEnv } from './_retell.mjs';

loadEnv();
const query = arg('query');
if (!query || query === true) {
  console.error('Usage: node find-place.mjs --query "Business name, city" [--yes]');
  process.exit(1);
}

const base = process.env.GOOGLE_PLACES_BASE_URL || 'https://places.googleapis.com';
const url = `${base}/v1/places:searchText`;
const fieldMask = 'places.id,places.displayName,places.formattedAddress,places.googleMapsLinks';
const body = { textQuery: String(query), pageSize: 5 };

if (arg('yes', false) !== true) {
  console.log(`[dry run] POST ${url}`);
  console.log(`  X-Goog-FieldMask: ${fieldMask}`);
  console.log(`  body: ${JSON.stringify(body)}`);
  console.log('This is one billable Places API request. Add --yes to run it.');
  process.exit(0);
}

const key = process.env.GOOGLE_PLACES_API_KEY;
if (!key) {
  console.error('Set GOOGLE_PLACES_API_KEY in .env, or copy the review link from your Google Business Profile (Read reviews, Get more reviews, Copy).');
  process.exit(1);
}

const res = await fetch(url, {
  method: 'POST',
  headers: { 'Content-Type': 'application/json', 'X-Goog-Api-Key': key, 'X-Goog-FieldMask': fieldMask },
  body: JSON.stringify(body)
});
const data = await res.json().catch(() => ({}));
if (!res.ok) {
  console.error(`Places API failed (${res.status}): ${data.error?.message || 'no message'}`);
  process.exit(1);
}
const places = data.places || [];
if (!places.length) {
  console.log('No match. Try the exact name on your Google Business Profile plus the city.');
  process.exit(0);
}
places.forEach((p, i) => {
  console.log(`${i + 1}. ${p.displayName?.text || '(no name)'}`);
  console.log(`   ${p.formattedAddress || ''}`);
  console.log(`   place id:    ${p.id}`);
  console.log(`   review link: ${p.googleMapsLinks?.writeAReviewUri || '(none returned)'}`);
});
console.log('\nPick the right one and put its review link in "review_link" in agent/review.json. Open it on your phone first to check it shows the review box.');
