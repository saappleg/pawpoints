/**
 * Pet Care by Steven notification gateway.
 *
 * This Worker is intentionally separate from the GitHub Pages site. It keeps
 * the OneSignal App API key server-side, verifies Firebase ID tokens, and is
 * the only code permitted to send remote push notifications.
 */

const ALLOWED_ORIGIN = 'https://petcarebysteven.me';
const FIREBASE_PROJECT_ID = 'paw-points-app';
const FIREBASE_PUBLIC_KEYS_URL = 'https://www.googleapis.com/service_accounts/v1/jwk/securetoken@system.gserviceaccount.com';
const MAX_TITLE_LENGTH = 80;
const MAX_BODY_LENGTH = 240;
const MAX_URL_LENGTH = 500;
const MAX_IMAGE_URL_LENGTH = 1000;
const MAX_CUSTOM_DATA_BYTES = 1800;
const NOTIFICATION_CATEGORIES = ['booking', 'rewards', 'service', 'marketing'];
const MARKETING_NOTIFICATION_TYPES = ['marketing', 'promotion', 'promotional_offer'];

function corsHeaders() {
  return {
    'Access-Control-Allow-Origin': ALLOWED_ORIGIN,
    'Access-Control-Allow-Headers': 'Authorization, Content-Type, X-Firebase-AppCheck',
    'Access-Control-Allow-Methods': 'POST, OPTIONS',
    'Vary': 'Origin'
  };
}

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { ...corsHeaders(), 'Content-Type': 'application/json; charset=utf-8' }
  });
}

function cleanText(value, limit) {
  return typeof value === 'string' ? value.trim().replace(/\s+/g, ' ').slice(0, limit) : '';
}

function cleanUrl(value) {
  const raw = cleanText(value, MAX_URL_LENGTH);
  if (raw.startsWith('/')) return `https://petcarebysteven.me${raw}`;
  try {
    const url = new URL(raw);
    if (url.protocol !== 'https:') throw new Error();
    return url.toString();
  } catch {
    throw new Error('Notification destinations must be a site path or HTTPS URL.');
  }
}

function cleanHttpsUrl(value, fieldName) {
  const raw = cleanText(value, MAX_IMAGE_URL_LENGTH);
  if (!raw) return '';
  try {
    const url = new URL(raw);
    if (url.protocol !== 'https:') throw new Error();
    return url.toString();
  } catch {
    throw new Error(`${fieldName} must be a public HTTPS URL.`);
  }
}

function cleanButtons(value) {
  if (!Array.isArray(value)) return [];
  return value.slice(0, 2).map((button, index) => {
    const text = cleanText(button?.text, 30);
    if (!text) throw new Error(`Button ${index + 1} needs a label.`);
    return {
      id: cleanText(button?.id, 40) || `action_${index + 1}`,
      text,
      url: cleanUrl(button?.url || '/?view=home'),
      ...(button?.icon ? { icon: cleanHttpsUrl(button.icon, `Button ${index + 1} icon`) } : {})
    };
  });
}

function cleanCustomData(value) {
  if (value == null || value === '') return {};
  let data = value;
  if (typeof value === 'string') {
    try { data = JSON.parse(value); } catch { throw new Error('Custom data must be valid JSON.'); }
  }
  if (!data || Array.isArray(data) || typeof data !== 'object') throw new Error('Custom data must be a JSON object.');
  const encoded = JSON.stringify(data);
  if (new TextEncoder().encode(encoded).length > MAX_CUSTOM_DATA_BYTES) {
    throw new Error('Custom data is too large. Keep it under 1.8 KB.');
  }
  return data;
}

async function readJson(request) {
  try {
    return await request.json();
  } catch {
    throw new Error('Please send valid JSON.');
  }
}

function base64UrlBytes(value) {
  const normalized = value.replace(/-/g, '+').replace(/_/g, '/');
  const binary = atob(normalized.padEnd(Math.ceil(normalized.length / 4) * 4, '='));
  return Uint8Array.from(binary, char => char.charCodeAt(0));
}

function jwtPart(value) {
  return JSON.parse(new TextDecoder().decode(base64UrlBytes(value)));
}

function base64UrlEncode(value) {
  const bytes = typeof value === 'string' ? new TextEncoder().encode(value) : value;
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/=/g, '').replace(/\+/g, '-').replace(/\//g, '_');
}

async function createOneSignalIdentityJwt(env, externalId) {
  if (!env.ONESIGNAL_APP_ID || !env.ONESIGNAL_IDENTITY_VERIFICATION_SECRET_KEY) {
    throw new Error('OneSignal identity verification is not configured.');
  }
  if (typeof externalId !== 'string' || !externalId || externalId.length > 128) {
    throw new Error('A valid OneSignal user identity is required.');
  }

  const pem = env.ONESIGNAL_IDENTITY_VERIFICATION_SECRET_KEY.replace(/\\n/g, '\n');
  const encodedKey = pem.replace(/-----BEGIN PRIVATE KEY-----|-----END PRIVATE KEY-----|\s/g, '');
  if (!encodedKey) throw new Error('The OneSignal identity verification key is invalid.');
  const signingKey = await crypto.subtle.importKey(
    'pkcs8', base64UrlBytes(encodedKey), { name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign']
  );
  const expiresAt = Math.floor(Date.now() / 1000) + 15 * 60;
  const header = base64UrlEncode(JSON.stringify({ alg: 'ES256', typ: 'JWT' }));
  const payload = base64UrlEncode(JSON.stringify({
    iss: env.ONESIGNAL_APP_ID,
    exp: expiresAt,
    identity: { external_id: externalId }
  }));
  const signingInput = `${header}.${payload}`;
  const signature = await crypto.subtle.sign(
    { name: 'ECDSA', hash: 'SHA-256' }, signingKey, new TextEncoder().encode(signingInput)
  );
  return { token: `${signingInput}.${base64UrlEncode(new Uint8Array(signature))}`, expiresAt };
}

async function issueOneSignalIdentityToken(request, env) {
  const user = await firebaseUser(request);
  const identity = await createOneSignalIdentityJwt(env, user.uid);
  return json({ ok: true, token: identity.token, externalId: user.uid, expiresAt: identity.expiresAt });
}

async function getOneSignalUser(env, externalId) {
  const identity = await createOneSignalIdentityJwt(env, externalId);
  const url = `https://api.onesignal.com/apps/${encodeURIComponent(env.ONESIGNAL_APP_ID)}/users/by/external_id/${encodeURIComponent(externalId)}`;
  let response = await fetch(url, {
    headers: { Authorization: `Bearer ${identity.token}` }
  });

  // Before the dashboard Identity Verification switch is enabled, OneSignal
  // authenticates this User endpoint with the App API key instead. Once enabled,
  // the identity JWT succeeds and the fallback is never needed.
  if (response.status === 401 && env.ONESIGNAL_APP_API_KEY) {
    response = await fetch(url, {
      headers: { Authorization: `Key ${env.ONESIGNAL_APP_API_KEY}` }
    });
  }
  if (response.status === 404) return null;
  if (!response.ok) throw new Error('Unable to verify OneSignal notification preferences.');
  const user = await response.json();
  if (user.identity?.external_id !== externalId) {
    throw new Error('OneSignal returned a different user identity than requested.');
  }
  return user;
}

async function userAllowsCategory(env, externalId, category) {
  const user = await getOneSignalUser(env, externalId);
  if (!user) return false;
  const key = `notify_${category}`;
  const tags = user.properties?.tags || {};
  if (category === 'marketing') return tags[key] === 'true';
  return tags[key] === 'true' || !Object.hasOwn(tags, key);
}

async function firebaseUser(request) {
  const authorization = request.headers.get('Authorization') || '';
  const idToken = authorization.startsWith('Bearer ') ? authorization.slice(7) : '';
  if (!idToken) throw new Error('Sign in is required.');

  const parts = idToken.split('.');
  if (parts.length !== 3) throw new Error('Your sign-in has expired. Please sign in again.');
  const [headerPart, payloadPart, signaturePart] = parts;
  const header = jwtPart(headerPart);
  const payload = jwtPart(payloadPart);
  if (header.alg !== 'RS256' || !header.kid) throw new Error('Your sign-in token is invalid. Please sign in again.');

  const now = Math.floor(Date.now() / 1000);
  const expectedIssuer = `https://securetoken.google.com/${FIREBASE_PROJECT_ID}`;
  if (payload.aud !== FIREBASE_PROJECT_ID || payload.iss !== expectedIssuer ||
      typeof payload.sub !== 'string' || !payload.sub || payload.sub.length > 128 ||
      !Number.isFinite(payload.exp) || payload.exp <= now || !Number.isFinite(payload.iat) || payload.iat > now ||
      !Number.isFinite(payload.auth_time) || payload.auth_time > now) {
    throw new Error('Your sign-in has expired. Please sign in again.');
  }

  const response = await fetch(FIREBASE_PUBLIC_KEYS_URL);
  const keySet = await response.json();
  const key = keySet.keys?.find(candidate => candidate.kid === header.kid && candidate.kty === 'RSA');
  if (!response.ok || !key) throw new Error('Unable to verify your sign-in. Please try again.');
  const publicKey = await crypto.subtle.importKey(
    'jwk', key, { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['verify']
  );
  const valid = await crypto.subtle.verify(
    'RSASSA-PKCS1-v1_5', publicKey, base64UrlBytes(signaturePart), new TextEncoder().encode(`${headerPart}.${payloadPart}`)
  );
  if (!valid) throw new Error('Your sign-in token is invalid. Please sign in again.');
  return {
    uid: payload.sub,
    email: typeof payload.email === 'string' ? payload.email.toLowerCase() : '',
    emailVerified: payload.email_verified === true,
    idToken,
    appCheckToken: request.headers.get('X-Firebase-AppCheck') || ''
  };
}

async function requireAdmin(request, env) {
  const user = await firebaseUser(request);
  if (!user.emailVerified) throw new Error('Admin access is required.');
  const adminUrl = `https://firestore.googleapis.com/v1/projects/${FIREBASE_PROJECT_ID}/databases/(default)/documents/admins/${encodeURIComponent(user.uid)}`;
  if (!user.appCheckToken) throw new Error('Unable to verify administrator access. Please reload and try again.');
  let response;
  try {
    response = await fetch(adminUrl, {
      headers: {
        Authorization: `Bearer ${user.idToken}`,
        'X-Firebase-AppCheck': user.appCheckToken
      }
    });
  } catch {
    throw new Error('Unable to verify administrator access. Please try again.');
  }
  if (response.status === 404) throw new Error('Admin access is required.');
  if (!response.ok) throw new Error('Unable to verify administrator access. Please try again.');
  const adminDocument = await response.json();
  if (adminDocument.fields?.enabled?.booleanValue !== true) throw new Error('Admin access is required.');
  return user;
}

function validateNotificationCategory(value, notificationType) {
  const category = cleanText(value, 40).toLowerCase();
  if (!NOTIFICATION_CATEGORIES.includes(category)) throw new Error('Choose a valid notification category.');
  const type = cleanText(notificationType, 40).toLowerCase();
  if (MARKETING_NOTIFICATION_TYPES.includes(type) && category !== 'marketing') {
    throw new Error('Choose the marketing category for promotional notification types.');
  }
  return category;
}

async function sendOneSignal(env, { title, body, url, externalIds, category = 'service', data = {}, options = {} }) {
  const payload = {
    app_id: env.ONESIGNAL_APP_ID,
    target_channel: 'push',
    headings: { en: title },
    contents: { en: body },
    url: cleanUrl(url || '/?view=home'),
    data: { ...data, source: 'pet-care-portal' }
  };

  if (options.imageUrl) payload.chrome_web_image = options.imageUrl;
  if (options.iconUrl) payload.chrome_web_icon = options.iconUrl;
  if (options.buttons?.length) payload.web_buttons = options.buttons;
  if (options.collapseId) payload.collapse_id = options.collapseId;
  if (options.ttl) payload.ttl = options.ttl;
  if (options.priority === 'high') payload.priority = 10;
  if (options.sendAfter) payload.send_after = options.sendAfter;
  payload.idempotency_key = crypto.randomUUID();

  if (!['booking', 'rewards', 'service', 'marketing'].includes(category)) {
    throw new Error('Choose a valid notification category.');
  }
  if (externalIds?.length) {
    if (env.ONESIGNAL_IDENTITY_VERIFICATION_ENFORCED !== 'true') {
      throw new Error('Targeted notifications are disabled until OneSignal identity verification is enabled.');
    }
    if (externalIds.length !== 1 || typeof externalIds[0] !== 'string' || !externalIds[0]) {
      throw new Error('Choose one valid client for a targeted notification.');
    }
    if (!await userAllowsCategory(env, externalIds[0], category)) {
      return { id: null, recipients: 0, noRecipients: true };
    }
    payload.include_aliases = { external_id: externalIds };
  } else {
    const preferenceKey = `notify_${category}`;
    const categoryEnabled = { field: 'tag', key: preferenceKey, relation: '=', value: 'true' };
    const categoryUnspecified = { field: 'tag', key: preferenceKey, relation: 'not_exists' };
    payload.filters = category === 'marketing'
      ? [categoryEnabled]
      : [categoryEnabled, { operator: 'OR' }, categoryUnspecified];
  }

  const response = await fetch('https://api.onesignal.com/notifications?c=push', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Authorization': `Key ${env.ONESIGNAL_APP_API_KEY}`
    },
    body: JSON.stringify(payload)
  });
  const result = await response.json();
  const noRecipients = response.ok && !result.id;
  if (noRecipients) {
    return { id: null, recipients: 0, noRecipients: true };
  }
  if (!response.ok || result.errors) {
    console.error('OneSignal send failed', result);
    throw new Error(result.errors?.[0] || result.errors || 'OneSignal could not send the notification.');
  }
  return result;
}

function notificationFields(body) {
  const title = cleanText(body.title, MAX_TITLE_LENGTH);
  const message = cleanText(body.body, MAX_BODY_LENGTH);
  if (!title || !message) throw new Error('A title and message are required.');
  return { title, body: message, url: cleanUrl(body.url || '/?view=home') };
}

function notificationOptions(body) {
  const imageUrl = cleanHttpsUrl(body.imageUrl, 'Large image');
  const iconUrl = cleanHttpsUrl(body.iconUrl, 'Notification icon');
  const collapseId = cleanText(body.collapseId, 64).replace(/[^a-zA-Z0-9._-]/g, '-');
  const ttlHours = Number(body.ttlHours || 72);
  if (!Number.isFinite(ttlHours) || ttlHours < 1 || ttlHours > 720) {
    throw new Error('Expiration must be between 1 and 720 hours.');
  }
  let sendAfter = '';
  if (body.sendAt) {
    const date = new Date(body.sendAt);
    if (Number.isNaN(date.getTime()) || date.getTime() < Date.now() + 60 * 1000) {
      throw new Error('Choose a future delivery time.');
    }
    sendAfter = date.toISOString();
  }
  return {
    imageUrl,
    iconUrl,
    buttons: cleanButtons(body.buttons),
    collapseId,
    ttl: Math.round(ttlHours * 60 * 60),
    priority: body.priority === 'high' ? 'high' : 'normal',
    sendAfter
  };
}

async function audit(env, values) {
  await env.DB.prepare(
    'INSERT INTO notification_audit (id, actor_uid, audience, title, created_at, onesignal_id) VALUES (?, ?, ?, ?, ?, ?)'
  ).bind(crypto.randomUUID(), values.actorUid, values.audience, values.title, new Date().toISOString(), values.oneSignalId || null).run();
}

async function sendImmediate(request, env) {
  const admin = await requireAdmin(request, env);
  const body = await readJson(request);
  const message = notificationFields(body);
  const options = notificationOptions(body);
  if (body.audience !== 'client' && body.audience !== 'all') throw new Error('Choose a notification audience.');
  const audience = body.audience;
  const clientUid = cleanText(body.clientUid, 128);
  if (audience === 'client' && !clientUid) throw new Error('Choose a client.');
  const notificationType = cleanText(body.notificationType, 40) || 'admin_message';
  const category = validateNotificationCategory(body.category, notificationType);

  const result = await sendOneSignal(env, {
    ...message,
    externalIds: audience === 'client' ? [clientUid] : undefined,
    category,
    data: { ...cleanCustomData(body.customData), type: notificationType },
    options
  });
  await audit(env, { actorUid: admin.uid, audience, title: message.title, oneSignalId: result.id });
  return json({
    ok: true,
    id: result.id,
    recipients: result.recipients || 0,
    noRecipients: Boolean(result.noRecipients),
    scheduledFor: options.sendAfter || null
  });
}

async function scheduleReminder(request, env) {
  const admin = await requireAdmin(request, env);
  const body = await readJson(request);
  const message = notificationFields(body);
  const clientUid = cleanText(body.clientUid, 128);
  const sendAt = new Date(body.sendAt);
  if (!clientUid) throw new Error('Choose a client.');
  if (Number.isNaN(sendAt.getTime()) || sendAt.getTime() < Date.now() + 60 * 1000) {
    throw new Error('Choose a future reminder time.');
  }

  const id = crypto.randomUUID();
  await env.DB.prepare(
    'INSERT INTO scheduled_notifications (id, client_uid, title, body, url, send_at, status, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)'
  ).bind(id, clientUid, message.title, message.body, message.url, sendAt.toISOString(), 'pending', admin.uid, new Date().toISOString()).run();
  return json({ ok: true, id, scheduledFor: sendAt.toISOString() }, 201);
}

async function listReminders(request, env) {
  await requireAdmin(request, env);
  const [pending, failed] = await Promise.all([
    env.DB.prepare(
      "SELECT id, client_uid, title, body, send_at, status, created_at, failure_reason FROM scheduled_notifications WHERE status = 'pending' ORDER BY send_at ASC LIMIT 50"
    ).all(),
    env.DB.prepare(
      "SELECT id, client_uid, title, body, send_at, status, created_at, failure_reason FROM scheduled_notifications WHERE status = 'failed' AND datetime(created_at) >= datetime('now', '-30 days') ORDER BY created_at DESC LIMIT 20"
    ).all()
  ]);
  const safeReminder = (reminder) => ({
    id: cleanText(reminder.id, 64),
    client_uid: cleanText(reminder.client_uid, 128),
    title: cleanText(reminder.title, MAX_TITLE_LENGTH),
    body: cleanText(reminder.body, MAX_BODY_LENGTH),
    send_at: cleanText(reminder.send_at, 40),
    status: reminder.status === 'pending' ? 'pending' : 'failed',
    created_at: cleanText(reminder.created_at, 40),
    failure_reason: reminder.status === 'failed'
      ? cleanText(reminder.failure_reason, 240) || 'The reminder could not be delivered.'
      : ''
  });
  return json({
    ok: true,
    reminders: [
      ...(pending.results || []).map(safeReminder),
      ...(failed.results || []).map(safeReminder)
    ]
  });
}

async function cancelReminder(request, env) {
  await requireAdmin(request, env);
  const body = await readJson(request);
  const id = cleanText(body.id, 64);
  if (!id) throw new Error('A reminder ID is required.');
  const result = await env.DB.prepare(
    "UPDATE scheduled_notifications SET status = 'cancelled' WHERE id = ? AND status = 'pending'"
  ).bind(id).run();
  if (!result.meta?.changes) throw new Error('That reminder is no longer pending.');
  return json({ ok: true });
}

function templatePayload(value) {
  const message = notificationFields(value || {});
  const options = notificationOptions({ ...(value || {}), sendAt: '' });
  const notificationType = cleanText(value?.notificationType, 40) || 'admin_message';
  const category = validateNotificationCategory(value?.category, notificationType);
  return {
    title: message.title,
    body: message.body,
    url: message.url,
    imageUrl: options.imageUrl,
    iconUrl: options.iconUrl,
    priority: options.priority,
    ttlHours: Math.round(options.ttl / 3600),
    collapseId: options.collapseId,
    buttons: options.buttons,
    customData: JSON.stringify(cleanCustomData(value?.customData)),
    category,
    notificationType
  };
}

async function listNotificationTemplates(request, env) {
  const admin = await requireAdmin(request, env);
  const result = await env.DB.prepare(
    'SELECT id, name, payload_json, created_at, updated_at FROM notification_templates WHERE created_by = ? ORDER BY name COLLATE NOCASE ASC LIMIT 100'
  ).bind(admin.uid).all();
  const templates = (result.results || []).map(row => ({
    id: row.id,
    name: row.name,
    payload: JSON.parse(row.payload_json),
    createdAt: row.created_at,
    updatedAt: row.updated_at
  }));
  return json({ ok: true, templates });
}

async function saveNotificationTemplate(request, env) {
  const admin = await requireAdmin(request, env);
  const body = await readJson(request);
  const name = cleanText(body.name, 60);
  if (!name) throw new Error('Enter a template name.');
  const payload = templatePayload(body.template);
  const id = cleanText(body.id, 64) || crypto.randomUUID();
  const now = new Date().toISOString();
  const result = await env.DB.prepare(
    `INSERT INTO notification_templates (id, name, payload_json, created_by, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT(id) DO UPDATE SET name = excluded.name, payload_json = excluded.payload_json,
       updated_at = excluded.updated_at WHERE created_by = excluded.created_by`
  ).bind(id, name, JSON.stringify(payload), admin.uid, now, now).run();
  if (!result.meta?.changes) throw new Error('That template belongs to another administrator or no longer exists.');
  return json({ ok: true, id, name, payload }, body.id ? 200 : 201);
}

async function deleteNotificationTemplate(request, env) {
  const admin = await requireAdmin(request, env);
  const body = await readJson(request);
  const id = cleanText(body.id, 64);
  if (!id) throw new Error('A template ID is required.');
  const result = await env.DB.prepare(
    'DELETE FROM notification_templates WHERE id = ? AND created_by = ?'
  ).bind(id, admin.uid).run();
  if (!result.meta?.changes) throw new Error('That template was not found.');
  return json({ ok: true });
}

async function sendSelfReward(request, env) {
  const user = await firebaseUser(request);
  const body = await readJson(request);
  const couponCode = cleanText(body.couponCode, 32);
  const rewardTitle = cleanText(body.rewardTitle, 80) || 'Your Paw Points reward';
  if (!/^PAW-[A-Z0-9]{8}$/.test(couponCode)) throw new Error('Invalid reward code.');

  const result = await sendOneSignal(env, {
    title: '🎁 Your reward is ready',
    body: `${rewardTitle}: ${couponCode}. Show it when booking.`,
    url: '/?view=loyalty',
    externalIds: [user.uid],
    category: 'rewards',
    data: { type: 'reward', couponCode }
  });
  await audit(env, { actorUid: user.uid, audience: 'self', title: 'Reward redeemed', oneSignalId: result.id });
  return json({ ok: true, id: result.id });
}

async function sendPointUpdate(request, env) {
  const admin = await requireAdmin(request, env);
  const body = await readJson(request);
  const clientUid = cleanText(body.clientUid, 128);
  const points = Number(body.points);
  const statusName = cleanText(body.statusName, 60);
  if (!clientUid || !Number.isFinite(points) || points < 0) throw new Error('A client and valid point balance are required.');

  const result = await sendOneSignal(env, {
    title: '🐾 Paw Points updated',
    body: statusName
      ? `You now have ${Math.round(points).toLocaleString()} Paw Points. Your Paw Status: ${statusName}.`
      : `You now have ${Math.round(points).toLocaleString()} Paw Points.`,
    url: '/?view=loyalty',
    externalIds: [clientUid],
    category: 'rewards',
    data: { type: statusName ? 'points_and_status' : 'points', points: Math.round(points), statusName }
  });
  await audit(env, { actorUid: admin.uid, audience: 'client', title: 'Paw Points updated', oneSignalId: result.id });
  return json({ ok: true, id: result.id });
}

async function deliverDueReminders(env) {
  if (env.ONESIGNAL_IDENTITY_VERIFICATION_ENFORCED !== 'true') return;
  const now = new Date().toISOString();
  const due = await env.DB.prepare(
    "SELECT id, client_uid, title, body, url FROM scheduled_notifications WHERE status = 'pending' AND send_at <= ? ORDER BY send_at ASC LIMIT 25"
  ).bind(now).all();

  for (const reminder of due.results || []) {
    try {
      const result = await sendOneSignal(env, {
        title: reminder.title,
        body: reminder.body,
        url: reminder.url,
        externalIds: [reminder.client_uid],
        category: 'booking',
        data: { type: 'booking_reminder', reminderId: reminder.id }
      });
      if (result.noRecipients || !result.id) {
        await env.DB.prepare("UPDATE scheduled_notifications SET status = 'failed', failure_reason = ? WHERE id = ? AND status = 'pending'")
          .bind('No eligible OneSignal subscriptions were found.', reminder.id).run();
      } else {
        await env.DB.prepare("UPDATE scheduled_notifications SET status = 'sent', sent_at = ?, onesignal_id = ? WHERE id = ? AND status = 'pending'")
          .bind(new Date().toISOString(), result.id, reminder.id).run();
      }
    } catch (error) {
      console.error(`Reminder ${reminder.id} failed`, error);
      await env.DB.prepare("UPDATE scheduled_notifications SET status = 'failed', failure_reason = ? WHERE id = ?")
        .bind(cleanText(error.message, 500), reminder.id).run();
    }
  }
}

export default {
  async fetch(request, env) {
    if (request.method === 'OPTIONS') return new Response(null, { headers: corsHeaders() });
    if (request.headers.get('Origin') && request.headers.get('Origin') !== ALLOWED_ORIGIN) return json({ error: 'Origin not allowed.' }, 403);
    if (request.method !== 'POST') return json({ error: 'Not found.' }, 404);

    try {
      const pathname = new URL(request.url).pathname;
      if (pathname === '/v1/onesignal/identity-token') return await issueOneSignalIdentityToken(request, env);
      if (pathname === '/v1/notifications/send') return await sendImmediate(request, env);
      if (pathname === '/v1/reminders') return await scheduleReminder(request, env);
      if (pathname === '/v1/reminders/list') return await listReminders(request, env);
      if (pathname === '/v1/reminders/cancel') return await cancelReminder(request, env);
      if (pathname === '/v1/notification-templates/list') return await listNotificationTemplates(request, env);
      if (pathname === '/v1/notification-templates/save') return await saveNotificationTemplate(request, env);
      if (pathname === '/v1/notification-templates/delete') return await deleteNotificationTemplate(request, env);
      if (pathname === '/v1/notifications/point-update') return await sendPointUpdate(request, env);
      if (pathname === '/v1/notifications/self-reward') return await sendSelfReward(request, env);
      return json({ error: 'Not found.' }, 404);
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Unable to complete the notification request.';
      return json({ error: message }, /required|expired|access|invalid|future|Choose|no longer pending/i.test(message) ? 400 : 500);
    }
  },

  async scheduled(_controller, env, ctx) {
    ctx.waitUntil(deliverDueReminders(env));
  }
};
