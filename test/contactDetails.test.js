import assert from 'node:assert/strict';
import test from 'node:test';
import { containsContactDetails } from '../src/utils/contactDetails.js';

test('international phone numbers are caught wherever they appear', () => {
  assert.equal(containsContactDetails('+91 98765 43210'), true);
  assert.equal(containsContactDetails('Call me on +91 98765 43210 today'), true);
  assert.equal(containsContactDetails('Call: +44 (20) 7946-0958'), true);
  assert.equal(containsContactDetails('9876543210'), true);
  assert.equal(containsContactDetails('mail guest@example.com'), true);
});

test('ordinary trip text is not flagged', () => {
  assert.equal(containsContactDetails('2 adults + 1 child, budget 1,50,000, arrive 2027-03-10'), false);
  assert.equal(containsContactDetails('Sea-view rooms, +2 extra beds'), false);
});
