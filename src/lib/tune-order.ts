// Song lists are shown in title order: the name players see, after any rename
// an admin made on the site — never the Drive folder name the slug came from.

const collator = new Intl.Collator('en', { sensitivity: 'base', numeric: true });

/** Compare two songs by displayed title (case, accents ignored; "9" before "10"), then slug. */
export function byTitle(a: { title: string; slug: string }, b: { title: string; slug: string }): number {
  return collator.compare(a.title, b.title) || a.slug.localeCompare(b.slug);
}
