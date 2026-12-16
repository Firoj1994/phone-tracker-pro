import { makeAmazon } from './amazon.js';
import { makeFlipkart } from './flipkart.js';
import { makeProvider } from './provider.js';

export function buildAdapters(config, f = fetch, log = console) {
  const r = config.retailers;
  const list = [
    makeAmazon(r.amazon_in, f, log),
    makeFlipkart(r.flipkart, f),
    makeProvider({ id: 'croma', label: 'Croma', domain: 'croma.com', envPrefix: 'CROMA', cfg: r.croma }, f),
    makeProvider(
      { id: 'reliance_digital', label: 'Reliance Digital', domain: 'reliancedigital.in', envPrefix: 'RELIANCE', cfg: r.reliance_digital },
      f,
    ),
  ];
  return Object.fromEntries(list.map((a) => [a.id, a]));
}
