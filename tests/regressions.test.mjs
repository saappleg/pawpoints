import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { webcrypto } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadPawApp } from './helpers/paw-app.mjs';

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

test('logout clears private form data before another customer uses the session', async () => {
  const { app } = await loadPawApp({
    records: {
      clients: {
        'customer-b': { name: 'Customer B', email: 'customer-b@example.com', points: 0, pets: [] }
      }
    }
  });
  app.user = { uid: 'customer-a' };
  app.userData = { name: 'Customer A', lockboxCode: '4821' };
  app.authForm = { name: '', email: 'customer-a@example.com', password: 'customer-password', refCode: '' };
  app.vetAuthForm = { capAmount: 100, insuranceInfo: 'Policy A', signature: 'Customer A', dateSigned: '2026-12-01', isSigned: true };
  app.houseChecklist = { feedingNotes: 'Food in pantry', medicationNotes: 'Private medication detail', trashDays: '', mailNotes: '', otherNotes: '' };

  await app.logout();
  app.user = { uid: 'customer-b', email: 'customer-b@example.com' };
  await app.fetchUserData('customer-b');

  assert.equal(app.user.uid, 'customer-b');
  assert.equal(app.userData.lockboxCode, undefined);
  assert.equal(app.authForm.password, '');
  assert.equal(app.vetAuthForm.signature, '');
  assert.equal(app.houseChecklist.medicationNotes, '');
});

test('a late profile read for a signed-out UID cannot replace the active account data', async () => {
  let releaseOlderRead;
  const olderReadGate = new Promise(resolve => { releaseOlderRead = resolve; });
  const { app } = await loadPawApp({
    records: {
      clients: {
        'customer-a': {
          name: 'Customer A',
          email: 'customer-a@example.com',
          points: 50,
          referralCode: 'REF-AAAAAA',
          lockboxCode: 'old-lockbox',
          pets: [],
          vetAuth: { signature: 'Old account signature', insuranceInfo: 'Old plan' },
          houseChecklist: { medicationNotes: 'Old medication note' }
        },
        'customer-b': {
          name: 'Customer B',
          email: 'customer-b@example.com',
          points: 100,
          referralCode: 'REF-BBBBBB',
          lockboxCode: 'new-lockbox',
          pets: [],
          vetAuth: { signature: 'Current account signature', insuranceInfo: 'Current plan' },
          houseChecklist: { medicationNotes: 'Current medication note' }
        }
      },
      admins: {
        'customer-a': { enabled: true }
      }
    },
    getDoc: async (reference, capturedSnapshot) => {
      if (reference.collection === 'clients' && reference.id === 'customer-a') {
        await olderReadGate;
      }
      return capturedSnapshot;
    }
  });

  app.user = { uid: 'customer-a', email: 'customer-a@example.com' };
  const olderProfileRead = app.fetchUserData('customer-a');
  app.user = { uid: 'customer-b', email: 'customer-b@example.com' };
  await app.fetchUserData('customer-b');

  assert.equal(app.userData.name, 'Customer B');
  assert.equal(app.userData.lockboxCode, 'new-lockbox');
  assert.equal(app.vetAuthForm.signature, 'Current account signature');
  assert.equal(app.houseChecklist.medicationNotes, 'Current medication note');

  releaseOlderRead();
  await olderProfileRead;

  assert.equal(app.user.uid, 'customer-b');
  assert.equal(app.userData.name, 'Customer B');
  assert.equal(app.userData.lockboxCode, 'new-lockbox');
  assert.equal(app.profileForm.name, 'Customer B');
  assert.equal(app.vetAuthForm.signature, 'Current account signature');
  assert.equal(app.houseChecklist.medicationNotes, 'Current medication note');
  assert.equal(app.isAdmin, false);
});

test('first points update in the new season applies the prior year tier before adding points', async () => {
  const { app, state } = await loadPawApp({
    now: '2027-01-02T12:00:00.000Z',
    records: {
      clients: {
        customer: {
          points: 200,
          lifetimePoints: 15000,
          yearlyPoints: 15000,
          qualifyingYear: 2026,
          statusTier: 'bronze',
          statusYear: 2026,
          coupons: []
        }
      }
    }
  });
  app.isAdmin = true;
  app.user = { uid: 'admin' };
  app.adminForm = { targetUid: 'customer', pointsDelta: 100, countsTowardStatus: true, overrideStatusTier: '', couponTitle: '' };
  app.sendPointUpdatePush = async () => {};
  app.fetchClientsList = async () => {};

  await app.updateClientPoints();

  const customer = state.clients.get('customer');
  assert.equal(customer.statusTier, 'gold');
  assert.equal(customer.statusYear, 2027);
  assert.equal(customer.qualifyingYear, 2027);
  assert.equal(customer.yearlyPoints, 100);
  assert.equal(customer.points, 300);
});

test('fractional, malformed, and unsafe point adjustments do not write a client', async () => {
  const { app, state, transactionLog } = await loadPawApp({
    records: {
      clients: {
        customer: { points: 100, lifetimePoints: 100, yearlyPoints: 0, qualifyingYear: 2026 }
      }
    }
  });
  app.isAdmin = true;
  app.user = { uid: 'admin' };
  for (const pointsDelta of [1.5, '12points', Number.MAX_SAFE_INTEGER + 1]) {
    app.adminForm = {
      targetUid: 'customer',
      pointsDelta,
      countsTowardStatus: true,
      overrideStatusTier: '',
      couponTitle: ''
    };
    await app.updateClientPoints();
  }

  assert.equal(state.clients.get('customer').points, 100);
  assert.equal(transactionLog.length, 0);
});

test('coupon-only client reward changes create an administrator activity entry', async () => {
  const { app, state } = await loadPawApp({
    records: {
      clients: {
        customer: { points: 2400, lifetimePoints: 5000, yearlyPoints: 200, qualifyingYear: 2026, coupons: [] }
      }
    }
  });
  app.isAdmin = true;
  app.user = { uid: 'admin' };
  app.adminForm = {
    targetUid: 'customer',
    pointsDelta: 0,
    countsTowardStatus: true,
    overrideStatusTier: '',
    couponTitle: '$10 Off Next Visit'
  };
  app.fetchClientsList = async () => {};

  await app.updateClientPoints();

  const customer = state.clients.get('customer');
  const activity = [...state.admin_activity.values()][0];
  assert.equal(customer.points, 2400);
  assert.equal(customer.coupons.length, 1);
  assert.equal(customer.coupons[0].title, '$10 Off Next Visit');
  assert.equal(state['clients/customer/points_history'], undefined);
  assert.equal(activity.action, 'client_rewards_updated');
  assert.match(activity.summary, /coupon was issued.*customer/i);
  assert.equal(activity.targetUid, 'customer');
  assert.equal(activity.actorUid, 'admin');
});

test('repeating referral approval awards the referrer only once', async () => {
  const { app, state } = await loadPawApp({
    records: {
      clients: {
        referrer: {
          points: 100,
          lifetimePoints: 100,
          referralsCount: 0,
          statusTier: 'bronze',
          yearlyPoints: 0,
          qualifyingYear: 2026
        }
      },
      referral_claims: {
        claim: { status: 'pending', referrerUid: 'referrer', clientUid: 'new-customer' }
      }
    }
  });
  app.isAdmin = true;
  app.user = { uid: 'admin' };
  app.sendPointUpdatePush = async () => {};
  app.fetchPendingReferrals = async () => {};
  app.fetchClientsList = async () => {};
  const claim = { id: 'claim', referrerUid: 'referrer', clientUid: 'new-customer', clientName: 'New Customer', referrerName: 'Referrer' };

  await app.approveReferral(claim);
  await app.approveReferral(claim);

  assert.equal(state.clients.get('referrer').points, 1100);
  assert.equal(state.clients.get('referrer').referralsCount, 1);
  assert.equal(state.referral_claims.get('claim').status, 'awarded');
});

test('quick care-plan submissions wait, and a FormSubmit failure leaves the saved request available', async () => {
  let requestCount = 0;
  const { app, state } = await loadPawApp({
    fetch: async () => {
      requestCount += 1;
      return { ok: true, json: async () => ({ success: 'false', message: 'Rejected' }) };
    }
  });
  app.carePlanForm = {
    name: 'Test Customer',
    email: 'customer@example.com',
    phone: '5135550100',
    source: '',
    details: 'Two walks next week',
    honey: '',
    startedAt: Date.now()
  };

  await app.submitCarePlanRequest();

  assert.equal(app.carePlanStatus.success, false);
  assert.equal(requestCount, 0);

  app.carePlanForm.startedAt = Date.now() - 2000;
  await app.submitCarePlanRequest();

  assert.equal(requestCount, 1);
  assert.equal(app.carePlanStatus.success, true);
  assert.match(app.carePlanStatus.message, /saved, but the email notification could not be sent/i);
  assert.equal(state.care_requests.size, 1);
  assert.ok(state.care_requests.get(app.carePlanStatus.requestId));
  assert.equal(state.care_requests.get(app.carePlanStatus.requestId).status, 'new');
  assert.equal(state.care_requests.get(app.carePlanStatus.requestId).details, 'Two walks next week');
});

test('failed trail comment reads expose an error instead of an empty discussion', async () => {
  const { app } = await loadPawApp();
  app.selectedTrail = { id: Symbol('invalid-trail-id') };
  app.trailComments = [{ id: 'old-comment', message: 'Previous trail comment' }];
  app.trailCommentsError = 'Old error';

  await app.loadTrailComments();

  assert.equal(app.trailComments.length, 0);
  assert.equal(app.trailCommentsError, 'Trail comments could not be loaded. Please try again.');
  assert.equal(app.trailCommentsLoading, false);
});

test('built-in static trails do not show transient vote changes, while community votes persist', async () => {
  const alerts = [];
  const { app, state } = await loadPawApp({
    alert: message => alerts.push(message),
    records: {
      community_guides: {
        'community-trail': { votes: 0, upvoters: [] }
      }
    }
  });
  app.user = { uid: 'customer' };

  const staticTrail = app.communityTrails.find(trail => trail.id === '1');
  const originalVotes = staticTrail.votes;
  await app.upvoteTrail(staticTrail.id);

  assert.equal(staticTrail.votes, originalVotes);
  assert.deepEqual([...staticTrail.upvoters], []);
  assert.match(alerts[0], /Voting is not available for this trail yet/i);

  const communityTrail = { id: 'community-trail', votes: 0, upvoters: [] };
  app.communityTrails.push(communityTrail);
  await app.upvoteTrail(communityTrail.id);

  assert.equal(communityTrail.votes, 1);
  assert.deepEqual([...communityTrail.upvoters], ['customer']);
  assert.equal(state.community_guides.get('community-trail').votes, 1);
  assert.deepEqual([...state.community_guides.get('community-trail').upvoters], ['customer']);
});

test('trail discussion opens without an outside-click collision and static voting is disabled in the UI', async () => {
  const html = await readFile(path.join(projectRoot, 'index.html'), 'utf8');
  const discussionButton = html.match(/<button\b[^>]*@click\.stop="openTrailComments\(trail\)"[^>]*>/);
  const voteButton = html.match(/<button\b[^>]*@click\.stop="upvoteTrail\(trail\.id\)"[^>]*>/);

  assert.ok(discussionButton, 'trail discussion click must not reach the modal outside-click handler');
  assert.ok(voteButton, 'trail upvote button should remain available for submitted trails');
  assert.match(voteButton[0], /:disabled="trail\.isStatic"/);
  assert.match(voteButton[0], /:aria-label="trail\.isStatic \? 'Voting unavailable for this trail'/);
});

test('empty trail guide gives a useful status and points to the existing submit action', async () => {
  const html = await readFile(path.join(projectRoot, 'index.html'), 'utf8');
  const emptyTrailState = html.match(/<p\b[^>]*x-show="communityTrails\.length === 0"[^>]*>([\s\S]*?)<\/p>/);

  assert.ok(emptyTrailState, 'trail guide should explain when no community trails are listed');
  assert.match(emptyTrailState[0], /role="status"/);
  assert.match(emptyTrailState[1], /Submit a Trail/);
});

test('account activity and notification preferences mount only for verified clients', async () => {
  const html = await readFile(path.join(projectRoot, 'index.html'), 'utf8');

  assert.match(html, /<template x-if="user && isVerified">\s*<section x-data="[\s\S]*?aria-labelledby="points-history-title"/);
  assert.match(html, /<template x-if="user && isVerified">\s*<section aria-labelledby="notification-preferences-title"/);
});

test('PWA install prompt stays in page flow so it cannot cover mobile controls', async () => {
  const html = await readFile(path.join(projectRoot, 'index.html'), 'utf8');
  const installPrompt = html.match(/<aside\b[^>]*aria-label="Install app prompt"[^>]*>/);

  assert.ok(installPrompt, 'install prompt should remain available');
  assert.doesNotMatch(installPrompt[0], /\bfixed\b/);
  assert.match(html, /\.install-prompt\s*\{\s*margin:\s*0 auto/);
});

test('footer stays hidden until initial content is ready to prevent a startup jump', async () => {
  const html = await readFile(path.join(projectRoot, 'index.html'), 'utf8');
  const footer = html.match(/<footer\b[^>]*>/)?.[0];

  assert.ok(footer, 'site footer should remain present');
  assert.match(footer, /x-show="!loading"/);
  assert.match(footer, /\bx-cloak\b/);
});

test('site header scrolls away and chat launcher stays fixed at lower right', async () => {
  const html = await readFile(path.join(projectRoot, 'index.html'), 'utf8');
  const headerStart = html.indexOf('<header x-ref="siteHeader"');
  const headerEnd = html.indexOf('</header>', headerStart);
  const chatToggle = html.indexOf('<button x-ref="chatToggle"');
  const header = html.slice(headerStart, headerEnd);
  const chatStyles = html.match(/\.chat-widget-shell\s*\{[^}]*\}/)?.[0];

  assert.ok(headerStart >= 0, 'site header must remain present');
  assert.ok(headerEnd > headerStart, 'site header must close');
  assert.ok(chatToggle > headerEnd, 'chat launcher must sit outside the site header');
  assert.doesNotMatch(header, /\bsticky\b/);
  assert.match(html, /<div class="rainbow-top-bar"><\/div>/);
  assert.match(html, /\.site-header\s*\{\s*position:\s*relative;/);
  assert.match(html, /\.site-header-content\s*\{[^}]*flex-direction:\s*row/s);
  assert.ok(chatStyles, 'chat widget positioning styles must remain present');
  assert.match(chatStyles, /position:\s*fixed/);
  assert.match(chatStyles, /right:\s*calc\(1rem \+ env\(safe-area-inset-right\)\)/);
  assert.match(chatStyles, /bottom:\s*calc\(1rem \+ env\(safe-area-inset-bottom\)\)/);
  assert.match(html, /aria-label="Toggle chat options" class="w-full h-full/);
  assert.match(html, /:aria-expanded="showChatWidget"/);
  assert.match(html, /\.chat-widget-menu\s*\{[\s\S]*?bottom:\s*calc\(100% \+ 0\.75rem\)/);
});

test('public Walkies booking links use direct booking and profile links stay distinct', async () => {
  const index = await readFile(path.join(projectRoot, 'index.html'), 'utf8');
  const servicePage = await readFile(path.join(projectRoot, 'cincinnati-dog-walking.html'), 'utf8');
  const bookingUrl = 'https://journal.personalwalkies.com/p/gvyNdU6CsuV02d5LPZa1/book';
  const profileUrl = 'https://www.personalwalkies.com/company/gvyNdU6CsuV02d5LPZa1';

  assert.equal(index.split(`href="${bookingUrl}"`).length - 1, 3);
  assert.equal(servicePage.split(`href="${bookingUrl}"`).length - 1, 1);
  assert.match(index, new RegExp(`<a href="${profileUrl}"[^>]*>View Walkies Profile<\\/a>`));
  assert.match(servicePage, new RegExp(`<a href="${profileUrl}"[^>]*>View Walkies Profile<\\/a>`));
  assert.match(servicePage, /Book through Walkies/);
});

test('home logo link gets its accessible name from visible text', async () => {
  const html = await readFile(path.join(projectRoot, 'index.html'), 'utf8');
  const homeLink = html.match(/<a href="\/" @click\.prevent="currentView = 'home'"[\s\S]*?<\/a>/);

  assert.ok(homeLink, 'home logo link must remain present');
  assert.doesNotMatch(homeLink[0], /\baria-label=/);
  assert.match(homeLink[0], /<img[^>]*alt=""/);
  assert.match(homeLink[0], /<h1[^>]*>Pet Care by Steven<\/h1>/);
  assert.match(homeLink[0], /<p[^>]*>Professional Pet Sitting & Dog Walking<\/p>/);
});

test('auth actions expose and clear busy state, and show friendly errors', async () => {
  const { app } = await loadPawApp();
  app.authForm = { name: '', email: 'customer@example.com', password: 'password', refCode: '' };

  const pendingAuth = app.handleAuth();
  assert.equal(app.authSubmitting, true);
  const duplicateAuth = app.handleAuth();
  await duplicateAuth;
  assert.equal(app.authSubmitting, true);
  await pendingAuth;
  assert.equal(app.authSubmitting, false);
  assert.equal(app.authError, 'We could not sign you in. Check your email and password, then try again.');

  app.authMode = 'signup';
  const pendingSignup = app.handleAuth();
  app.authMode = 'login';
  await pendingSignup;
  assert.equal(app.authError, 'We could not create your account. Check your details and try again.');

  const pendingGoogleAuth = app.handleGoogleAuth();
  await pendingGoogleAuth;
  assert.equal(app.authSubmitting, false);
  assert.equal(app.authError, 'Google sign-in could not be completed. Please try again.');

  const pendingPasswordReset = app.handleForgotPassword();
  assert.equal(app.authSubmitting, true);
  await pendingPasswordReset;
  assert.equal(app.authSubmitting, false);
  assert.match(app.authSuccess, /password reset link sent/i);

  assert.equal(
    app.getAuthErrorMessage({ code: 'auth/invalid-credential', message: 'Firebase: auth/invalid-credential' }),
    'Your email or password is incorrect. Check your details or reset your password.'
  );
  assert.equal(
    app.getAuthErrorMessage({ code: 'auth/popup-closed-by-user' }, 'google'),
    'Google sign-in was closed before it finished. Try again when you are ready.'
  );
});

test('care-plan requests accept Firestore length boundaries', async () => {
  const { app, state } = await loadPawApp({
    fetch: async () => ({ ok: true, json: async () => ({ success: true }) })
  });
  const minimumRequest = {
    name: 'A',
    email: 'a@b',
    phone: '1234567',
    source: '',
    details: '12345678',
    honey: '',
    startedAt: Date.now() - 2000
  };
  app.carePlanForm = minimumRequest;

  await app.submitCarePlanRequest();

  assert.equal(app.carePlanStatus.success, true);
  assert.equal(state.care_requests.size, 1);
  assert.equal([...state.care_requests.values()][0].name.length, 1);
  assert.equal([...state.care_requests.values()][0].email.length, 3);
  assert.equal([...state.care_requests.values()][0].phone.length, 7);
  assert.equal([...state.care_requests.values()][0].details.length, 8);

  const domain = `${'b'.repeat(63)}.${'b'.repeat(63)}.${'b'.repeat(61)}`;
  app.carePlanForm = {
    name: 'N'.repeat(100),
    email: `${'a'.repeat(64)}@${domain}`,
    phone: '1'.repeat(40),
    source: 'S'.repeat(80),
    details: 'D'.repeat(2000),
    honey: '',
    startedAt: Date.now() - 2000
  };

  await app.submitCarePlanRequest();

  assert.equal(app.carePlanStatus.success, true);
  assert.equal(state.care_requests.size, 2);
  const savedMaximum = [...state.care_requests.values()][1];
  assert.equal(savedMaximum.name.length, 100);
  assert.equal(savedMaximum.email.length, 254);
  assert.equal(savedMaximum.phone.length, 40);
  assert.equal(savedMaximum.source.length, 80);
  assert.equal(savedMaximum.details.length, 2000);
});

test('care-plan form exposes the matching browser length limits', async () => {
  const html = await readFile(path.join(projectRoot, 'index.html'), 'utf8');
  const formMarkup = html.match(/<form @submit\.prevent="submitCarePlanRequest\(\)"[\s\S]*?<\/form>/)?.[0];

  assert.ok(formMarkup);
  assert.match(formMarkup, /x-model\.trim="carePlanForm\.name"[^>]*minlength="1"[^>]*maxlength="100"/);
  assert.match(formMarkup, /x-model\.trim="carePlanForm\.email"[^>]*minlength="3"[^>]*maxlength="254"/);
  assert.match(formMarkup, /x-model\.trim="carePlanForm\.phone"[^>]*minlength="7"[^>]*maxlength="40"/);
  assert.match(formMarkup, /x-model\.trim="carePlanForm\.details"[^>]*minlength="8"[^>]*maxlength="2000"/);
});

test('care-plan honeypot has stable field attributes and stays hidden from assistive tech', async () => {
  const html = await readFile(path.join(projectRoot, 'index.html'), 'utf8');
  const honeypot = html.match(/<input\b(?=[^>]*\bid="care-plan-honeypot")[^>]*>/)?.[0];

  assert.ok(honeypot);
  assert.match(honeypot, /\bname="honey"/);
  assert.match(honeypot, /\bx-model="carePlanForm\.honey"/);
  assert.match(honeypot, /\btabindex="-1"/);
  assert.match(honeypot, /\baria-hidden="true"/);
  assert.match(honeypot, /\bclass="hidden"/);
});

test('quote estimator controls have associated visible labels and stable field names', async () => {
  const html = await readFile(path.join(projectRoot, 'index.html'), 'utf8');

  for (const [id, name, label] of [
    ['quote-service-type', 'serviceType', 'Service Type'],
    ['quote-visit-duration', 'visitDuration', 'Duration'],
    ['quote-pet-count', 'petCount', 'Number of Pets'],
    ['quote-visits-per-week', 'visitsPerWeek', 'Visits per Week']
  ]) {
    assert.match(html, new RegExp(`<label\\s+for="${id}"[^>]*>${label}<\\/label>`));
    assert.match(html, new RegExp(`<(?:select|input)\\b[^>]*\\bid="${id}"[^>]*\\bname="${name}"`));
  }
});

test('service-area search has a visible associated label and stable field name', async () => {
  const html = await readFile(path.join(projectRoot, 'index.html'), 'utf8');
  const searchInput = html.match(/<input\b(?=[^>]*\bid="service-area-search")[^>]*>/)?.[0];

  assert.ok(searchInput);
  assert.match(html, /<label for="service-area-search"[^>]*>City or ZIP code<\/label>/);
  assert.match(searchInput, /\bname="serviceAreaQuery"/);
  assert.match(searchInput, /aria-label="City or ZIP code"/);
});

test('care-plan requests reject values outside Firestore length boundaries before writing', async () => {
  let requestCount = 0;
  const { app, state } = await loadPawApp({
    fetch: async () => {
      requestCount += 1;
      return { ok: true, json: async () => ({ success: true }) };
    }
  });
  const validRequest = {
    name: 'Test Customer',
    email: 'customer@example.com',
    phone: '5135550100',
    source: 'Referral',
    details: 'Two walks next week',
    honey: '',
    startedAt: Date.now() - 2000
  };
  const invalidRequests = [
    [{ name: 'N'.repeat(101) }, /Name must be 1–100 characters/],
    [{ email: 'a@' }, /Email address must be 3–254 characters/],
    [{ email: 'a'.repeat(255) }, /Email address must be 3–254 characters/],
    [{ phone: '1'.repeat(6) }, /Phone number must be 7–40 characters/],
    [{ phone: '1'.repeat(41) }, /Phone number must be 7–40 characters/],
    [{ source: 'S'.repeat(81) }, /How you found us must be 80 characters or fewer/],
    [{ details: 'D'.repeat(7) }, /Care details must be 8–2000 characters/],
    [{ details: 'D'.repeat(2001) }, /Care details must be 8–2000 characters/]
  ];

  for (const [overrides, message] of invalidRequests) {
    app.carePlanForm = { ...validRequest, ...overrides };

    await app.submitCarePlanRequest();

    assert.equal(app.carePlanStatus.success, false);
    assert.equal(app.carePlanStatus.submitting, false);
    assert.match(app.carePlanStatus.message, message);
    assert.equal(state.care_requests?.size || 0, 0);
    assert.equal(requestCount, 0);
  }
});

test('notification composer sends category separately from type and destination', async () => {
  let capturedRequest;
  const { app } = await loadPawApp();
  app.notificationForm = {
    ...app.notificationForm,
    audience: 'client',
    clientUid: 'customer-1',
    category: 'marketing',
    title: 'Spring offer',
    body: 'Save on your next visit.',
    url: '/?view=loyalty',
    notificationType: 'promotional_offer',
    customData: '{"campaign":"spring"}'
  };
  app.notificationRequest = async (path, payload) => {
    capturedRequest = { path, payload: { ...payload } };
    return { id: 'notification-1', recipients: 1 };
  };

  await app.sendRemoteNotification();

  assert.equal(capturedRequest.path, '/v1/notifications/send');
  assert.equal(capturedRequest.payload.category, 'marketing');
  assert.equal(capturedRequest.payload.notificationType, 'promotional_offer');
  assert.equal(capturedRequest.payload.url, '/?view=loyalty');
  assert.equal(capturedRequest.payload.clientUid, 'customer-1');
  assert.equal(capturedRequest.payload.customData, '{"campaign":"spring"}');
  assert.equal(app.notificationForm.category, 'service');
});

async function createOneSignalIdentitySecret() {
  const keys = await webcrypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
  const privateKey = Buffer.from(await webcrypto.subtle.exportKey('pkcs8', keys.privateKey)).toString('base64');
  const identitySecret = `-----BEGIN PRIVATE KEY-----\\n${privateKey.match(/.{1,64}/g).join('\\n')}\\n-----END PRIVATE KEY-----`;
  return { identitySecret, publicKey: keys.publicKey };
}

function decodedJwtPart(value) {
  return JSON.parse(Buffer.from(value, 'base64url').toString('utf8'));
}

async function assertOneSignalUserJwt(authorization, expectedExternalId, expectedAppId, publicKey) {
  assert.equal(typeof authorization, 'string');
  assert.ok(authorization.startsWith('Bearer '));
  const [headerPart, payloadPart, signaturePart] = authorization.slice(7).split('.');
  const header = decodedJwtPart(headerPart);
  const claims = decodedJwtPart(payloadPart);
  assert.equal(header.alg, 'ES256');
  assert.equal(claims.iss, expectedAppId);
  assert.equal(claims.identity.external_id, expectedExternalId);
  const valid = await webcrypto.subtle.verify(
    { name: 'ECDSA', hash: 'SHA-256' },
    publicKey,
    Buffer.from(signaturePart, 'base64url'),
    new TextEncoder().encode(`${headerPart}.${payloadPart}`)
  );
  assert.equal(valid, true);
}

test('OneSignal identity token is signed for the authenticated Firebase UID only', async t => {
  const worker = await loadWorker();
  const { token, publicJwk } = await createAdminToken({ uid: 'signed-in-customer' });
  const { identitySecret, publicKey } = await createOneSignalIdentitySecret();
  t.mock.method(globalThis, 'fetch', async input => {
    assert.ok(String(input).includes('securetoken@system.gserviceaccount.com'));
    return new Response(JSON.stringify({ keys: [publicJwk] }), { status: 200 });
  });

  const response = await worker.fetch(new Request('https://worker.example/v1/onesignal/identity-token', {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ externalId: 'another-customer' })
  }), {
    ONESIGNAL_APP_ID: 'test-app',
    ONESIGNAL_IDENTITY_VERIFICATION_SECRET_KEY: identitySecret
  });
  const result = await response.json();
  assert.equal(response.status, 200);
  assert.equal(result.externalId, 'signed-in-customer');
  const [headerPart, payloadPart, signaturePart] = result.token.split('.');
  const claims = JSON.parse(Buffer.from(payloadPart, 'base64url').toString('utf8'));
  assert.deepEqual(JSON.parse(Buffer.from(headerPart, 'base64url').toString('utf8')), { alg: 'ES256', typ: 'JWT' });
  assert.equal(claims.iss, 'test-app');
  assert.equal(claims.identity.external_id, 'signed-in-customer');
  assert.ok(claims.exp > Math.floor(Date.now() / 1000));
  assert.ok(claims.exp <= Math.floor(Date.now() / 1000) + 15 * 60);
  assert.equal(await webcrypto.subtle.verify(
    { name: 'ECDSA', hash: 'SHA-256' },
    publicKey,
    Buffer.from(signaturePart, 'base64url'),
    new TextEncoder().encode(`${headerPart}.${payloadPart}`)
  ), true);

  const missingAuthResponse = await worker.fetch(new Request('https://worker.example/v1/onesignal/identity-token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ externalId: 'another-customer' })
  }), {
    ONESIGNAL_APP_ID: 'test-app',
    ONESIGNAL_IDENTITY_VERIFICATION_SECRET_KEY: identitySecret
  });
  assert.equal(missingAuthResponse.status, 400);

  const parts = token.split('.');
  const firstSignatureCharacter = parts[2][0];
  parts[2] = `${firstSignatureCharacter === 'A' ? 'B' : 'A'}${parts[2].slice(1)}`;
  const invalidAuthResponse = await worker.fetch(new Request('https://worker.example/v1/onesignal/identity-token', {
    method: 'POST',
    headers: { Authorization: `Bearer ${parts.join('.')}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ externalId: 'another-customer' })
  }), {
    ONESIGNAL_APP_ID: 'test-app',
    ONESIGNAL_IDENTITY_VERIFICATION_SECRET_KEY: identitySecret
  });
  assert.equal(invalidAuthResponse.status, 400);
  assert.match((await invalidAuthResponse.json()).error, /sign-in token is invalid/i);
});

function base64UrlJson(value) {
  return Buffer.from(JSON.stringify(value)).toString('base64url');
}

async function createAdminToken({ uid = 'test-admin', email = 'admin@example.com', emailVerified = true } = {}) {
  const keys = await webcrypto.subtle.generateKey({
    name: 'RSASSA-PKCS1-v1_5',
    modulusLength: 2048,
    publicExponent: new Uint8Array([1, 0, 1]),
    hash: 'SHA-256'
  }, true, ['sign', 'verify']);
  const publicJwk = await webcrypto.subtle.exportKey('jwk', keys.publicKey);
  publicJwk.kid = 'test-key';
  const issuedAt = Math.floor(Date.now() / 1000);
  const encodedHeader = base64UrlJson({ alg: 'RS256', kid: 'test-key' });
  const encodedPayload = base64UrlJson({
    aud: 'paw-points-app',
    iss: 'https://securetoken.google.com/paw-points-app',
    sub: uid,
    email,
    email_verified: emailVerified,
    iat: issuedAt,
    auth_time: issuedAt,
    exp: issuedAt + 3600
  });
  const signingInput = `${encodedHeader}.${encodedPayload}`;
  const signature = await webcrypto.subtle.sign(
    'RSASSA-PKCS1-v1_5',
    keys.privateKey,
    new TextEncoder().encode(signingInput)
  );
  return {
    token: `${signingInput}.${Buffer.from(signature).toString('base64url')}`,
    publicJwk
  };
}

async function loadWorker() {
  const source = await readFile(path.join(projectRoot, 'notifications-worker/src/index.js'), 'utf8');
  const moduleUrl = `data:text/javascript;base64,${Buffer.from(source).toString('base64')}`;
  return (await import(moduleUrl)).default;
}

test('an invalid notification audience cannot fall back to a broadcast', async t => {
  const worker = await loadWorker();
  const { token, publicJwk } = await createAdminToken();
  let sendCount = 0;
  let appCheckVerified = false;
  t.mock.method(globalThis, 'fetch', async url => {
    if (String(url).includes('securetoken@system.gserviceaccount.com')) {
      return new Response(JSON.stringify({ keys: [publicJwk] }), { status: 200 });
    }
    if (String(url).includes('/documents/admins/test-admin')) {
      appCheckVerified = true;
      return new Response(JSON.stringify({ fields: { enabled: { booleanValue: true } } }), { status: 200 });
    }
    sendCount += 1;
    return new Response('{}', { status: 200 });
  });

  const response = await worker.fetch(new Request('https://worker.example/v1/notifications/send', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
      'X-Firebase-AppCheck': 'valid-test-app-check'
    },
    body: JSON.stringify({ audience: 'everyone-ish', title: 'Update', body: 'Please read this.' })
  }), {
    ADMIN_EMAILS: 'admin@example.com',
    ONESIGNAL_APP_ID: 'test-app',
    ONESIGNAL_APP_API_KEY: 'test-key'
  });

  assert.equal(response.status, 400);
  assert.equal(appCheckVerified, true);
  assert.equal(sendCount, 0);
});

test('a scheduled reminder with no OneSignal recipients is not recorded as sent', async t => {
  const worker = await loadWorker();
  const { identitySecret } = await createOneSignalIdentitySecret();
  const updates = [];
  const reminder = {
    id: 'reminder-1',
    client_uid: 'customer-1',
    title: 'Visit reminder',
    body: 'A visit is coming up.',
    url: '/?view=home'
  };
  const database = {
    prepare(sql) {
      let bindings = [];
      return {
        bind(...values) { bindings = values; return this; },
        async all() { return { results: [reminder] }; },
        async run() { updates.push({ sql, bindings }); return { meta: { changes: 1 } }; }
      };
    }
  };
  t.mock.method(globalThis, 'fetch', async input => {
    const url = String(input);
    if (url.includes('/users/by/external_id/')) {
      return new Response(JSON.stringify({
        identity: { external_id: decodeURIComponent(url.split('/').at(-1)) },
        properties: { tags: {} }
      }), { status: 200 });
    }
    return new Response(JSON.stringify({ recipients: 0 }), { status: 200 });
  });
  let scheduledWork;

  await worker.scheduled({}, {
    DB: database,
    ONESIGNAL_APP_ID: 'test-app',
    ONESIGNAL_APP_API_KEY: 'test-key',
    ONESIGNAL_IDENTITY_VERIFICATION_SECRET_KEY: identitySecret,
    ONESIGNAL_IDENTITY_VERIFICATION_ENFORCED: 'true'
  }, {
    waitUntil(promise) { scheduledWork = promise; }
  });
  await scheduledWork;

  const statusUpdate = updates.find(update => update.sql.includes('UPDATE scheduled_notifications'));
  assert.ok(statusUpdate);
  assert.doesNotMatch(statusUpdate.sql, /SET status\s*=\s*'sent'/i);
  assert.equal(statusUpdate.bindings.includes('sent'), false);
});

test('the reminder list returns pending and recent failed reminders with bounded safe details', async t => {
  const worker = await loadWorker();
  const { token, publicJwk } = await createAdminToken();
  const queries = [];
  const pendingReminder = {
    id: 'pending-1',
    client_uid: 'customer-1',
    title: 'Upcoming visit',
    body: 'A walk is scheduled.',
    send_at: '2026-12-22T17:00:00.000Z',
    status: 'pending',
    created_at: '2026-12-20T12:00:00.000Z',
    failure_reason: null
  };
  const failedReminder = {
    id: 'failed-1',
    client_uid: 'customer-2',
    title: 'Missed visit reminder',
    body: 'A walk was scheduled.',
    send_at: '2026-12-18T17:00:00.000Z',
    status: 'failed',
    created_at: '2026-12-18T12:00:00.000Z',
    failure_reason: 'Delivery failed. '.repeat(30)
  };
  const database = {
    prepare(sql) {
      queries.push(sql);
      let bindings = [];
      return {
        bind(...values) { bindings = values; return this; },
        async all() {
          return { results: sql.includes("status = 'pending'") ? [pendingReminder] : [failedReminder] };
        },
        async run() { return { meta: { changes: bindings[0] === 'pending-1' ? 1 : 0 } }; }
      };
    }
  };
  t.mock.method(globalThis, 'fetch', async input => {
    const url = String(input);
    if (url.includes('securetoken@system.gserviceaccount.com')) {
      return new Response(JSON.stringify({ keys: [publicJwk] }), { status: 200 });
    }
    if (url.includes('/documents/admins/test-admin')) {
      return new Response(JSON.stringify({ fields: { enabled: { booleanValue: true } } }), { status: 200 });
    }
    throw new Error(`Unexpected fetch URL ${url}`);
  });

  const response = await worker.fetch(new Request('https://worker.example/v1/reminders/list', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
      'X-Firebase-AppCheck': 'valid-test-app-check'
    },
    body: '{}'
  }), { DB: database });
  const result = await response.json();

  assert.equal(response.status, 200);
  assert.deepEqual(result.reminders.map(reminder => reminder.status), ['pending', 'failed']);
  assert.equal(result.reminders[0].failure_reason, '');
  assert.equal(result.reminders[1].failure_reason.length, 240);
  assert.match(queries[0], /status = 'pending'/);
  assert.match(queries[1], /status = 'failed'.*datetime\(created_at\).*'-30 days'/);

  const cancel = id => worker.fetch(new Request('https://worker.example/v1/reminders/cancel', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
      'X-Firebase-AppCheck': 'valid-test-app-check'
    },
    body: JSON.stringify({ id })
  }), { DB: database });
  assert.equal((await cancel('pending-1')).status, 200);
  assert.equal((await cancel('failed-1')).status, 400);
});

test('the identity rollout gate blocks targeted sends and due reminders while broadcasts remain available', async t => {
  const worker = await loadWorker();
  const { token, publicJwk } = await createAdminToken();
  const oneSignalPayloads = [];
  const databaseQueries = [];
  const database = {
    prepare(sql) {
      databaseQueries.push(sql);
      return {
        bind() { return this; },
        async run() { return { meta: { changes: 1 } }; }
      };
    }
  };
  t.mock.method(globalThis, 'fetch', async (input, init = {}) => {
    const url = String(input);
    if (url.includes('securetoken@system.gserviceaccount.com')) {
      return new Response(JSON.stringify({ keys: [publicJwk] }), { status: 200 });
    }
    if (url.includes('/documents/admins/test-admin')) {
      return new Response(JSON.stringify({ fields: { enabled: { booleanValue: true } } }), { status: 200 });
    }
    if (url.includes('/users/by/external_id/')) {
      throw new Error('A gated targeted send must not query the OneSignal User API.');
    }
    if (url.includes('api.onesignal.com/notifications')) {
      oneSignalPayloads.push(JSON.parse(init.body));
      return new Response(JSON.stringify({ id: 'broadcast-1', recipients: 1 }), { status: 200 });
    }
    throw new Error(`Unexpected fetch URL ${url}`);
  });
  const env = {
    DB: database,
    ONESIGNAL_APP_ID: 'test-app',
    ONESIGNAL_APP_API_KEY: 'test-key',
    ONESIGNAL_IDENTITY_VERIFICATION_ENFORCED: 'false'
  };
  const send = body => worker.fetch(new Request('https://worker.example/v1/notifications/send', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
      'X-Firebase-AppCheck': 'valid-test-app-check'
    },
    body: JSON.stringify(body)
  }), env);

  const targetedResponse = await send({
    audience: 'client',
    clientUid: 'customer-1',
    category: 'service',
    title: 'Visit update',
    body: 'Your walk is tomorrow.'
  });
  assert.equal(targetedResponse.status, 500);
  assert.match((await targetedResponse.json()).error, /targeted notifications are disabled/i);
  assert.equal(oneSignalPayloads.length, 0);

  const broadcastResponse = await send({
    audience: 'all',
    category: 'service',
    title: 'Service update',
    body: 'A service update is available.'
  });
  assert.equal(broadcastResponse.status, 200);
  assert.equal(oneSignalPayloads.length, 1);
  assert.equal(oneSignalPayloads[0].include_aliases, undefined);
  assert.ok(oneSignalPayloads[0].filters.length > 0);

  const queryCountBeforeScheduledTick = databaseQueries.length;
  let scheduledWork;
  await worker.scheduled({}, env, { waitUntil(promise) { scheduledWork = promise; } });
  await scheduledWork;
  assert.equal(databaseQueries.length, queryCountBeforeScheduledTick);
});

test('reward redemption updates the balance, coupon, and history entry in one transaction', async () => {
  const { app, state, transactionLog } = await loadPawApp({
    records: {
      clients: {
        customer: { points: 6000, lifetimePoints: 6000, coupons: [] }
      }
    }
  });
  app.user = { uid: 'customer', displayName: 'Pet Parent' };
  app.userData = { points: 6000, lifetimePoints: 6000, coupons: [] };

  await app.redeemReward(5000, '$10 Off Next Visit');

  const customer = state.clients.get('customer');
  const history = state['clients/customer/points_history'];
  assert.equal(customer.points, 1000);
  assert.equal(customer.coupons.length, 1);
  assert.equal(history.size, 1);
  const entry = [...history.values()][0];
  assert.equal(entry.type, 'redemption');
  assert.equal(entry.delta, -5000);
  assert.equal(entry.balance, 1000);
  assert.equal(entry.couponCode, customer.coupons[0].code);
  assert.equal([...history.keys()][0], entry.couponCode);
  assert.equal(transactionLog.at(-1).filter(write => write.type === 'update').length, 1);
  assert.equal(transactionLog.at(-1).filter(write => write.type === 'set').length, 1);
  assert.equal(app.pointsHistory.length, 1);
});

test('a redemption finishing after an account switch cannot update or notify the new account', async () => {
  const alerts = [];
  const notifications = [];
  const pushes = [];
  let historyLoads = 0;
  let identityUpdates = 0;
  const { app, state } = await loadPawApp({
    alert: message => alerts.push(message),
    records: {
      clients: {
        'customer-a': { points: 6000, lifetimePoints: 6000, coupons: [] },
        'customer-b': { points: 300, lifetimePoints: 300, coupons: [] }
      }
    }
  });
  app.user = { uid: 'customer-a', displayName: 'Customer A' };
  app.userData = { points: 6000, lifetimePoints: 6000, coupons: [] };
  app.loadPointsHistory = async () => { historyLoads += 1; };
  app.identifyOneSignalUser = async () => { identityUpdates += 1; };
  app.showPersonalNotification = (...args) => { notifications.push(args); };
  app.sendRewardRedemptionPush = async (...args) => { pushes.push(args); };

  const pendingRedemption = app.redeemReward(5000, '$10 Off Next Visit');
  app.setActiveUser({ uid: 'customer-b', displayName: 'Customer B' });
  app.userData = { points: 300, lifetimePoints: 300, coupons: [] };
  await pendingRedemption;

  assert.equal(state.clients.get('customer-a').points, 1000);
  assert.equal(state.clients.get('customer-a').coupons.length, 1);
  assert.equal(app.user.uid, 'customer-b');
  assert.equal(app.userData.points, 300);
  assert.deepEqual(app.userData.coupons, []);
  assert.equal(historyLoads, 0);
  assert.equal(identityUpdates, 0);
  assert.equal(notifications.length, 0);
  assert.equal(pushes.length, 0);
  assert.deepEqual(alerts, []);
});

test('saving notification preferences persists settings and refreshes OneSignal tags', async () => {
  const addedTags = [];
  const loginCalls = [];
  const oneSignal = {
    async login(...args) { loginCalls.push(args); },
    User: {
      PushSubscription: { optedIn: true },
      async addTags(tags) { addedTags.push(tags); }
    }
  };
  const { app, state } = await loadPawApp({
    oneSignal,
    records: {
      clients: {
        customer: { name: 'Test Customer', points: 250, notificationPreferences: {} }
      }
    }
  });
  app.user = { uid: 'customer', displayName: 'Test Customer' };
  app.userData = {
    name: 'Test Customer',
    points: 250,
    notificationPreferences: { booking: false, rewards: true, service: false, marketing: true }
  };
  app.notificationServiceConfigured = true;
  app.notificationRequest = async path => {
    assert.equal(path, '/v1/onesignal/identity-token');
    return { externalId: 'customer', token: 'signed-identity-token' };
  };

  const saved = await app.saveNotificationPreferences();

  assert.deepEqual({ ...saved }, { booking: false, rewards: true, service: false, marketing: true });
  assert.deepEqual({ ...state.clients.get('customer').notificationPreferences }, { booking: false, rewards: true, service: false, marketing: true });
  assert.equal(addedTags.length, 1);
  assert.equal(addedTags[0].notify_booking, 'false');
  assert.equal(addedTags[0].notify_rewards, 'true');
  assert.equal(addedTags[0].notify_service, 'false');
  assert.equal(addedTags[0].notify_marketing, 'true');
  assert.equal(addedTags[0].firebase_uid, undefined);
  assert.deepEqual(loginCalls, [['customer', 'signed-identity-token']]);
});

test('availability rejects malformed dates and supports create, update, and delete', async () => {
  const { app, state } = await loadPawApp();
  app.isAdmin = true;
  app.user = { uid: 'admin' };
  app.availabilityForm = { date: '2027-02-30', status: 'available', note: '' };

  await assert.rejects(app.saveAvailabilityDay(), /valid date/i);
  assert.equal(state.availability_days, undefined);

  app.availabilityForm = { date: '2027-02-28', status: 'limited', note: '  Morning walks only.  ' };
  await app.saveAvailabilityDay();

  assert.deepEqual({ ...state.availability_days.get('2027-02-28') }, {
    date: '2027-02-28',
    status: 'limited',
    note: 'Morning walks only.',
    updatedAt: state.availability_days.get('2027-02-28').updatedAt
  });
  assert.equal(app.availabilityDays.length, 1);

  await app.deleteAvailabilityDay('2027-02-28');
  assert.equal(state.availability_days.has('2027-02-28'), false);
});

test('care requests persist when FormSubmit fails after the record was created', async () => {
  const { app, state } = await loadPawApp({
    fetch: async () => { throw new Error('FormSubmit unavailable'); }
  });
  app.user = { uid: 'customer' };
  app.carePlanForm = {
    name: 'Test Customer',
    email: 'customer@example.com',
    phone: '5135550100',
    source: 'Website',
    details: 'Medication and evening walk',
    honey: '',
    startedAt: Date.now() - 2000
  };

  await app.submitCarePlanRequest();

  assert.equal(state.care_requests.size, 1);
  const saved = [...state.care_requests.values()][0];
  assert.equal(saved.status, 'new');
  assert.equal(saved.userUid, 'customer');
  assert.match(app.carePlanStatus.message, /saved, but the email notification could not be sent/i);
  assert.equal(app.carePlanStatus.requestId, [...state.care_requests.keys()][0]);
});

test('care-request stages are administrator-only and validated', async () => {
  const { app, state } = await loadPawApp({
    records: {
      care_requests: {
        request: { status: 'new', name: 'Customer', details: 'Dog walks' }
      }
    }
  });
  app.user = { uid: 'customer' };
  app.careRequests = [{ id: 'request', status: 'new' }];

  await assert.rejects(app.updateCareRequestStatus('request', 'contacted'), /administrator/i);
  assert.equal(state.care_requests.get('request').status, 'new');

  app.isAdmin = true;
  app.user = { uid: 'admin' };
  await assert.rejects(app.updateCareRequestStatus('request', 'cancelled'), /valid care request status/i);
  assert.equal(state.care_requests.get('request').status, 'new');

  await app.updateCareRequestStatus('request', 'meet_and_greet');
  assert.equal(state.care_requests.get('request').status, 'meet_and_greet');
  assert.equal([...state.admin_activity.values()][0].action, 'care_request_status');
});

test('client history is scoped to the signed-in client and activity fetch is read-only and admin-only', async () => {
  const { app, state, queryLog } = await loadPawApp({
    records: {
      'clients/customer-a/points_history': {
        entryA: { delta: 100, balance: 100, createdAt: '2026-01-01' }
      },
      'clients/customer-b/points_history': {
        entryB: { delta: 200, balance: 200, createdAt: '2026-01-02' }
      },
      admin_activity: {
        activity1: { action: 'availability_updated', summary: 'Date updated', actorUid: 'admin' }
      }
    }
  });
  app.user = { uid: 'customer-a' };
  await app.loadPointsHistory();
  assert.equal(app.pointsHistory[0].id, 'entryA');

  app.user = { uid: 'customer-b' };
  await app.loadPointsHistory();
  assert.equal(app.pointsHistory[0].id, 'entryB');
  assert.deepEqual(queryLog.slice(0, 2), [
    'clients/customer-a/points_history',
    'clients/customer-b/points_history'
  ]);

  const historySnapshot = structuredClone([...state.admin_activity.entries()]);
  app.isAdmin = false;
  await app.fetchAdminActivity();
  assert.match(app.activityLogError, /administrator/i);
  assert.equal(queryLog.includes('admin_activity'), false);

  app.isAdmin = true;
  app.user = { uid: 'admin' };
  await app.fetchAdminActivity();
  assert.equal(app.activityLog[0].id, 'activity1');
  assert.deepEqual([...state.admin_activity.entries()], historySnapshot);
});

test('reward and booking notifications target the client and honor preference tags', async t => {
  const worker = await loadWorker();
  const { token, publicJwk } = await createAdminToken();
  const { identitySecret, publicKey } = await createOneSignalIdentitySecret();
  const oneSignalPayloads = [];
  const adminChecks = [];
  const database = {
    prepare() {
      return {
        bind() { return this; },
        async run() { return { meta: { changes: 1 } }; }
      };
    }
  };
  t.mock.method(globalThis, 'fetch', async (input, init = {}) => {
    const url = String(input);
    if (url.includes('securetoken@system.gserviceaccount.com')) {
      return new Response(JSON.stringify({ keys: [publicJwk] }), { status: 200 });
    }
    if (url.includes('/documents/admins/test-admin')) {
      adminChecks.push(init.headers);
      return new Response(JSON.stringify({ fields: { enabled: { booleanValue: true } } }), { status: 200 });
    }
    if (url.includes('/users/by/external_id/')) {
      const externalId = decodeURIComponent(url.split('/').at(-1));
      assert.equal(init.method || 'GET', 'GET');
      await assertOneSignalUserJwt(init.headers.Authorization, externalId, 'test-app', publicKey);
      return new Response(JSON.stringify({
        identity: { external_id: externalId },
        properties: { tags: { firebase_uid: 'spoofed-other-client' } }
      }), { status: 200 });
    }
    if (url.includes('api.onesignal.com/notifications')) {
      oneSignalPayloads.push(JSON.parse(init.body));
      return new Response(JSON.stringify({ id: `notification-${oneSignalPayloads.length}`, recipients: 1 }), { status: 200 });
    }
    throw new Error(`Unexpected fetch URL ${url}`);
  });
  const env = {
    DB: database,
    ONESIGNAL_APP_ID: 'test-app',
    ONESIGNAL_APP_API_KEY: 'test-key',
    ONESIGNAL_IDENTITY_VERIFICATION_SECRET_KEY: identitySecret,
    ONESIGNAL_IDENTITY_VERIFICATION_ENFORCED: 'true'
  };

  const rewardResponse = await worker.fetch(new Request('https://worker.example/v1/notifications/self-reward', {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ couponCode: 'PAW-ABCD1234', rewardTitle: 'Reward' })
  }), env);
  assert.equal(rewardResponse.status, 200);

  const bookingResponse = await worker.fetch(new Request('https://worker.example/v1/notifications/send', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
      'X-Firebase-AppCheck': 'valid-test-app-check'
    },
    body: JSON.stringify({
      audience: 'client',
      clientUid: 'booking-customer',
      category: 'booking',
      title: 'Upcoming visit',
      body: 'Your walk is tomorrow.',
      notificationType: 'appointment'
    })
  }), env);
  assert.equal(bookingResponse.status, 200);
  assert.equal(adminChecks.length, 1);
  assert.equal(adminChecks[0]['X-Firebase-AppCheck'], 'valid-test-app-check');

  assert.deepEqual(oneSignalPayloads[0].include_aliases, { external_id: ['test-admin'] });
  assert.equal(oneSignalPayloads[0].filters, undefined);

  assert.deepEqual(oneSignalPayloads[1].include_aliases, { external_id: ['booking-customer'] });
  assert.equal(oneSignalPayloads[1].filters, undefined);
});

test('marketing sends require explicit marketing category and exclude opted-out clients', async t => {
  const worker = await loadWorker();
  const { token, publicJwk } = await createAdminToken();
  const { identitySecret, publicKey } = await createOneSignalIdentitySecret();
  const oneSignalPayloads = [];
  const database = {
    prepare() {
      return {
        bind() { return this; },
        async run() { return { meta: { changes: 1 } }; }
      };
    }
  };
  t.mock.method(globalThis, 'fetch', async (input, init = {}) => {
    const url = String(input);
    if (url.includes('securetoken@system.gserviceaccount.com')) {
      return new Response(JSON.stringify({ keys: [publicJwk] }), { status: 200 });
    }
    if (url.includes('/documents/admins/test-admin')) {
      return new Response(JSON.stringify({ fields: { enabled: { booleanValue: true } } }), { status: 200 });
    }
    if (url.includes('/users/by/external_id/')) {
      const externalId = decodeURIComponent(url.split('/').at(-1));
      assert.equal(init.method || 'GET', 'GET');
      await assertOneSignalUserJwt(init.headers.Authorization, externalId, 'test-app', publicKey);
      return new Response(JSON.stringify({
        identity: { external_id: externalId === 'customer-3' ? 'wrong-customer' : externalId },
        properties: { tags: { notify_marketing: externalId === 'customer-1' ? 'true' : 'false' } }
      }), { status: 200 });
    }
    if (url.includes('api.onesignal.com/notifications')) {
      oneSignalPayloads.push(JSON.parse(init.body));
      return new Response(JSON.stringify({ id: `notification-${oneSignalPayloads.length}`, recipients: 1 }), { status: 200 });
    }
    throw new Error(`Unexpected fetch URL ${url}`);
  });
  const env = {
    DB: database,
    ONESIGNAL_APP_ID: 'test-app',
    ONESIGNAL_APP_API_KEY: 'test-key',
    ONESIGNAL_IDENTITY_VERIFICATION_SECRET_KEY: identitySecret,
    ONESIGNAL_IDENTITY_VERIFICATION_ENFORCED: 'true'
  };
  const send = body => worker.fetch(new Request('https://worker.example/v1/notifications/send', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
      'X-Firebase-AppCheck': 'valid-test-app-check'
    },
    body: JSON.stringify(body)
  }), env);

  const missingCategory = await send({
    audience: 'all',
    title: 'Spring offer',
    body: 'Save on your next visit.',
    notificationType: 'promotion'
  });
  assert.equal(missingCategory.status, 400);

  const mismatchedCategory = await send({
    audience: 'all',
    category: 'service',
    title: 'Spring offer',
    body: 'Save on your next visit.',
    notificationType: 'promotional_offer'
  });
  assert.equal(mismatchedCategory.status, 400);

  const marketingResponse = await send({
    audience: 'client',
    clientUid: 'customer-1',
    category: 'marketing',
    title: 'Spring offer',
    body: 'Save on your next visit.',
    url: '/?view=loyalty',
    notificationType: 'promotional_offer'
  });
  assert.equal(marketingResponse.status, 200);
  assert.equal(oneSignalPayloads.length, 1);
  assert.deepEqual(oneSignalPayloads[0].include_aliases, { external_id: ['customer-1'] });
  assert.equal(oneSignalPayloads[0].filters, undefined);
  assert.equal(oneSignalPayloads[0].data.type, 'promotional_offer');
  assert.equal(oneSignalPayloads[0].url, 'https://petcarebysteven.me/?view=loyalty');

  const optedOutResponse = await send({
    audience: 'client',
    clientUid: 'customer-2',
    category: 'marketing',
    title: 'Spring offer',
    body: 'Save on your next visit.',
    notificationType: 'promotional_offer'
  });
  assert.equal(optedOutResponse.status, 200);
  assert.equal((await optedOutResponse.json()).noRecipients, true);
  assert.equal(oneSignalPayloads.length, 1);

  const mismatchedIdentityResponse = await send({
    audience: 'client',
    clientUid: 'customer-3',
    category: 'marketing',
    title: 'Spring offer',
    body: 'Save on your next visit.',
    notificationType: 'promotional_offer'
  });
  assert.equal(mismatchedIdentityResponse.status, 500);
  assert.match((await mismatchedIdentityResponse.json()).error, /different user identity/i);
  assert.equal(oneSignalPayloads.length, 1);
});
