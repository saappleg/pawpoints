# Pet Care notification Worker

This free Cloudflare Worker sends OneSignal pushes without exposing the OneSignal App API key in GitHub Pages. It also stores manually scheduled client reminders in Cloudflare D1 and checks for due reminders every five minutes.

## One-time Cloudflare setup

1. Create a Cloudflare account and authenticate Wrangler with `npx wrangler login`.
2. Create the database if it does not already exist: `npx wrangler d1 create petcare-notifications`.
3. Confirm the returned database ID matches the active binding in `wrangler.jsonc`.
4. Apply the schema locally and remotely:
   - `npx wrangler d1 execute petcare-notifications --local --file=./schema.sql`
   - `npx wrangler d1 execute petcare-notifications --remote --file=./schema.sql`
5. Add both OneSignal secrets (never commit either):
   - `npx wrangler secret put ONESIGNAL_APP_API_KEY`
   - `npx wrangler secret put ONESIGNAL_IDENTITY_VERIFICATION_SECRET_KEY` (paste the private PEM key from OneSignal **Settings → Keys & IDs → Identity Verification**; keep its line breaks intact).
6. Keep the Worker variable `ONESIGNAL_IDENTITY_VERIFICATION_ENFORCED` set to `false` for the initial deployment. Targeted pushes and due reminder processing stay disabled while it is false; broadcasts remain available.
7. The public OneSignal app ID is configured in `wrangler.jsonc`; the App API key and Identity Verification private key belong only in Worker secrets.
8. Deploy the Worker and the site source, including the app bundle that requests and passes the signed user token to OneSignal.
9. After the source and both secrets are ready, enable **Token Identity Verification** in OneSignal. Then set `ONESIGNAL_IDENTITY_VERIFICATION_ENFORCED` to `true` and redeploy the Worker. Do not enable the OneSignal switch before the signed-login source and private key are ready.
10. Copy the Worker URL (for example `https://petcare-notifications.your-account.workers.dev`) into `window.PET_CARE_NOTIFICATIONS_URL` in the site root `index.html`.

Once connected, eligible point changes, referral-driven status upgrades, and the annual status rollover automatically send a OneSignal push to that specific client. Push delivery while the PWA is closed still requires that client to have opted in to notifications on their device.

## PawPoints Notification Studio

The website admin panel includes a rich notification composer backed by `POST /v1/notifications/send`. In addition to a title and message, an admin can configure:

- a large HTTPS image and notification icon;
- up to two Chrome web-push action buttons;
- a destination URL and custom JSON data;
- normal or high priority, expiration time, and a collapse/replacement key;
- immediate delivery or a future OneSignal `send_after` time;
- all subscribed users or one client identified by their verified OneSignal External ID.

Broadcasts use OneSignal preference-tag filters. Targeted sends use `include_aliases.external_id`; before delivery, the Worker reads that user's `notify_*` preferences through the OneSignal User API and skips opted-out sends. The site never writes or targets a `firebase_uid` OneSignal tag. Clients who have not saved preferences yet receive booking, rewards, and service updates by default; marketing requires an explicit opt-in.

Admins can also save, load, update, and delete reusable notification designs. These templates are stored in the `notification_templates` D1 table, remain available across devices, and never store a selected recipient or scheduled send time.

OneSignal and the receiving browser decide which rich fields are displayed. Chrome supports web action buttons and large images; Firefox and Safari expose fewer visual controls. The API validates every advanced field before forwarding it, and the OneSignal API key remains server-side.

## Security model

- The portal sends the current Firebase ID token and Firebase App Check token with every request.
- The Worker verifies the Firebase ID token signature against Firebase's rotating public keys. For administrative requests it checks the caller's `admins/<uid>` document through Firestore and requires `enabled: true`. The same App Check enforcement must be enabled for Cloud Firestore in Firebase. No Firebase service-account key or administrator email allowlist is needed by the Worker.
- A client can request a reward push only for the authenticated Firebase account. The Worker maps that verified UID to the same OneSignal `external_id`; it never targets a browser-writable UID tag.
- The site requests an ES256 OneSignal Identity Verification JWT from the Worker. Each token is signed for the authenticated Firebase UID and expires after 15 minutes. The Web SDK uses that token with `OneSignal.login` and refreshes it when OneSignal reports expiry.
- Targeted pushes and due reminder processing require `ONESIGNAL_IDENTITY_VERIFICATION_ENFORCED=true`. Keep the variable false until OneSignal Token Identity Verification is enabled; this gate prevents sends during setup.
- Preference tags (`notify_booking`, `notify_rewards`, `notify_service`, and `notify_marketing`) are refreshed for the signed-in OneSignal user. The Worker reads them for targeted sends and applies category filters to broadcasts.
- Both the OneSignal App API key and Identity Verification private key exist only as Cloudflare secrets.

## Booking reminders

Walkies booking data is not available to this site, so reminders are deliberately manual: choose a client, type the message, and select a future date/time. The Worker sends it within five minutes of that time when identity verification is enforced. The admin list shows pending reminders and up to 20 failed reminders from the last 30 days; only pending reminders can be canceled.
