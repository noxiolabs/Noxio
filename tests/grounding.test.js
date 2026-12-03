/**
 * @file grounding.test.js
 * @description The made-up-details check: which specifics a reply has (emails, links,
 * handles, phones, ₹ prices) and which of them appear in none of the sources.
 */

import { describe, it, expect } from 'vitest';
import { extractFacts, unverifiedFacts } from '../packages/core/dist/chats/grounding';

const texts = (facts) => facts.map((f) => f.text);

describe('extractFacts', () => {
  it('finds emails, links, handles, phones and prices, each once', () => {
    const r = 'Email hi@houseofgauri.in or see https://houseofgauri.in/contact/. Insta: @houseofgauri. Call +91 98765 43210. Nazar Jhumka ₹1,412, Rs. 500. Again hi@houseofgauri.in';
    expect(extractFacts(r)).toEqual([
      { kind: 'email', text: 'hi@houseofgauri.in' },
      { kind: 'link', text: 'https://houseofgauri.in/contact/' },
      { kind: 'handle', text: '@houseofgauri' },
      { kind: 'price', text: '₹1,412' },
      { kind: 'price', text: 'Rs. 500' },
      { kind: 'phone', text: '+91 98765 43210' },
    ]);
  });

  it('ignores Noxio mentions, dates, file names and short numbers', () => {
    expect(extractFacts('Send "@noxio switch the PC" on 2026-12-03; open notes.txt, 128 GB, port 11434')).toEqual([]);
  });
});

describe('no false alarms on ordinary technical replies', () => {
  it.each([
    ['npm scopes and decorators', 'Install with npm i -D @types/node, then add `@app.route("/")`.'],
    ['code blocks', 'Run:\n```\ncurl https://api.example.com/v1/items\nemail = "test@test.com"\n```'],
    ['node names', 'Send "@xwin open it" or ask @main'],
    ['well-known sites by name', 'Get it from python.org or github.com; models are on huggingface.co.'],
    ['sizes, ids, dates', 'The folder is 223900000000 bytes, id 1234567890, last run 2026-12-03 12:57:41.'],
    ['git ssh addresses', 'git clone git@github.com:noxiolabs/Noxio.git'],
  ])('%s', (_name, reply) => expect(extractFacts(reply, ['xwin', 'main'])).toEqual([]));

  it('still checks paths on well-known sites and Indian mobile numbers without spaces', () => {
    expect(texts(extractFacts('See github.com/houseofgauri/shop, call 9876543210'))).toEqual(['github.com/houseofgauri/shop', '9876543210']);
  });
});

describe('unverifiedFacts', () => {
  const page = JSON.stringify({ url: 'https://houseofgauri.in', text: 'Nazar Jhumka ₹1,412 · Contact (/contact/) · Instagram instagram.com/houseofgauri.in · mail hello@houseofgauri.in · +91-98765-43210' });

  it('flags the guessed email and handle, accepts what the page shows', () => {
    const r = 'Email hi@houseofgauri.in or hello@houseofgauri.in, Instagram @houseofgauri or @houseofgauri.in, price ₹1412, call 98765 43210, page houseofgauri.in/contact/';
    expect(texts(unverifiedFacts(r, [page]))).toEqual(['hi@houseofgauri.in', '@houseofgauri']);
  });

  it('flags a price that is not on the page', () => {
    expect(texts(unverifiedFacts('Moti Mahal ₹1,800', [page]))).toEqual(['₹1,800']);
  });

  it('accepts details the user gave', () => {
    expect(unverifiedFacts('Mailing hi@x.in now', ['my email is hi@x.in'])).toEqual([]);
  });
});
