import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test, { after, before, beforeEach } from 'node:test';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  assertFails,
  assertSucceeds,
  initializeTestEnvironment
} from '@firebase/rules-unit-testing';
import {
  collection,
  deleteDoc,
  doc,
  getDoc,
  getDocs,
  runTransaction,
  serverTimestamp,
  setDoc,
  updateDoc
} from 'firebase/firestore';

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const existingCoupon = {
  code: 'PAW-OLDCOUPON',
  title: '$10 Off Next Visit',
  used: true,
  createdAt: '2026-01-01T00:00:00.000Z'
};

let testEnvironment;

before(async () => {
  const rules = await readFile(path.join(projectRoot, 'firestore.rules'), 'utf8');
  testEnvironment = await initializeTestEnvironment({
    projectId: 'demo-pawpoints-rules',
    firestore: { rules }
  });
});

after(async () => {
  await testEnvironment?.cleanup();
});

beforeEach(async () => {
  await testEnvironment.clearFirestore();
});

async function seedClient(coupons) {
  await testEnvironment.withSecurityRulesDisabled(async (context) => {
    await setDoc(doc(context.firestore(), 'clients', 'customer'), {
      points: 6000,
      coupons
    });
  });
}

async function seedAdmin(userId = 'admin') {
  await testEnvironment.withSecurityRulesDisabled(async (context) => {
    await setDoc(doc(context.firestore(), 'admins', userId), { enabled: true });
  });
}

function initialClientProfile(overrides = {}) {
  const currentYear = new Date().getFullYear();
  return {
    name: 'New Customer',
    email: 'new-customer@example.com',
    phone: '',
    address: '',
    points: 0,
    lifetimePoints: 0,
    yearlyPoints: 0,
    qualifyingYear: currentYear,
    statusTier: 'bronze',
    statusYear: currentYear,
    coupons: [],
    pets: [{ name: '', notes: '', birthday: '', breed: '', photo: '' }],
    referralCode: 'REF-NEW123',
    referralCodeUsed: null,
    referredBy: null,
    referralsCount: 0,
    createdAt: serverTimestamp(),
    ...overrides
  };
}

function createClientProfile(userId, profile) {
  const firestore = testEnvironment.authenticatedContext(userId).firestore();
  return setDoc(doc(firestore, 'clients', userId), profile);
}

async function attemptRedemption({ couponCode, historyId, storedCoupons, submittedCoupons = storedCoupons }) {
  const firestore = testEnvironment.authenticatedContext('customer').firestore();
  const clientRef = doc(firestore, 'clients', 'customer');
  const historyRef = doc(firestore, 'clients', 'customer', 'points_history', historyId);
  const nextCoupon = {
    code: couponCode,
    title: '$10 Off Next Visit',
    used: false,
    createdAt: '2026-12-21T12:00:00.000Z'
  };

  await seedClient(storedCoupons);
  return runTransaction(firestore, async (transaction) => {
    const snapshot = await transaction.get(clientRef);
    const balance = snapshot.data().points - 5000;
    transaction.update(clientRef, {
      points: balance,
      coupons: [...submittedCoupons, nextCoupon]
    });
    transaction.set(historyRef, {
      type: 'redemption',
      delta: -5000,
      balance,
      couponCode,
      description: 'Reward redeemed',
      actorUid: 'customer',
      createdAt: serverTimestamp()
    });
  });
}

async function attemptRedemptionWithoutHistory({ storedCoupons }) {
  const firestore = testEnvironment.authenticatedContext('customer').firestore();
  const clientRef = doc(firestore, 'clients', 'customer');
  const nextCoupon = {
    code: 'PAW-ABCDEFGH',
    title: '$10 Off Next Visit',
    used: false,
    createdAt: '2026-12-21T12:00:00.000Z'
  };

  await seedClient(storedCoupons);
  return updateDoc(clientRef, {
    points: 1000,
    coupons: [...storedCoupons, nextCoupon]
  });
}

test('allows a new client profile with default referral fields', async () => {
  await assertSucceeds(createClientProfile('new-customer', initialClientProfile()));
});

test('rejects a new client profile with forged referral count or attribution', async () => {
  await assertFails(createClientProfile('new-customer', initialClientProfile({ referralsCount: 5 })));
  await assertFails(createClientProfile('new-customer', initialClientProfile({
    referralCodeUsed: 'REF-REFERRER',
    referredBy: 'referrer'
  })));
});

test('allows a new client profile with a validated referral bonus', async () => {
  await testEnvironment.withSecurityRulesDisabled(async (context) => {
    await setDoc(doc(context.firestore(), 'referral_codes', 'REF-REFERRER'), {
      ownerUid: 'referrer',
      createdAt: serverTimestamp()
    });
  });

  await assertSucceeds(createClientProfile('new-customer', initialClientProfile({
    coupons: [{
      code: 'WELCOME-ABC123',
      title: '$10 Off First Visit (Referral Bonus)',
      used: false,
      createdAt: '2026-12-21T12:00:00.000Z'
    }],
    referralCodeUsed: 'REF-REFERRER',
    referredBy: 'referrer'
  })));
});

test('allows referral claims only when they match the caller profile and referral code owner', async () => {
  await testEnvironment.withSecurityRulesDisabled(async (context) => {
    await setDoc(doc(context.firestore(), 'referral_codes', 'REF-REFERRER'), {
      ownerUid: 'referrer',
      createdAt: serverTimestamp()
    });
  });
  await createClientProfile('referred-customer', initialClientProfile({
    coupons: [{
      code: 'WELCOME-ABC123',
      title: '$10 Off First Visit (Referral Bonus)',
      used: false,
      createdAt: '2026-12-21T12:00:00.000Z'
    }],
    referralCodeUsed: 'REF-REFERRER',
    referredBy: 'referrer'
  }));

  const firestore = testEnvironment.authenticatedContext('referred-customer').firestore();
  const claim = {
    referrerUid: 'referrer',
    clientUid: 'referred-customer',
    status: 'pending',
    createdAt: serverTimestamp()
  };

  await assertSucceeds(setDoc(doc(firestore, 'referral_claims', 'referred-customer'), claim));
});

test('rejects a referral claim that names someone other than the stored referrer', async () => {
  await testEnvironment.withSecurityRulesDisabled(async (context) => {
    const firestore = context.firestore();
    await setDoc(doc(firestore, 'referral_codes', 'REF-REFERRER'), {
      ownerUid: 'referrer',
      createdAt: serverTimestamp()
    });
  });
  await createClientProfile('referred-customer', initialClientProfile({
    coupons: [{
      code: 'WELCOME-ABC123',
      title: '$10 Off First Visit (Referral Bonus)',
      used: false,
      createdAt: '2026-12-21T12:00:00.000Z'
    }],
    referralCodeUsed: 'REF-REFERRER',
    referredBy: 'referrer'
  }));
  const firestore = testEnvironment.authenticatedContext('referred-customer').firestore();

  await assertFails(setDoc(doc(firestore, 'referral_claims', 'referred-customer'), {
    referrerUid: 'someone-else',
    clientUid: 'referred-customer',
    status: 'pending',
    createdAt: serverTimestamp()
  }));
});

test('rejects a referral claim without matching stored referral attribution', async () => {
  await createClientProfile('new-customer', initialClientProfile());
  const firestore = testEnvironment.authenticatedContext('new-customer').firestore();

  await assertFails(setDoc(doc(firestore, 'referral_claims', 'new-customer'), {
    referrerUid: 'referrer',
    clientUid: 'new-customer',
    status: 'pending',
    createdAt: serverTimestamp()
  }));
});

test('rejects a referral claim when the stored code belongs to a different referrer', async () => {
  await testEnvironment.withSecurityRulesDisabled(async (context) => {
    const firestore = context.firestore();
    await setDoc(doc(firestore, 'referral_codes', 'REF-OTHER'), {
      ownerUid: 'someone-else',
      createdAt: serverTimestamp()
    });
    await setDoc(doc(firestore, 'clients', 'referred-customer'), {
      referredBy: 'referrer',
      referralCodeUsed: 'REF-OTHER'
    });
  });
  const firestore = testEnvironment.authenticatedContext('referred-customer').firestore();

  await assertFails(setDoc(doc(firestore, 'referral_claims', 'referred-customer'), {
    referrerUid: 'referrer',
    clientUid: 'referred-customer',
    status: 'pending',
    createdAt: serverTimestamp()
  }));
});

async function seedCommunityGuide(guideId, upvoters) {
  await testEnvironment.withSecurityRulesDisabled(async (context) => {
    await setDoc(doc(context.firestore(), 'community_guides', guideId), {
      upvoters,
      votes: upvoters.length
    });
  });
}

function createCommunityGuide(guideId, upvoters) {
  const firestore = testEnvironment.authenticatedContext('customer').firestore();
  return setDoc(doc(firestore, 'community_guides', guideId), {
    title: 'Test trail',
    location: 'Cincinnati, OH',
    description: 'A public trail submission.',
    petFriendly: 'Dog friendly',
    amenities: [],
    safety: [],
    bestTime: '',
    lat: null,
    lng: null,
    author: 'Customer',
    votes: 0,
    upvoters,
    createdAt: serverTimestamp()
  });
}

test('community guide creation requires an empty voter list', async () => {
  await assertSucceeds(createCommunityGuide('guide-valid-voters', []));
  await assertFails(createCommunityGuide('guide-map-voters', {}));
  await assertFails(createCommunityGuide('guide-string-voters', ''));
});

test('community guide votes allow one caller-only add and removal', async () => {
  await seedCommunityGuide('guide-toggle', []);
  const firestore = testEnvironment.authenticatedContext('customer').firestore();
  const guideRef = doc(firestore, 'community_guides', 'guide-toggle');

  await assertSucceeds(updateDoc(guideRef, { upvoters: ['customer'], votes: 1 }));
  await assertSucceeds(updateDoc(guideRef, { upvoters: [], votes: 0 }));
});

test('community guide votes reject other-user changes, duplicate voters, and mismatched counts', async () => {
  const firestore = testEnvironment.authenticatedContext('customer').firestore();
  const attempts = [
    { guideId: 'guide-add-other', current: [], next: ['someone-else'], votes: 1 },
    { guideId: 'guide-remove-other', current: ['someone-else'], next: [], votes: 0 },
    { guideId: 'guide-add-extra', current: ['customer'], next: ['customer', 'someone-else'], votes: 2 },
    { guideId: 'guide-duplicate', current: [], next: ['customer', 'customer'], votes: 2 },
    { guideId: 'guide-count-mismatch', current: [], next: ['customer'], votes: 2 }
  ];

  for (const attempt of attempts) {
    await seedCommunityGuide(attempt.guideId, attempt.current);
    await assertFails(updateDoc(doc(firestore, 'community_guides', attempt.guideId), {
      upvoters: attempt.next,
      votes: attempt.votes
    }));
  }

  await seedCommunityGuide('guide-existing-duplicate', ['someone-else', 'someone-else']);
  await assertFails(updateDoc(doc(firestore, 'community_guides', 'guide-existing-duplicate'), {
    upvoters: ['someone-else', 'someone-else', 'customer'],
    votes: 3
  }));

  await seedCommunityGuide('guide-extra-field', []);
  await assertFails(updateDoc(doc(firestore, 'community_guides', 'guide-extra-field'), {
    upvoters: ['customer'],
    votes: 1,
    title: 'Changed title'
  }));
});

test('search logs require bounded query text, a boolean result, and server timestamp', async () => {
  const firestore = testEnvironment.unauthenticatedContext().firestore();
  await assertSucceeds(setDoc(doc(firestore, 'search_logs', 'valid-search'), {
    query: '45120',
    covered: true,
    timestamp: serverTimestamp()
  }));
  await assertFails(setDoc(doc(firestore, 'search_logs', 'short-query'), {
    query: 'x',
    covered: false,
    timestamp: serverTimestamp()
  }));
  await assertFails(setDoc(doc(firestore, 'search_logs', 'long-query'), {
    query: 'x'.repeat(201),
    covered: false,
    timestamp: serverTimestamp()
  }));
  await assertFails(setDoc(doc(firestore, 'search_logs', 'wrong-covered-type'), {
    query: '45120',
    covered: 'true',
    timestamp: serverTimestamp()
  }));
  await assertFails(setDoc(doc(firestore, 'search_logs', 'client-time'), {
    query: '45120',
    covered: true,
    timestamp: new Date('2026-12-21T12:00:00.000Z')
  }));
  await assertFails(setDoc(doc(firestore, 'search_logs', 'missing-field'), {
    query: '45120',
    timestamp: serverTimestamp()
  }));
  await assertFails(setDoc(doc(firestore, 'search_logs', 'extra-field'), {
    query: '45120',
    covered: true,
    timestamp: serverTimestamp(),
    uid: 'customer'
  }));
});

test('allows a redemption with the coupon code as its history document ID', async () => {
  const couponCode = 'PAW-ABCDEFGH';
  await assertSucceeds(attemptRedemption({
    couponCode,
    historyId: couponCode,
    storedCoupons: [existingCoupon]
  }));
});

test('allows a first redemption when the client has no prior coupons', async () => {
  const couponCode = 'PAW-ABCDEFGH';
  await assertSucceeds(attemptRedemption({
    couponCode,
    historyId: couponCode,
    storedCoupons: []
  }));
});

test('rejects a client reward update without its matching history entry', async () => {
  await assertFails(attemptRedemptionWithoutHistory({ storedCoupons: [existingCoupon] }));
});

test('rejects a redemption whose history document ID differs from its coupon code', async () => {
  await assertFails(attemptRedemption({
    couponCode: 'PAW-ABCDEFGH',
    historyId: 'auto-generated-entry',
    storedCoupons: [existingCoupon]
  }));
});

test('rejects a redemption that changes an existing coupon while appending a new one', async () => {
  const couponCode = 'PAW-ABCDEFGH';
  const changedCoupon = { ...existingCoupon, used: false };
  await assertFails(attemptRedemption({
    couponCode,
    historyId: couponCode,
    storedCoupons: [existingCoupon],
    submittedCoupons: [changedCoupon]
  }));
});

test('care requests accept valid intake and restrict reads and status updates', async () => {
  const request = {
    name: 'New Customer',
    email: 'customer@example.com',
    phone: '5135550100',
    source: 'Website',
    details: 'Two evening walks next week.',
    status: 'new',
    createdAt: serverTimestamp()
  };
  const publicDb = testEnvironment.unauthenticatedContext().firestore();
  const clientDb = testEnvironment.authenticatedContext('customer').firestore();
  const requestRef = doc(publicDb, 'care_requests', 'request-1');

  await assertSucceeds(setDoc(requestRef, request));
  await assertFails(setDoc(doc(clientDb, 'care_requests', 'request-short'), {
    ...request,
    details: 'Short'
  }));
  await assertFails(setDoc(doc(clientDb, 'care_requests', 'request-for-another-user'), {
    ...request,
    userUid: 'someone-else'
  }));
  await assertFails(getDoc(doc(clientDb, 'care_requests', 'request-1')));
  await assertFails(getDocs(collection(clientDb, 'care_requests')));

  await seedAdmin();
  const adminDb = testEnvironment.authenticatedContext('admin').firestore();
  await assertSucceeds(getDoc(doc(adminDb, 'care_requests', 'request-1')));
  assert.equal((await assertSucceeds(getDocs(collection(adminDb, 'care_requests')))).size, 1);
  await assertSucceeds(updateDoc(doc(adminDb, 'care_requests', 'request-1'), {
    status: 'contacted',
    updatedAt: serverTimestamp()
  }));
  await assertFails(updateDoc(doc(adminDb, 'care_requests', 'request-1'), {
    status: 'cancelled',
    updatedAt: serverTimestamp()
  }));
  await assertFails(updateDoc(doc(adminDb, 'care_requests', 'request-1'), {
    name: 'Changed name',
    status: 'completed',
    updatedAt: serverTimestamp()
  }));
  await assertFails(deleteDoc(doc(adminDb, 'care_requests', 'request-1')));
});

test('availability is publicly readable and only admins can write valid dates', async () => {
  await seedAdmin();
  const publicDb = testEnvironment.unauthenticatedContext().firestore();
  const clientDb = testEnvironment.authenticatedContext('customer').firestore();
  const adminDb = testEnvironment.authenticatedContext('admin').firestore();
  const dayRef = doc(adminDb, 'availability_days', '2027-02-28');

  await assertSucceeds(setDoc(dayRef, {
    date: '2027-02-28',
    status: 'available',
    note: 'Morning walks available.',
    updatedAt: serverTimestamp()
  }));
  await assertSucceeds(getDoc(doc(publicDb, 'availability_days', '2027-02-28')));
  await assertFails(setDoc(doc(clientDb, 'availability_days', '2027-03-01'), {
    date: '2027-03-01',
    status: 'limited',
    note: '',
    updatedAt: serverTimestamp()
  }));
  await assertFails(setDoc(doc(adminDb, 'availability_days', 'not-a-date'), {
    date: 'not-a-date',
    status: 'available',
    note: '',
    updatedAt: serverTimestamp()
  }));
  await assertFails(updateDoc(dayRef, {
    status: 'full',
    updatedAt: serverTimestamp()
  }));
  await assertSucceeds(updateDoc(dayRef, {
    status: 'limited',
    updatedAt: serverTimestamp()
  }));
  await assertSucceeds(deleteDoc(dayRef));
});

test('admin activity has bounded admin-only writes and read access', async () => {
  await seedAdmin();
  const clientDb = testEnvironment.authenticatedContext('customer').firestore();
  const adminDb = testEnvironment.authenticatedContext('admin').firestore();
  const activityRef = doc(adminDb, 'admin_activity', 'activity-1');
  const entry = {
    action: 'availability_updated',
    summary: 'Availability was updated.',
    targetUid: '2027-02-28',
    actorUid: 'admin',
    createdAt: serverTimestamp()
  };

  await assertFails(setDoc(doc(clientDb, 'admin_activity', 'activity-client'), entry));
  await assertSucceeds(setDoc(activityRef, entry));
  await assertSucceeds(getDoc(activityRef));
  assert.equal((await assertSucceeds(getDocs(collection(adminDb, 'admin_activity')))).size, 1);
  await assertFails(getDoc(doc(clientDb, 'admin_activity', 'activity-1')));
  await assertFails(setDoc(doc(adminDb, 'admin_activity', 'activity-too-long'), {
    ...entry,
    action: 'a'.repeat(41)
  }));
  await assertFails(setDoc(doc(adminDb, 'admin_activity', 'activity-wrong-actor'), {
    ...entry,
    actorUid: 'customer'
  }));
  await assertFails(updateDoc(activityRef, { summary: 'Changed after creation.' }));
  await assertFails(deleteDoc(activityRef));
});

test('only approved reviews are readable without admin access', async () => {
  await testEnvironment.withSecurityRulesDisabled(async (context) => {
    const firestore = context.firestore();
    await setDoc(doc(firestore, 'reviews', 'approved-review'), { approved: true, comment: 'Approved.' });
    await setDoc(doc(firestore, 'reviews', 'pending-review'), { approved: false, comment: 'Pending.' });
  });
  await seedAdmin();

  const publicDb = testEnvironment.unauthenticatedContext().firestore();
  const adminDb = testEnvironment.authenticatedContext('admin').firestore();
  await assertSucceeds(getDoc(doc(publicDb, 'reviews', 'approved-review')));
  await assertFails(getDoc(doc(publicDb, 'reviews', 'pending-review')));
  await assertSucceeds(getDoc(doc(adminDb, 'reviews', 'pending-review')));
});
